/* Card links for Box card binder: stores the cards people choose to share, and serves a page and preview for each.
   One card is two entries in storage: m:<id> (details) and f:<id> (its pictures, packed one after another). */
const MB = 1048576, MAX_CARD = 8 * MB, MAX_DETAILS = 24000, MAX_FILES = 11, PER_PERSON = 20, PER_DAY = 200;
const NAME = /^(front|back|preview|build-[1-8])$/, ID = /^[a-z0-9]{10}$/;
const text = v => new TextEncoder().encode(v);
const hash = async v => [...new Uint8Array(await crypto.subtle.digest('SHA-256', text(v)))].map(b => b.toString(16).padStart(2, '0')).join('');
const same = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const esc = v => String(v).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
const str = (v, n) => typeof v === 'string' ? v.replace(/[\u0000-\u0008\u000b-\u001f]/g, '').slice(0, n) : '';
const random = n => { const a = 'abcdefghijkmnpqrstuvwxyz23456789', b = crypto.getRandomValues(new Uint8Array(n)); return [...b].map(x => a[x % 32]).join(''); };
class Refuse extends Error { constructor(status, message) { super(message); this.status = status; } }

// pictures only, going by the file's own first bytes rather than what the sender says
function kind(u) {
  if (u[0] === 0xff && u[1] === 0xd8 && u[2] === 0xff) return 'image/jpeg';
  if (u[0] === 0x89 && u[1] === 0x50 && u[2] === 0x4e && u[3] === 0x47) return 'image/png';
  if (u[0] === 0x52 && u[1] === 0x49 && u[2] === 0x46 && u[3] === 0x46 && u[8] === 0x57 && u[9] === 0x45 && u[10] === 0x42 && u[11] === 0x50) return 'image/webp';
  return null;
}
// what the app sends: 4 bytes of length, the details as JSON, then the pictures
async function unpack(request) {
  if (+(request.headers.get('content-length') || 0) > MAX_CARD) throw new Refuse(413, 'This card is too large to share. Use fewer build photos.');
  const parts = []; let size = 0; const reader = request.body?.getReader(); if (!reader) throw new Refuse(400, 'Nothing was sent.');
  for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > MAX_CARD) { await reader.cancel(); throw new Refuse(413, 'This card is too large to share. Use fewer build photos.'); } parts.push(value); }
  const u = new Uint8Array(size); let at = 0; for (const p of parts) { u.set(p, at); at += p.length; }
  const bad = () => new Refuse(400, 'That is not a card.'); if (size < 8) throw bad();
  const n = new DataView(u.buffer).getUint32(0); if (n > MAX_DETAILS || n + 4 > size) throw bad();
  let d; try { d = JSON.parse(new TextDecoder().decode(u.subarray(4, 4 + n))); } catch { throw bad(); }
  if (!Array.isArray(d.files) || d.files.length < 2 || d.files.length > MAX_FILES) throw bad();
  const body = u.subarray(4 + n), files = {}; let off = 0;
  for (const f of d.files) { if (!NAME.test(f?.name) || files[f.name] || !Number.isInteger(f.size) || f.size < 100 || off + f.size > body.length) throw bad(); const type = kind(body.subarray(off, off + 12)); if (!type) throw new Refuse(415, 'Only JPEG, PNG and WebP pictures can be shared.'); files[f.name] = { off, size: f.size, type }; off += f.size; }
  if (off !== body.length || !files.front || !files.preview) throw bad();
  const c = d.card || {}, name = str(c.name, 120).trim(); if (!name) throw bad();
  return { body, details: { name, meta: str(c.meta, 60), series: str(c.series, 120), done: str(c.done, 40), notes: str(c.notes, 4000), binder: str(c.binder, 60), link: /^https:\/\/[^\s"<>]{3,800}$/.test(c.link) ? c.link : '', finish: ['gloss', 'matte', 'holo'].includes(c.finish) ? c.finish : 'gloss', corner: Number.isFinite(c.corner) ? Math.min(.15, Math.max(0, c.corner)) : .048, land: !!c.land, files } };
}
// a daily allowance, for each sender and for everyone together; addresses are kept only as a scrambled code for two days
async function allowance(request, env) {
  const who = request.headers.get('cf-connecting-ip') || 'unknown';
  if (env.BURST && !(await env.BURST.limit({ key: who })).success) throw new Refuse(429, 'That was a lot at once. Wait a minute and try again.');
  const day = new Date().toISOString().slice(0, 10), key = 'd:' + day, code = (await hash(day + who + (env.ADMIN_PASSWORD || ''))).slice(0, 16), t = await env.CARDS.get(key, 'json') || { all: 0, who: {} };
  if (t.all >= PER_DAY) throw new Refuse(429, 'Card links are used up for today. Try again tomorrow.');
  if ((t.who[code] || 0) >= PER_PERSON) throw new Refuse(429, 'You have shared a lot today. Try again tomorrow.');
  return () => { t.all++; t.who[code] = (t.who[code] || 0) + 1; return env.CARDS.put(key, JSON.stringify(t), { expirationTtl: 172800 }); };
}
async function save(env, id, m, body) { await env.CARDS.put('f:' + id, body); await env.CARDS.put('m:' + id, JSON.stringify(m), { metadata: { name: m.name.slice(0, 120), at: m.at, size: body.length } }); }
const bearer = r => (r.headers.get('authorization') || '').replace(/^Bearer /, '');
async function owner(request, env, id) {
  const m = await env.CARDS.get('m:' + id, 'json'); if (!m) throw new Refuse(404, 'That card is no longer online.');
  if (!same(await hash(bearer(request)), m.key)) throw new Refuse(403, 'Only the device that shared this card can change it.'); return m;
}
async function admin(request, env) {
  if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 10) throw new Refuse(403, 'Set an ADMIN_PASSWORD of at least 10 characters in Cloudflare first.');
  if (env.BURST && !(await env.BURST.limit({ key: 'admin' + request.headers.get('cf-connecting-ip') })).success) throw new Refuse(429, 'Too many tries. Wait a minute.');
  if (!same(await hash(bearer(request)), await hash(env.ADMIN_PASSWORD))) throw new Refuse(401, 'Wrong password.');
}
const drop = (env, id) => Promise.all([env.CARDS.delete('m:' + id), env.CARDS.delete('f:' + id)]);
const guard = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex' };
const json = (v, status = 200, more = {}) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...guard, ...more } });

