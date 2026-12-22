import { DurableObject } from 'cloudflare:workers';
/* Card links and shared binders for Box card binder: stores what people choose to share, and serves it to anyone with the link.
   Shared binders each have a small database of their own (SharedBinder below); Registry keeps the totals.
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
/* ---------- shared binders ---------- */
const PHOTO = 2 * MB, BINDER = 200 * MB, EVERYTHING = 4400 * MB, DAILY = 400 * MB, LIST = 1.5 * MB, CARDS_MAX = 600, NEW_PER_DAY = 6, NEW_ALL = 60, FILE = /^[\w-]{1,64}$/;
const FULL = 'Shared binders have run out of room for now. Your binder on this device is not affected.';
const pick = (v, list) => list.includes(v) ? v : list[0], num = (v, a, b, d) => typeof v === 'number' && Number.isFinite(v) ? Math.min(b, Math.max(a, v)) : d;
// keeps only the known parts of a binder, each in its expected shape
function tidy(d) {
  const bad = () => new Refuse(400, 'That is not a binder.'), files = new Set(), file = v => { if (v == null) return null; if (typeof v !== 'string' || !FILE.test(v)) throw bad(); files.add(v); return v; };
  if (!d || typeof d !== 'object' || !Array.isArray(d.cards)) throw bad(); if (d.cards.length > CARDS_MAX) throw new Refuse(413, `A shared binder can hold ${CARDS_MAX} cards.`);
  const pens = ['#1b1c20', '#c8261f', '#1f4e9c'], l = d.label, spots = new Set(), ids = new Set();
  const cards = d.cards.map(c => {
    const name = str(c?.name, 120).trim(), front = file(c?.front), pos = c?.pos; if (!name || !front || !Number.isInteger(pos) || pos < 0 || pos >= 9000 || spots.has(pos) || !FILE.test(c.id) || ids.has(c.id)) throw bad(); spots.add(pos); ids.add(c.id);
    return { id: c.id, pos, name, grade: str(c.grade, 30), scale: str(c.scale, 20), series: str(c.series, 120), done: /^\d{4}-\d{2}-\d{2}$/.test(c.done) ? c.done : '', finish: pick(c.finish, ['gloss', 'matte', 'holo']), notes: str(c.notes, 4000), link: /^https:\/\/[^\s"<>]{3,800}$/.test(c.link) ? c.link : '', land: !!c.land, corner: num(c.corner, 0, .15, .048), front, back: file(c.back), photos: (Array.isArray(c.photos) ? c.photos : []).slice(0, 8).map(file).filter(Boolean) };
  });
  const binder = { title: str(d.title, 50).trim() || 'Box card binder', name: str(d.name, 40).trim(), fabric: pick(d.fabric, ['Charcoal', 'Red', 'Navy', 'Olive', 'Gray']), cover: d.cover?.id ? { id: file(d.cover.id), fit: pick(d.cover.fit, ['frame', 'full']) } : null, preview: file(d.preview),
    label: l && typeof l === 'object' ? { a: str(l.a, 40), b: str(l.b, 60), pen: pick(l.pen, pens), ink: (Array.isArray(l.ink) ? l.ink : []).filter(k => typeof k?.d === 'string' && /^M[\d. L-]+$/.test(k.d)).map(k => ({ d: k.d, c: pick(k.c, pens) })) } : null, cards };
  return { binder, files };
}
// one per shared binder. Answers are { ok } or { no: status, why }, since errors lose their details between objects.
export class SharedBinder extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.sql = ctx.storage.sql; }
  get(k) { return this.ctx.storage.kv.get(k); }
  used() { return this.sql.exec('SELECT coalesce(sum(size),0) AS n FROM files').one().n; }
  async create(id, key) {
    if (this.get('key')) return false; // tables are made only here, so guessed codes leave nothing behind
    this.sql.exec('CREATE TABLE IF NOT EXISTS files(name TEXT PRIMARY KEY, type TEXT, size INTEGER, data BLOB)'); this.sql.exec('CREATE TABLE IF NOT EXISTS list(id INTEGER PRIMARY KEY, body TEXT)');
    this.ctx.storage.kv.put('id', id); this.ctx.storage.kv.put('key', key); this.ctx.storage.kv.put('n', 0);
    await this.ctx.storage.setAlarm(Date.now() + 2 * 864e5); return true; // a share that never finishes is cleared after two days
  }
  async alarm() { if (this.get('key') && !this.get('n')) await this.wipe(); }
  refuse(key) { const k = this.get('key'); return !k ? { no: 404, why: 'That binder is no longer shared.' } : !same(key, k) ? { no: 403, why: 'Only the person who shared this binder can change it.' } : null; }
  have(key) { return this.refuse(key) || { ok: true, n: this.get('n'), files: this.sql.exec('SELECT name FROM files').toArray().map(f => f.name) }; }
  async putFile(key, name, type, data) {
    const no = this.refuse(key); if (no) return no;
    if (this.sql.exec('SELECT 1 FROM files WHERE name=?', name).toArray().length) return { ok: true }; // a name always means the same picture
    const day = new Date().toISOString().slice(0, 10), t = this.get('day'), sent = (t?.day === day ? t.sent : 0) + data.byteLength, size = this.used() + data.byteLength;
    if (sent > DAILY) return { no: 429, why: 'That is a lot of photos for one day. The rest will follow tomorrow.' };
    if (size > BINDER * 1.25) return { no: 413, why: 'This binder has too many photos to share. Turn off build photos under Friends, or remove some.' };
    if (!await this.env.REGISTRY.getByName('all').grow(this.get('id'), size)) return { no: 507, why: FULL };
    this.sql.exec('INSERT OR IGNORE INTO files VALUES(?,?,?,?)', name, type, data.byteLength, data); this.ctx.storage.kv.put('day', { day, sent }); return { ok: true };
  }
  async publish(key, base, binder, need) {
    const no = this.refuse(key); if (no) return no; const n = this.get('n');
    if (base !== n) return { no: 409, why: 'This binder was updated from another device.', n };
    const sizes = new Map(this.sql.exec('SELECT name, size FROM files').toArray().map(f => [f.name, f.size])), missing = need.filter(f => !sizes.has(f));
    if (missing.length) return { no: 422, why: 'Some photos are missing.', missing };
    const size = need.reduce((a, f) => a + sizes.get(f), 0); if (size > BINDER) return { no: 413, why: 'This binder has too many photos to share. Turn off build photos under Friends, or remove some.' };
    const keep = new Set(need), at = Date.now(), v = n + 1;
    this.ctx.storage.transactionSync(() => { this.sql.exec('INSERT OR REPLACE INTO list VALUES(1,?)', JSON.stringify(binder)); this.ctx.storage.kv.put('n', v); this.ctx.storage.kv.put('at', at); for (const f of sizes.keys()) if (!keep.has(f)) this.sql.exec('DELETE FROM files WHERE name=?', f); });
    await this.env.REGISTRY.getByName('all').note(this.get('id'), { size, at, title: binder.title, name: binder.name, cards: binder.cards.length }); return { ok: true, n: v, at };
  }
  read() { const n = this.get('n'); return n ? { n, at: this.get('at'), binder: JSON.parse(this.sql.exec('SELECT body FROM list WHERE id=1').one().body) } : null; }
  version() { return this.get('n') || 0; }
  file(name) { return this.get('n') ? this.sql.exec('SELECT type, data FROM files WHERE name=?', name).toArray()[0] || null : null; }
  async wipe() { const id = this.get('id'); await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll(); if (id) await this.env.REGISTRY.getByName('all').forget(id); }
  async stop(key) { const no = this.refuse(key); if (no) return no; await this.wipe(); return { ok: true }; }
}
// a single list of what is shared, to stay inside the free storage and for the admin page
export class Registry extends DurableObject {
  constructor(ctx, env) { super(ctx, env); this.sql = ctx.storage.sql; this.sql.exec('CREATE TABLE IF NOT EXISTS binders(id TEXT PRIMARY KEY, size INTEGER, at INTEGER, title TEXT, name TEXT, cards INTEGER)'); }
  total(but) { return this.sql.exec('SELECT coalesce(sum(size),0) AS n FROM binders WHERE id<>?', but).one().n; }
  start(id, who) {
    const day = new Date().toISOString().slice(0, 10), was = this.ctx.storage.kv.get('day'), t = was?.day === day ? was : { day, all: 0, who: {} };
    if (t.all >= NEW_ALL || (t.who[who] || 0) >= NEW_PER_DAY) return 'Too many binders were shared today. Try again tomorrow.'; if (this.total('') > EVERYTHING) return FULL;
    t.all++; t.who[who] = (t.who[who] || 0) + 1; this.ctx.storage.kv.put('day', t); this.sql.exec('INSERT OR REPLACE INTO binders VALUES(?,0,?,?,?,0)', id, Date.now(), '', ''); return '';
  }
  grow(id, size) { if (this.total(id) + size > EVERYTHING) return false; this.sql.exec('UPDATE binders SET size=? WHERE id=?', size, id); return true; }
  note(id, b) { this.sql.exec('INSERT OR REPLACE INTO binders VALUES(?,?,?,?,?,?)', id, b.size, b.at, b.title, b.name, b.cards); }
  forget(id) { this.sql.exec('DELETE FROM binders WHERE id=?', id); }
  all() { return { total: this.total(''), binders: this.sql.exec('SELECT * FROM binders ORDER BY at DESC LIMIT 500').toArray() }; }
}
const told = a => { if (a.no) { const e = new Refuse(a.no, a.why); e.more = a; throw e; } return a; };
async function body(request, max) {
  const over = () => new Refuse(413, 'That is too large to share.'); if (+(request.headers.get('content-length') || 0) > max) throw over();
  const parts = [], reader = request.body?.getReader(); let size = 0; if (!reader) throw new Refuse(400, 'Nothing was sent.');
  for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > max) { await reader.cancel(); throw over(); } parts.push(value); }
  const u = new Uint8Array(size); let at = 0; for (const p of parts) { u.set(p, at); at += p.length; } return u;
}
async function binders(request, env, url, p, get) { // everything under /api/binders and /b
  let m; const at = id => env.BINDERS.getByName(id), key = async () => { if (env.SYNC && !(await env.SYNC.limit({ key: request.headers.get('cf-connecting-ip') || 'unknown' })).success) throw new Refuse(429, 'Slow down a little.'); return hash(bearer(request)); };
  if (request.method === 'POST' && p === '/api/binders') {
    const ip = request.headers.get('cf-connecting-ip') || 'unknown'; if (env.BURST && !(await env.BURST.limit({ key: ip })).success) throw new Refuse(429, 'That was a lot at once. Wait a minute and try again.');
    const id = random(10), secret = random(32), who = (await hash(new Date().toISOString().slice(0, 10) + ip + (env.ADMIN_PASSWORD || ''))).slice(0, 16), why = await env.REGISTRY.getByName('all').start(id, who); if (why) throw new Refuse(429, why);
    if (!await at(id).create(id, await hash(secret))) throw new Refuse(500, 'That did not work. Try again.'); return json({ id, key: secret }, 201);
  }
  if ((m = /^\/api\/binders\/([a-z0-9]+)(\/files(?:\/([\w-]+))?)?$/.exec(p)) && ID.test(m[1])) {
    const b = at(m[1]), open = { 'access-control-allow-origin': '*' };
    if (get && m[3]) { const f = FILE.test(m[3]) && await b.file(m[3]); if (!f) throw new Refuse(404, 'That picture is no longer shared.'); return new Response(f.data, { headers: { 'content-type': f.type, 'cache-control': 'public, max-age=604800, immutable', ...guard, ...open, 'cross-origin-resource-policy': 'cross-origin', 'content-security-policy': "default-src 'none'" } }); }
    if (get && m[2]) { const a = told(await b.have(await key())); return json({ n: a.n, files: a.files }); }
    if (get) {
      const seen = +(url.searchParams.get('n') || 0); if (seen && await b.version() === seen) return json({ n: seen, same: true });
      const v = await b.read(); if (!v) throw new Refuse(404, 'This binder is not shared any more.');
      if (url.searchParams.has('brief')) return json({ n: v.n, at: v.at, title: v.binder.title, name: v.binder.name, fabric: v.binder.fabric, ids: v.binder.cards.map(c => c.id) }); return json({ n: v.n, at: v.at, ...v.binder });
    }
    if (request.method === 'PUT' && m[3]) { const k = await key(); if (!FILE.test(m[3])) throw new Refuse(400, 'That is not a picture.'); const u = await body(request, PHOTO), type = kind(u); if (!type || u.length < 100) throw new Refuse(415, 'Only JPEG, PNG and WebP pictures can be shared.'); told(await b.putFile(k, m[3], type, u.buffer)); return json({ ok: true }); }
    if (request.method === 'PUT' && !m[2]) { const k = await key(); let d; try { d = JSON.parse(new TextDecoder().decode(await body(request, LIST))); } catch (e) { throw e instanceof Refuse ? e : new Refuse(400, 'That is not a binder.'); } const { binder, files } = tidy(d.binder), a = told(await b.publish(k, d.base, binder, [...files])); return json({ n: a.n, at: a.at }); }
    if (request.method === 'DELETE' && !m[2]) { told(await b.stop(await key())); return json({ ok: true }); }
  }
  if (get && (m = /^\/b\/([a-z0-9]+)\/?$/.exec(p)) && ID.test(m[1])) {
    const v = await at(m[1]).read(); if (!v) throw new Refuse(404, 'binder'); const b = v.binder, app = env.APP_URL, go = `${app}#b=${m[1]}`, t = esc(b.title), n = b.cards.length, d = esc(`${b.name ? b.name + '’s binder' : 'A 3D card binder'} with ${n} ${n === 1 ? 'card' : 'cards'}. Open it to flip through.`), pic = b.preview ? `${url.origin}/api/binders/${m[1]}/files/${b.preview}` : app + 'icons/preview.jpg';
    return new Response(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>${t}</title><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="description" content="${d}"><meta name="theme-color" content="#d9302a">
<meta property="og:type" content="website"><meta property="og:site_name" content="Box card binder"><meta property="og:title" content="${t}"><meta property="og:description" content="${d}"><meta property="og:url" content="${url.origin}/b/${m[1]}">
<meta property="og:image" content="${pic}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="${t}"><meta name="twitter:card" content="summary_large_image">
<meta http-equiv="refresh" content="0;url=${esc(go)}"><style>body{margin:0;min-height:100vh;display:grid;place-content:center;text-align:center;background:#3b2016;color:#fff;font:18px/1.5 system-ui,sans-serif}a{color:#fff}</style></head><body><p>Opening the binder. <a href="${esc(go)}">Open it now</a></p></body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', ...guard, 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" } });
  }
  throw new Refuse(404, 'gone');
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
const ADMIN = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Shared cards</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0 auto;max-width:900px;padding:24px 16px;background:#202226;color:#fff;font:17px/1.5 system-ui,sans-serif}h1{font-size:28px}input,button{font:inherit;min-height:44px;border-radius:8px;border:1px solid #ffffff3b;background:#121316;color:#fff;padding:0 14px}button{background:#d9302a;border:0;font-weight:600;cursor:pointer}button.q{background:#ffffff24}form,.r{display:flex;gap:10px;flex-wrap:wrap;align-items:center}ul{list-style:none;padding:0;display:grid;gap:10px}li{display:flex;gap:14px;align-items:center;background:#17181c;border-radius:10px;padding:10px}li img{width:128px;aspect-ratio:16/9;object-fit:cover;border-radius:6px}li div{flex:1;min-width:0;overflow-wrap:anywhere}a{color:#fff}small{color:#c9ced6}@media(max-width:560px){li{flex-wrap:wrap}}</style></head><body><h1>Shared cards</h1><form id="f"><input id="p" type="password" autocomplete="current-password" aria-label="Admin password" placeholder="Admin password"><button>Show what is shared</button></form><p id="s" role="status"></p><ul id="l"></ul><button id="m" class="q" hidden>Show more</button><h2 id="bh" hidden>Shared binders</h2><ul id="b"></ul><script src="/admin.js"></script></body></html>`;
const ADMINJS = `const $=i=>document.getElementById(i);let key='',next='';
async function call(p,method){const r=await fetch(p,{method,headers:{authorization:'Bearer '+key}});const j=await r.json();if(!r.ok)throw new Error(j.error);return j}
async function load(){try{const j=await call('/api/admin/cards?cursor='+encodeURIComponent(next));next=j.cursor||'';$('m').hidden=!next;for(const c of j.cards){const li=document.createElement('li'),im=new Image(),d=document.createElement('div'),a=document.createElement('a'),s=document.createElement('small'),b=document.createElement('button');im.src='/c/'+c.id+'/preview';im.alt='';im.loading='lazy';a.href='/c/'+c.id+'/';a.target='_blank';a.textContent=c.name;s.textContent=new Date(c.at).toLocaleString()+', '+(c.size/1048576).toFixed(1)+' MB';d.append(a,document.createElement('br'),s);b.textContent='Remove';b.className='q';let sure=false;b.onclick=async()=>{if(!sure){sure=true;b.textContent='Remove for good?';b.className='';setTimeout(()=>{sure=false;b.textContent='Remove';b.className='q'},4000);return}try{await call('/api/admin/cards/'+c.id,'DELETE');li.remove()}catch(e){$('s').textContent=e.message}};li.append(im,d,b);$('l').append(li)}$('s').textContent=$('l').children.length?'':'Nothing is shared right now.'}catch(e){$('s').textContent=e.message}}
async function loadB(){try{const j=await call('/api/admin/binders');$('bh').hidden=false;$('bh').textContent='Shared binders ('+(j.total/1048576).toFixed(0)+' MB of 4400 MB)';$('b').replaceChildren(...j.binders.map(c=>{const li=document.createElement('li'),d=document.createElement('div'),a=document.createElement('a'),s=document.createElement('small'),b=document.createElement('button');a.href='/b/'+c.id;a.target='_blank';a.textContent=(c.title||'Not finished yet')+(c.name?' ('+c.name+')':'');s.textContent=c.cards+' cards, '+(c.size/1048576).toFixed(1)+' MB, '+new Date(c.at).toLocaleString();d.append(a,document.createElement('br'),s);b.textContent='Remove';b.className='q';let sure=false;b.onclick=async()=>{if(!sure){sure=true;b.textContent='Remove for good?';b.className='';setTimeout(()=>{sure=false;b.textContent='Remove';b.className='q'},4000);return}try{await call('/api/admin/binders/'+c.id,'DELETE');li.remove()}catch(e){$('s').textContent=e.message}};li.append(d,b);return li}))}catch(e){$('s').textContent=e.message}}
$('f').onsubmit=e=>{e.preventDefault();key=$('p').value;next='';$('l').replaceChildren();load().then(loadB)};$('m').onclick=load;`;

async function route(request, env) {
  const url = new URL(request.url), p = url.pathname, get = request.method === 'GET' || request.method === 'HEAD'; let m;
  if (get && p === '/') return Response.redirect(env.APP_URL, 302);
  if (get && p === '/admin') return new Response(ADMIN, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...guard, 'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" } });
  if (get && p === '/admin.js') return new Response(ADMINJS, { headers: { 'content-type': 'text/javascript', 'cache-control': 'no-store', ...guard } });
  if (get && p === '/api/admin/cards') { await admin(request, env); const l = await env.CARDS.list({ prefix: 'm:', limit: 100, cursor: url.searchParams.get('cursor') || undefined }); return json({ cards: l.keys.map(k => ({ id: k.name.slice(2), ...k.metadata })), cursor: l.list_complete ? '' : l.cursor }); }
  if (request.method === 'DELETE' && (m = /^\/api\/admin\/cards\/([a-z0-9]+)$/.exec(p)) && ID.test(m[1])) { await admin(request, env); await drop(env, m[1]); return json({ ok: true }); }
  if (get && p === '/api/admin/binders') { await admin(request, env); return json(await env.REGISTRY.getByName('all').all()); }
  if (request.method === 'DELETE' && (m = /^\/api\/admin\/binders\/([a-z0-9]+)$/.exec(p)) && ID.test(m[1])) { await admin(request, env); await env.BINDERS.getByName(m[1]).wipe(); await env.REGISTRY.getByName('all').forget(m[1]); return json({ ok: true }); }
  if (p.startsWith('/api/binders') || p.startsWith('/b/')) return binders(request, env, url, p, get);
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
    const url = new URL(request.url), api = /^\/api\/(cards|binders)/.test(url.pathname), from = new URL(env.APP_URL).origin, cors = api && request.headers.get('origin') === from ? { 'access-control-allow-origin': from, vary: 'origin' } : {};
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...cors, 'access-control-allow-methods': 'GET, POST, PUT, DELETE', 'access-control-allow-headers': 'authorization, content-type', 'access-control-max-age': '86400' } });
    let r;
    try { r = await route(request, env); }
    catch (e) {
      if (!(e instanceof Refuse)) console.error(JSON.stringify({ message: 'request failed', path: url.pathname, error: String(e.message) }));
      if (url.pathname.startsWith('/api/')) r = json({ error: e instanceof Refuse ? e.message : /limit/i.test(e.message) ? 'Sharing is used up for today. Try again tomorrow.' : 'That did not work. Try again in a minute.', ...(e.more?.n !== undefined ? { n: e.more.n } : {}), ...(e.more?.missing ? { missing: e.more.missing } : {}) }, e.status || 500);
      else r = new Response(`<!DOCTYPE html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Not shared any more</title><body style="margin:0;min-height:100vh;display:grid;place-content:center;text-align:center;gap:12px;background:#3b2016;color:#fff;font:18px/1.5 system-ui;padding:20px"><h1 style="margin:0">${url.pathname.startsWith('/b/') ? 'This binder is not shared any more' : 'This card is not here'}</h1><p style="margin:0">${url.pathname.startsWith('/b/') ? 'Ask for a new link.' : 'It may have been taken down.'} <a style="color:#fff" href="${esc(env.APP_URL)}">Open the binder</a></p>`, { status: e.status === 404 ? 404 : 500, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...guard } });
    }
    if (Object.keys(cors).length) { r = new Response(r.body, r); for (const k in cors) r.headers.set(k, cors[k]); }
    return r;
  },
};