function page(env, url, id, m) {
  const app = env.APP_URL, t = esc(m.name), here = `${url.origin}/c/${id}/`, d = esc([[m.meta, m.series].filter(Boolean).join(', '), m.done && 'Finished ' + m.done].filter(Boolean).join('. ')), from = new URL(app).origin;
  return new Response(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>${t}</title><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="description" content="${d}"><meta name="theme-color" content="#d9302a">
<meta property="og:type" content="website"><meta property="og:site_name" content="${esc(m.binder || 'Box card binder')}"><meta property="og:title" content="${t}"><meta property="og:description" content="${d}"><meta property="og:url" content="${here}">
<meta property="og:image" content="${here}preview?v=${m.n}"><meta property="og:image:type" content="${m.files.preview.type}"><meta property="og:image:width" content="1600"><meta property="og:image:height" content="900"><meta property="og:image:alt" content="${t}"><meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="${app}icons/icon-192.png"><link rel="stylesheet" href="${app}vendor/fonts.css"><link rel="stylesheet" href="${app}card.css"></head>
<body><noscript><img src="preview" alt="${t}" style="width:100%"></noscript><script src="${app}card.js"></script></body></html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', ...guard, 'content-security-policy': `default-src 'none'; script-src ${from}; style-src ${from} 'unsafe-inline'; font-src ${from}; img-src 'self' ${from}; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` } });
}
const ADMIN = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Shared cards</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0 auto;max-width:900px;padding:24px 16px;background:#202226;color:#fff;font:17px/1.5 system-ui,sans-serif}h1{font-size:28px}input,button{font:inherit;min-height:44px;border-radius:8px;border:1px solid #ffffff3b;background:#121316;color:#fff;padding:0 14px}button{background:#d9302a;border:0;font-weight:600;cursor:pointer}button.q{background:#ffffff24}form,.r{display:flex;gap:10px;flex-wrap:wrap;align-items:center}ul{list-style:none;padding:0;display:grid;gap:10px}li{display:flex;gap:14px;align-items:center;background:#17181c;border-radius:10px;padding:10px}li img{width:128px;aspect-ratio:16/9;object-fit:cover;border-radius:6px}li div{flex:1;min-width:0;overflow-wrap:anywhere}a{color:#fff}small{color:#c9ced6}@media(max-width:560px){li{flex-wrap:wrap}}</style></head><body><h1>Shared cards</h1><form id="f"><input id="p" type="password" autocomplete="current-password" aria-label="Admin password" placeholder="Admin password"><button>Show cards</button></form><p id="s" role="status"></p><ul id="l"></ul><button id="m" class="q" hidden>Show more</button><script src="/admin.js"></script></body></html>`;
const ADMINJS = `const $=i=>document.getElementById(i);let key='',next='';
async function call(p,method){const r=await fetch(p,{method,headers:{authorization:'Bearer '+key}});const j=await r.json();if(!r.ok)throw new Error(j.error);return j}
async function load(){try{const j=await call('/api/admin/cards?cursor='+encodeURIComponent(next));next=j.cursor||'';$('m').hidden=!next;for(const c of j.cards){const li=document.createElement('li'),im=new Image(),d=document.createElement('div'),a=document.createElement('a'),s=document.createElement('small'),b=document.createElement('button');im.src='/c/'+c.id+'/preview';im.alt='';im.loading='lazy';a.href='/c/'+c.id+'/';a.target='_blank';a.textContent=c.name;s.textContent=new Date(c.at).toLocaleString()+', '+(c.size/1048576).toFixed(1)+' MB';d.append(a,document.createElement('br'),s);b.textContent='Remove';b.className='q';let sure=false;b.onclick=async()=>{if(!sure){sure=true;b.textContent='Remove for good?';b.className='';setTimeout(()=>{sure=false;b.textContent='Remove';b.className='q'},4000);return}try{await call('/api/admin/cards/'+c.id,'DELETE');li.remove()}catch(e){$('s').textContent=e.message}};li.append(im,d,b);$('l').append(li)}$('s').textContent=$('l').children.length?'':'Nothing is shared right now.'}catch(e){$('s').textContent=e.message}}
$('f').onsubmit=e=>{e.preventDefault();key=$('p').value;next='';$('l').replaceChildren();load()};$('m').onclick=load;`;

async function route(request, env) {
  const url = new URL(request.url), p = url.pathname, get = request.method === 'GET' || request.method === 'HEAD'; let m;
  if (get && p === '/') return Response.redirect(env.APP_URL, 302);
  if (get && p === '/admin') return new Response(ADMIN, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...guard, 'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" } });
  if (get && p === '/admin.js') return new Response(ADMINJS, { headers: { 'content-type': 'text/javascript', 'cache-control': 'no-store', ...guard } });
  if (get && p === '/api/admin/cards') { await admin(request, env); const l = await env.CARDS.list({ prefix: 'm:', limit: 100, cursor: url.searchParams.get('cursor') || undefined }); return json({ cards: l.keys.map(k => ({ id: k.name.slice(2), ...k.metadata })), cursor: l.list_complete ? '' : l.cursor }); }
  if (request.method === 'DELETE' && (m = /^\/api\/admin\/cards\/([a-z0-9]+)$/.exec(p)) && ID.test(m[1])) { await admin(request, env); await drop(env, m[1]); return json({ ok: true }); }
  if (request.method === 'POST' && p === '/api/cards') {
    const count = await allowance(request, env), { body, details } = await unpack(request), id = random(10), key = random(32);
    await save(env, id, { ...details, n: 1, at: Date.now(), key: await hash(key) }, body); await count(); return json({ id, key, n: 1, url: `${url.origin}/c/${id}/` }, 201);
  }
  if ((m = /^\/api\/cards\/([a-z0-9]+)$/.exec(p)) && ID.test(m[1])) {
    if (request.method === 'PUT') { const old = await owner(request, env, m[1]), count = await allowance(request, env), { body, details } = await unpack(request), n = old.n + 1; await save(env, m[1], { ...details, n, at: Date.now(), key: old.key }, body); await count(); return json({ id: m[1], n, url: `${url.origin}/c/${m[1]}/` }); }
    if (request.method === 'DELETE') { await owner(request, env, m[1]); await drop(env, m[1]); return json({ ok: true }); }
  }
  if (get && (m = /^\/c\/([a-z0-9]+)(?:\/([a-z0-9.-]*))?$/.exec(p)) && ID.test(m[1])) {
    if (m[2] === undefined) return Response.redirect(`${url.origin}/c/${m[1]}/${url.search}`, 301);
    const c = await env.CARDS.get('m:' + m[1], 'json'); if (!c) throw new Refuse(404, 'gone');
    if (m[2] === '') return page(env, url, m[1], c);
    if (m[2] === 'card.json') { const { files, key, at, n, ...d } = c, v = k => files[k] ? `${k}?v=${n}` : null; return json({ ...d, home: env.APP_URL, front: v('front'), back: v('back'), photos: Object.keys(files).filter(k => k.startsWith('build-')).map(v) }); }
    const f = c.files[m[2]]; if (!f) throw new Refuse(404, 'gone');
    const all = await env.CARDS.get('f:' + m[1], 'arrayBuffer'); if (!all) throw new Refuse(404, 'gone');
    return new Response(new Uint8Array(all, f.off, f.size), { headers: { 'content-type': f.type, 'cache-control': url.searchParams.get('v') === String(c.n) ? 'public, max-age=86400' : 'public, max-age=60', ...guard, 'content-security-policy': "default-src 'none'" } });
  }
  throw new Refuse(404, 'gone');
}
export default {
  async fetch(request, env) {
    const url = new URL(request.url), api = url.pathname.startsWith('/api/cards'), from = new URL(env.APP_URL).origin, cors = api && request.headers.get('origin') === from ? { 'access-control-allow-origin': from, vary: 'origin' } : {};
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors, 'access-control-allow-methods': 'POST, PUT, DELETE', 'access-control-allow-headers': 'authorization, content-type', 'access-control-max-age': '86400' } });
    let r;
    try { r = await route(request, env); }
    catch (e) {
      if (!(e instanceof Refuse)) console.error(JSON.stringify({ message: 'request failed', path: url.pathname, error: String(e.message) }));
      if (url.pathname.startsWith('/api/')) r = json({ error: e instanceof Refuse ? e.message : /limit/i.test(e.message) ? 'Card links are used up for today. Try again tomorrow.' : 'That did not work. Try again in a minute.' }, e.status || 500);
      else r = new Response(`<!DOCTYPE html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Card not found</title><body style="margin:0;min-height:100vh;display:grid;place-content:center;text-align:center;gap:12px;background:#3b2016;color:#fff;font:18px/1.5 system-ui;padding:20px"><h1 style="margin:0">This card is not here</h1><p style="margin:0">It may have been taken down. <a style="color:#fff" href="${esc(env.APP_URL)}">Open the binder</a></p>`, { status: e.status === 404 ? 404 : 500, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...guard } });
    }
    if (Object.keys(cors).length) { r = new Response(r.body, r); for (const k in cors) r.headers.set(k, cors[k]); }
    return r;
  },
};
