import { DurableObject } from 'cloudflare:workers';
/* Card links and shared binders for Box card binder: stores what people choose to share, and serves it to anyone with the link.
   Shared binders each have a small database of their own (SharedBinder below); Registry keeps the totals.
   One card is two entries in storage: m:<id> (details) and f:<id> (its pictures, packed one after another). */
const MB = 1048576, MAX_CARD = 8 * MB, MAX_DETAILS = 24000, MAX_FILES = 12, PER_PERSON = 20, PER_DAY = 200;
const NAME = /^(front|back|preview|motion|build-[1-8])$/, ID = /^[a-z0-9]{10}$/;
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
  return { body, details: { name, meta: str(c.meta, 60), series: str(c.series, 120), done: str(c.done, 40), notes: str(c.notes, 4000), binder: str(c.binder, 60), link: /^https:\/\/[^\s"<>]{3,800}$/.test(c.link) ? c.link : '', ...(REVIEW.test(c.review) ? { review: c.review } : {}), finish: ['gloss', 'matte', 'holo'].includes(c.finish) ? c.finish : 'gloss', corner: Number.isFinite(c.corner) ? Math.min(.15, Math.max(0, c.corner)) : .048, land: !!c.land, files } };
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
/* ---------- the list of Dalong reviews ---------- */
// Names and page addresses only, read from the public catalogue pages of dalong.net, so the app can suggest a kit's review. The reviews themselves stay on that site.
const REVIEW = /^https:\/\/www\.dalong\.net\/reviews\/[\w\/.-]{3,160}\.html?$/, DALONG = 'https://www.dalong.net', READER = 'BoxCardBinder/1.0 (+https://atomicshogun.github.io/box-card-binder/)';
const WEEK = 7 * 864e5, KIT_PAGES = 30, KIT_START = ['hg/hg_cata_e', 'mg/mg_cata_e', 'rg/rg_cata_e', 'cg/cglist_e', 'cg/cg_cata_e', 'etc/getc_cata_e', 'bf/bf_cata_e', 'ib/ib_cata_e', 'seed/seed_cata_e', '00/00_cata_e', 'age/age_cata_e', 'pg/pg_cata_e', 'sd/sd_cata_e', 'old/old_cata_e', 'index_e'].map(p => `/reviews/${p}.htm`);
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }, plain = t => t.replace(/<[^>]*>/g, ' ').replace(/&(#x?[\da-f]+|\w+);/gi, (m, e) => e[0] === '#' ? String.fromCodePoint(Math.min(0x10ffff, e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1)) || 32) : ENT[e.toLowerCase()] ?? m).replace(/\s+/g, ' ').trim();
const gradeIn = t => [[/mgsd/i, 'MGSD'], [/mgex/i, 'MGEX'], [/re ?\/ ?100/i, 'RE100'], [/full mechanics/i, 'Full Mechanics'], [/entry grade|\beg\b/i, 'EG'], [/perfect grade|\bpg\b/i, 'PG'], [/real grade|\brg\b/i, 'RG'], [/master grade|\bmg\b/i, 'MG'], [/high grade|\bhg[a-z]{0,2}\b/i, 'HG'], [/\bsd\b|bb senshi/i, 'SD']].find(([r]) => r.test(t || ''))?.[1] || '';
function kitsOn(html, address) { // [{ path, name, grade, section }] and further catalogue pages
  const kits = new Map(), more = new Set(); let big = '', sub = '', row = ''; const dir = address.split('/')[2], own = { hg: 'HG', mg: 'MG', rg: 'RG', pg: 'PG', sd: 'SD' };
  for (const m of html.replace(/<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1>/gi, '').matchAll(/<h([1-4])\b[^>]*>([\s\S]*?)<\/h\1>|<(tr)\b|<td\b[^>]*>\s*([^<]{1,20}?)\s*<\/td>|<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    if (m[1]) { const t = plain(m[2]).replace(/^[^\w(]+/, '').slice(0, 80); if (+m[1] > 2) sub = t; else { big = +m[1] > 1 ? t : ''; sub = ''; } continue; }
    if (m[3]) { row = ''; continue; } if (m[4]) { row = gradeIn(m[4]) || row; continue; }
    const h = /href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(m[5]); if (!h) continue; let u; try { u = new URL(plain(h[1] ?? h[2] ?? h[3]), DALONG + address); } catch { continue; } if (!/^(www\.)?dalong\.net$/.test(u.hostname)) continue;
    if (/^\/reviews\/[a-z0-9]+\/(?!metc)[a-z0-9]+_cata_e\.htm$/.test(u.pathname)) { more.add(u.pathname); continue; }
    const k = /^\/reviews\/([\w-]+\/[\w-]+\/([\w-]+?)(?:_p)?(?:_e)?\.htm)$/.exec(u.pathname); if (!k || /_i(_e)?\.htm$/.test(k[1])) continue;
    const alt = plain(/<img\b[^>]*\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[6])?.slice(1).find(Boolean) || ''), text = plain(m[6]), tagged = alt && text !== alt && text.endsWith(alt), name = (tagged ? alt : text || alt).slice(0, 120); if (name.length < 2) continue;
    const cg = { cgm: 'MG', cgh: 'HG', cgr: 'RG', cgre: 'RE100', cgp: 'PG', cgs: 'SD' }[/^cg[a-z]+/.exec(k[2])?.[0]], grade = gradeIn(tagged ? text.slice(0, -alt.length) : '') || row || gradeIn(sub) || gradeIn(big) || own[dir] || cg || own[k[1].split('/')[0]] || '', old = kits.get(k[1]);
    if (!old) kits.set(k[1], { path: k[1], name, grade, section: [big, sub].filter(Boolean).join(' / ') }); else if (!old.grade) old.grade = grade;
  }
  return { kits: [...kits.values()], more: [...more] };
}
// true unless robots.txt asks readers like this one to stay away from the address
function welcome(robots, path) { let mine = false, was = false, best = ['', true]; for (const l of robots.split(/\r?\n/)) { const [, f, v] = /^\s*([\w-]+)\s*:\s*([^#]*?)\s*(?:#.*)?$/.exec(l) || []; if (!f) continue; const k = f.toLowerCase(); if (k === 'user-agent') { if (!was) mine = false; was = true; if (v === '*' || /boxcardbinder/i.test(v)) mine = true; continue; } was = false; if (mine && v && (k === 'disallow' || k === 'allow') && new RegExp('^' + v.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$')).test(path) && v.length >= best[0].length) best = [v, k === 'allow']; } return best[1]; }
/* ---------- shared binders ---------- */
const PIECE = 18e5; // storage takes at most 2 MB at a time, so longer moving pictures are kept in pieces
const PHOTO = 2 * MB, MOTION = 4 * MB, BINDER = 200 * MB, EVERYTHING = 4400 * MB, DAILY = 400 * MB, LIST = 1.5 * MB, CARDS_MAX = 600, NEW_PER_DAY = 6, NEW_ALL = 60, FILE = /^[\w-]{1,64}$/;
const FULL = 'Shared binders have run out of room for now. Your binder on this device is not affected.';
const pick = (v, list) => list.includes(v) ? v : list[0], num = (v, a, b, d) => typeof v === 'number' && Number.isFinite(v) ? Math.min(b, Math.max(a, v)) : d;
// keeps only the known parts of a binder, each in its expected shape
function tidy(d) {
  const bad = () => new Refuse(400, 'That is not a binder.'), files = new Set(), file = v => { if (v == null) return null; if (typeof v !== 'string' || !FILE.test(v)) throw bad(); files.add(v); return v; };
  if (!d || typeof d !== 'object' || !Array.isArray(d.cards)) throw bad(); if (d.cards.length > CARDS_MAX) throw new Refuse(413, `A shared binder can hold ${CARDS_MAX} cards.`);
  const pens = ['#1b1c20', '#c8261f', '#1f4e9c'], l = d.label, spots = new Set(), ids = new Set();
  const cards = d.cards.map(c => {
    const name = str(c?.name, 120).trim(), front = file(c?.front), pos = c?.pos; if (!name || !front || !Number.isInteger(pos) || pos < 0 || pos >= 9000 || spots.has(pos) || !FILE.test(c.id) || ids.has(c.id)) throw bad(); spots.add(pos); ids.add(c.id);
    return { id: c.id, pos, name, grade: str(c.grade, 30), scale: str(c.scale, 20), series: str(c.series, 120), done: /^\d{4}-\d{2}-\d{2}$/.test(c.done) ? c.done : '', finish: pick(c.finish, ['gloss', 'matte', 'holo']), notes: str(c.notes, 4000), link: /^https:\/\/[^\s"<>]{3,800}$/.test(c.link) ? c.link : '', ...(REVIEW.test(c.review) ? { review: c.review } : {}), land: !!c.land, corner: num(c.corner, 0, .15, .048), front, back: file(c.back), photos: (Array.isArray(c.photos) ? c.photos : []).slice(0, 8).map(file).filter(Boolean) };
  });
  const binder = { title: str(d.title, 50).trim() || 'Box card binder', name: str(d.name, 40).trim(), fabric: pick(d.fabric, ['Charcoal', 'Red', 'Navy', 'Olive', 'Gray']), cover: d.cover?.id ? { id: file(d.cover.id), fit: pick(d.cover.fit, ['frame', 'full']) } : null, preview: file(d.preview), motion: file(d.motion),
    label: l && typeof l === 'object' ? { a: str(l.a, 40), b: str(l.b, 60), pen: pick(l.pen, pens), ink: (Array.isArray(l.ink) ? l.ink : []).filter(k => typeof k?.d === 'string' && /^M[\d. L-]+$/.test(k.d)).map(k => ({ d: k.d, c: pick(k.c, pens) })) } : null, cards };
  return { binder, files };
}
/* ---------- syncing one binder between someone's own devices ---------- */
// Lives in the same kind of store as a shared binder, under the name 's:' + id, so it can never be reached as one. Every item (a card, the settings, a friend) carries the time it was changed; the newest change wins.
const SLICE = 15e5, SYNC_ROOM = 400 * MB, SYNC_FILE = 34 * MB, SYNC_DAILY = 900 * MB, ITEM = 4e5, ITEMS = 4000, WHERE = /^((cards|friends)\/[\w-]{1,64}|(binder|share)\/main)$/, TYPE = /^(image\/[\w.+-]{1,20}|application\/pdf)$/;
class SyncStore extends DurableObject {
  tables() { this.sql.exec('CREATE TABLE IF NOT EXISTS items(path TEXT PRIMARY KEY, t INTEGER, n INTEGER, doc TEXT, files TEXT)'); this.sql.exec('CREATE TABLE IF NOT EXISTS pics(name TEXT PRIMARY KEY, type TEXT, size INTEGER, at INTEGER, whole INTEGER)'); this.sql.exec('CREATE TABLE IF NOT EXISTS slices(name TEXT, i INTEGER, data BLOB, PRIMARY KEY(name, i))'); }
  room() { return this.sql.exec('SELECT coalesce(sum(size),0) AS n FROM pics').one().n; }
  // what changed after n, about 2 MB at a time
  syncRead(key, n) {
    const no = this.refuse(key); if (no) return no; this.tables(); const items = []; let size = 0, upto = this.get('n') || 0, more = false;
    for (const r of this.sql.exec('SELECT * FROM items WHERE n>? ORDER BY n', n)) { if (size > 2e6) { more = true; break; } items.push({ path: r.path, t: r.t, doc: r.doc, files: JSON.parse(r.files) }); size += (r.doc?.length || 0) + 200; upto = r.n; }
    return { ok: true, n: upto, more, now: Date.now(), items };
  }
  // which of these pictures are still needed, and which slices of them are already here
  syncWants(key, names) { const no = this.refuse(key); if (no) return no; this.tables(); const need = {}; for (const f of names) { const p = this.sql.exec('SELECT whole FROM pics WHERE name=?', f).toArray()[0]; if (!p?.whole) need[f] = p ? this.sql.exec('SELECT i FROM slices WHERE name=?', f).toArray().map(r => r.i) : []; } return { ok: true, need }; }
  async syncSlice(key, name, i, size, type, data) {
    const no = this.refuse(key); if (no) return no; this.tables(); const count = Math.ceil(size / SLICE); if (!(size > 0 && size <= SYNC_FILE) || i >= count || data.byteLength !== Math.min(SLICE, size - i * SLICE)) return { no: 400, why: 'That is not part of a picture.' };
    const p = this.sql.exec('SELECT size, whole FROM pics WHERE name=?', name).toArray()[0]; if (p?.whole) return { ok: true }; if (p && p.size !== size) return { no: 409, why: 'That picture does not match.' };
    const day = new Date().toISOString().slice(0, 10), t = this.get('day'), sent = (t?.day === day ? t.sent : 0) + data.byteLength; if (sent > SYNC_DAILY) return { no: 429, why: 'That is a lot of photos for one day. The rest will follow tomorrow.' };
    if (!p) { const all = this.room() + size; if (all > SYNC_ROOM) return { no: 413, why: `Syncing has room for ${SYNC_ROOM / MB} MB, and this binder is larger. Everything is still safe on this device.` }; if (!await this.env.REGISTRY.getByName('all').grow(this.get('id'), all)) return { no: 507, why: FULL }; this.sql.exec('INSERT OR IGNORE INTO pics VALUES(?,?,?,?,0)', name, type, size, Date.now()); }
    this.sql.exec('INSERT OR REPLACE INTO slices VALUES(?,?,?)', name, i, data); this.ctx.storage.kv.put('day', { day, sent });
    if (this.sql.exec('SELECT count(*) AS n FROM slices WHERE name=?', name).one().n === count) this.sql.exec('UPDATE pics SET whole=1, at=? WHERE name=?', Date.now(), name); return { ok: true };
  }
  syncPiece(key, name, i) { const no = this.refuse(key); if (no) return no; this.tables(); const p = this.sql.exec('SELECT type, size FROM pics WHERE name=? AND whole=1', name).toArray()[0], d = p && this.sql.exec('SELECT data FROM slices WHERE name=? AND i=?', name, i).toArray()[0]; return d ? { ok: true, type: p.type, size: p.size, data: d.data } : { no: 404, why: 'That picture is not here any more.' }; }
  async syncWrite(key, items) {
    const no = this.refuse(key); if (no) return no; this.tables(); const now = Date.now(), missing = new Set(); for (const x of items) for (const f of x.files) if (!this.sql.exec('SELECT 1 FROM pics WHERE name=? AND whole=1', f).toArray().length) missing.add(f); if (missing.size) return { no: 422, why: 'Some photos are missing.', missing: [...missing] };
    if (this.sql.exec('SELECT count(*) AS n FROM items').one().n + items.length > ITEMS * 2) return { no: 413, why: 'This binder has too many cards to sync.' };
    let n = this.get('n') || 0; const older = [];
    this.ctx.storage.transactionSync(() => { for (const x of items) { const t = Math.min(x.t, now + 6e4), old = this.sql.exec('SELECT t, doc FROM items WHERE path=?', x.path).toArray()[0]; if (old && old.t >= t && old.doc !== x.doc) { older.push(x.path); continue; } if (old && old.doc === x.doc) continue; this.sql.exec('INSERT OR REPLACE INTO items VALUES(?,?,?,?,?)', x.path, t, ++n, x.doc, JSON.stringify(x.files)); } this.ctx.storage.kv.put('n', n); });
    // pictures that no item uses any more go after two days, so a device that is still fetching is not cut off
    const used = new Set(); let cards = 0; for (const r of this.sql.exec('SELECT path, doc IS NULL AS gone, files FROM items')) if (!r.gone) { for (const f of JSON.parse(r.files)) used.add(f); if (r.path.startsWith('cards/')) cards++; } for (const p of this.sql.exec('SELECT name FROM pics WHERE at<?', now - 2 * 864e5).toArray()) if (!used.has(p.name)) { this.sql.exec('DELETE FROM slices WHERE name=?', p.name); this.sql.exec('DELETE FROM pics WHERE name=?', p.name); }
    await this.env.REGISTRY.getByName('all').note(this.get('id'), { size: this.room(), at: now, title: '', name: '', cards }); return { ok: true, n, older };
  }
}
// one per shared binder. Answers are { ok } or { no: status, why }, since errors lose their details between objects.
export class SharedBinder extends SyncStore {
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
    const rest = data.byteLength > PIECE; if (rest) this.sql.exec('CREATE TABLE IF NOT EXISTS more(name TEXT, i INTEGER, data BLOB, PRIMARY KEY(name, i))');
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('INSERT OR IGNORE INTO files VALUES(?,?,?,?)', name, type, data.byteLength, rest ? data.slice(0, PIECE) : data);
      for (let i = 1; i * PIECE < data.byteLength; i++) this.sql.exec('INSERT OR REPLACE INTO more VALUES(?,?,?)', name, i, data.slice(i * PIECE, (i + 1) * PIECE));
    }); this.ctx.storage.kv.put('day', { day, sent }); return { ok: true };
  }
  async publish(key, base, binder, need, same) { // same: only the moving picture was added, so it stays the same version
    const no = this.refuse(key); if (no) return no; const n = this.get('n');
    if (base !== n) return { no: 409, why: 'This binder was updated from another device.', n };
    const sizes = new Map(this.sql.exec('SELECT name, size FROM files').toArray().map(f => [f.name, f.size])), missing = need.filter(f => !sizes.has(f));
    if (missing.length) return { no: 422, why: 'Some photos are missing.', missing };
    const size = need.reduce((a, f) => a + sizes.get(f), 0); if (size > BINDER) return { no: 413, why: 'This binder has too many photos to share. Turn off build photos under Friends, or remove some.' };
    const keep = new Set(need), still = same === true && n > 0, at = still ? this.get('at') : Date.now(), v = still ? n : n + 1;
    this.ctx.storage.transactionSync(() => { this.sql.exec('INSERT OR REPLACE INTO list VALUES(1,?)', JSON.stringify(binder)); this.ctx.storage.kv.put('n', v); this.ctx.storage.kv.put('at', at); for (const [f, z] of sizes) if (!keep.has(f)) { this.sql.exec('DELETE FROM files WHERE name=?', f); if (z > PIECE) this.sql.exec('DELETE FROM more WHERE name=?', f); } });
    await this.env.REGISTRY.getByName('all').note(this.get('id'), { size, at, title: binder.title, name: binder.name, cards: binder.cards.length }); return { ok: true, n: v, at };
  }
  read() { const n = this.get('n'); return n ? { n, at: this.get('at'), binder: JSON.parse(this.sql.exec('SELECT body FROM list WHERE id=1').one().body) } : null; }
  version() { return this.get('n') || 0; }
  file(name) {
    const f = this.get('n') ? this.sql.exec('SELECT type, size, data FROM files WHERE name=?', name).toArray()[0] : null; if (!f) return null; if (f.data.byteLength === f.size) return { type: f.type, data: f.data };
    const u = new Uint8Array(f.size); let at = 0; for (const d of [f.data, ...this.sql.exec('SELECT data FROM more WHERE name=? ORDER BY i', name).toArray().map(r => r.data)]) { u.set(new Uint8Array(d), at); at += d.byteLength; } return { type: f.type, data: u.buffer };
  }
  async wipe() { const id = this.get('id'); await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll(); if (id) await this.env.REGISTRY.getByName('all').forget(id); }
  async stop(key) { const no = this.refuse(key); if (no) return no; await this.wipe(); return { ok: true }; }
}
async function sync(request, env, url, p, get) { // everything under /api/sync
  let m; const all = () => env.REGISTRY.getByName('all'), ip = request.headers.get('cf-connecting-ip') || 'unknown', burst = async () => { if (env.BURST && !(await env.BURST.limit({ key: 'sync' + ip })).success) throw new Refuse(429, 'That was a lot at once. Wait a minute and try again.'); };
  const read = async max => { if (+(request.headers.get('content-length') || 0) > max) throw new Refuse(413, 'That is too large to sync.'); const b = await request.arrayBuffer(); if (b.byteLength > max) throw new Refuse(413, 'That is too large to sync.'); return b; }, parse = async max => { try { return JSON.parse(new TextDecoder().decode(await read(max))); } catch (e) { throw e instanceof Refuse ? e : new Refuse(400, 'That was not understood.'); } };
  if (request.method === 'POST' && p === '/api/sync') {
    await burst(); const id = random(10), secret = random(32), who = (await hash(new Date().toISOString().slice(0, 10) + ip + (env.ADMIN_PASSWORD || ''))).slice(0, 16), why = await all().start('s:' + id, who); if (why) throw new Refuse(429, why);
    if (!await env.BINDERS.getByName('s:' + id).create('s:' + id, await hash(secret))) throw new Refuse(500, 'That did not work. Try again.'); return json({ id, key: secret }, 201);
  }
  if (request.method === 'POST' && p === '/api/sync/join') { await burst(); const d = await parse(200), c = typeof d?.code === 'string' ? d.code.toLowerCase().replace(/[^a-z0-9]/g, '') : '', a = c.length === 8 && await all().unpair(await hash('pair' + c)); if (!a) throw new Refuse(404, 'That code does not work. Codes last 10 minutes and can be used once. Get a new one on your other device.'); if (a.no) throw new Refuse(a.no, a.why); return json({ id: a.id, key: a.key }); }
  if (!(m = /^\/api\/sync\/([a-z0-9]{10})(?:\/(\w+)(?:\/([\w-]+)\/(\d{1,3}))?)?$/.exec(p))) throw new Refuse(404, 'gone');
  if (env.SYNC && !(await env.SYNC.limit({ key: ip })).success) throw new Refuse(429, 'Slow down a little.'); const b = env.BINDERS.getByName('s:' + m[1]), secret = bearer(request), k = await hash(secret), what = m[2] || '';
  if (get && !what) { const a = told(await b.syncRead(k, Math.max(0, +(url.searchParams.get('n') || 0) || 0))); return json({ n: a.n, more: a.more, now: a.now, items: a.items }); }
  if (request.method === 'DELETE' && !what) { told(await b.stop(k)); return json({ ok: true }); }
  if (request.method === 'POST' && what === 'wants') { const d = await parse(2e5); if (!Array.isArray(d) || d.length > 2000 || !d.every(f => FILE.test(f))) throw new Refuse(400, 'That was not understood.'); return json({ need: told(await b.syncWants(k, d)).need }); }
  if (request.method === 'POST' && what === 'pair') { const have = b.have(k); told(await have); const code = random(8); await all().pair(await hash('pair' + code), m[1], secret); return json({ code, minutes: 10 }); }
  if (request.method === 'PUT' && !what) {
    const d = await parse(4 * MB); if (!Array.isArray(d) || !d.length || d.length > 500) throw new Refuse(400, 'That was not understood.');
    const items = d.map(x => { const ok = x && WHERE.test(x.path) && Number.isFinite(x.t) && x.t >= 0 && (x.doc === null || typeof x.doc === 'string' && x.doc.length <= ITEM) && Array.isArray(x.files) && x.files.length <= 200 && x.files.every(f => FILE.test(f)); if (!ok) throw new Refuse(400, 'That was not understood.'); if (x.doc !== null) try { const o = JSON.parse(x.doc); if (!o || typeof o !== 'object' || Array.isArray(o)) throw 0; } catch { throw new Refuse(400, 'That was not understood.'); } return { path: x.path, t: Math.floor(x.t), doc: x.doc, files: x.doc === null ? [] : [...new Set(x.files)] }; });
    const a = told(await b.syncWrite(k, items)); return json({ n: a.n, older: a.older });
  }
  if (what === 'files' && m[3] && FILE.test(m[3])) {
    if (request.method === 'PUT') { const type = url.searchParams.get('type') || '', size = +(url.searchParams.get('size') || 0); if (!TYPE.test(type) || !Number.isInteger(size)) throw new Refuse(415, 'Only pictures and PDFs can be synced.'); told(await b.syncSlice(k, m[3], +m[4], size, type, await read(SLICE))); return json({ ok: true }); }
    if (get) { const a = told(await b.syncPiece(k, m[3], +m[4])); return new Response(a.data, { headers: { 'content-type': 'application/octet-stream', 'x-type': a.type, 'x-size': String(a.size), 'cache-control': 'no-store', 'access-control-expose-headers': 'x-type, x-size', ...guard } }); }
  }
  throw new Refuse(404, 'gone');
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
  // codes for linking a device: kept scrambled, for ten minutes, for one use
  pair(code, id, key) { this.sql.exec('CREATE TABLE IF NOT EXISTS pairs(code TEXT PRIMARY KEY, id TEXT, key TEXT, until INTEGER)'); this.sql.exec('DELETE FROM pairs WHERE until<? OR id=?', Date.now(), id); this.sql.exec('INSERT OR REPLACE INTO pairs VALUES(?,?,?,?)', code, id, key, Date.now() + 6e5); }
  unpair(code) {
    this.sql.exec('CREATE TABLE IF NOT EXISTS pairs(code TEXT PRIMARY KEY, id TEXT, key TEXT, until INTEGER)'); const hour = Math.floor(Date.now() / 36e5), w = this.ctx.storage.kv.get('wrong'), wrong = w?.hour === hour ? w.n : 0; if (wrong > 300) return { no: 429, why: 'Too many wrong codes were tried. Try again in an hour.' };
    const r = this.sql.exec('SELECT id, key FROM pairs WHERE code=? AND until>?', code, Date.now()).toArray()[0]; if (!r) { this.ctx.storage.kv.put('wrong', { hour, n: wrong + 1 }); return null; } this.sql.exec('DELETE FROM pairs WHERE code=?', code); return { id: r.id, key: r.key };
  }
  // the review list: kept for a week, then read again one page per alarm, a second and a half apart. The old list stays in use until a complete new one is there.
  async kits() {
    const kv = this.ctx.storage.kv, at = kv.get('kitsAt') || 0, now = Date.now(); if (now - at > WEEK && now - (kv.get('kitsTry') || 0) > (at ? 6 : 1) * 36e5) {
      this.sql.exec('CREATE TABLE IF NOT EXISTS kits(path TEXT PRIMARY KEY, name TEXT, grade TEXT, section TEXT)'); this.sql.exec('CREATE TABLE IF NOT EXISTS kitpages(page TEXT PRIMARY KEY, done INTEGER)'); this.sql.exec('CREATE TABLE IF NOT EXISTS kitlist(id INTEGER PRIMARY KEY, body TEXT)');
      this.sql.exec('DELETE FROM kits'); this.sql.exec('DELETE FROM kitpages'); for (const p of KIT_START) this.sql.exec('INSERT INTO kitpages VALUES(?,0)', p); kv.put('kitsTry', now); kv.delete('kitsRobots'); await this.ctx.storage.setAlarm(now);
    }
    return at ? this.sql.exec('SELECT body FROM kitlist WHERE id=1').toArray()[0]?.body || null : null;
  }
  async alarm() {
    const kv = this.ctx.storage.kv, next = this.sql.exec('SELECT page FROM kitpages WHERE done=0 ORDER BY rowid LIMIT 1').toArray()[0]?.page, read = async p => { const r = await fetch(DALONG + p, { headers: { 'user-agent': READER }, signal: AbortSignal.timeout(20000) }); return { r, u: r.ok ? new Uint8Array(await r.arrayBuffer()) : null }; };
    if (next) {
      let found = -1; try {
        let rules = kv.get('kitsRobots'); if (rules === undefined) { const { r, u } = await read('/robots.txt'); if (!u && r.status >= 500) throw new Error('robots.txt ' + r.status); rules = u && !/html/i.test(r.headers.get('content-type') || '') ? new TextDecoder().decode(u).slice(0, 5e4) : ''; kv.put('kitsRobots', rules); }
        if (welcome(rules, next)) { const { r, u } = await read(next); if (u && u.length < 6 * MB) { const cs = /charset=["']?([\w-]+)/i.exec((r.headers.get('content-type') || '') + ' ' + new TextDecoder('latin1').decode(u.subarray(0, 2000)))?.[1] || 'utf-8'; let d; try { d = new TextDecoder(cs); } catch { d = new TextDecoder(); }
          const { kits, more } = kitsOn(d.decode(u), next); found = kits.length; if (!found) { const h = d.decode(u), i = Math.max(0, h.search(/_p_e\.htm/i)); console.log(JSON.stringify({ message: 'no kits on review page', page: next, near: h.slice(Math.max(0, i - 400), i + 500) })); } for (const k of kits) this.sql.exec("INSERT INTO kits VALUES(?,?,?,?) ON CONFLICT(path) DO UPDATE SET grade=CASE WHEN kits.grade='' THEN excluded.grade ELSE kits.grade END, section=CASE WHEN kits.section='' THEN excluded.section ELSE kits.section END", k.path, k.name, k.grade, k.section);
          for (const p of more) if (this.sql.exec('SELECT count(*) AS n FROM kitpages').one().n < KIT_PAGES) this.sql.exec('INSERT OR IGNORE INTO kitpages VALUES(?,0)', p); } else console.log(JSON.stringify({ message: 'review page skipped', page: next, status: r.status })); }
        else console.log(JSON.stringify({ message: 'review page not allowed by robots.txt', page: next }));
      } catch (e) { console.error(JSON.stringify({ message: 'review page failed', page: next, error: String(e.message) })); }
      if (found >= 0) console.log(JSON.stringify({ message: 'review page read', page: next, kits: found })); this.sql.exec('UPDATE kitpages SET done=1 WHERE page=?', next); await this.ctx.storage.setAlarm(Date.now() + 1500); return;
    }
    const all = this.sql.exec('SELECT * FROM kits ORDER BY rowid').toArray(), was = kv.get('kitsCount') || 0; if (all.length < Math.max(100, was * .6)) { console.error(JSON.stringify({ message: 'review list too short, kept the old one', kits: all.length, was })); return; }
    const sections = [...new Set(all.map(k => k.section))], body = JSON.stringify({ at: Date.now(), sections, kits: all.map(k => [k.path, k.name, k.grade, sections.indexOf(k.section)]) }); this.sql.exec('INSERT OR REPLACE INTO kitlist VALUES(1,?)', body); await this.env.CARDS.put('r:list', body); kv.put('kitsAt', Date.now()); kv.put('kitsCount', all.length); this.sql.exec('DELETE FROM kits'); console.log(JSON.stringify({ message: 'review list ready', kits: all.length, bytes: body.length }));
  }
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
    if (get && m[3]) { let f = FILE.test(m[3]) && await b.file(m[3]), late = false; if (!f && /^(mv-|p)[a-z0-9]+-[a-z0-9]+$/.test(m[3])) { const v = (await b.read())?.binder, now = v && (m[3][0] === 'm' && v.motion || v.preview); f = now && await b.file(now); late = true; } // links already posted ask for the preview they first saw, so they get the current one
      if (!f) throw new Refuse(404, 'That picture is no longer shared.'); return new Response(f.data, { headers: { 'content-type': f.type, 'cache-control': late ? 'public, max-age=60' : 'public, max-age=604800, immutable', ...guard, ...open, 'cross-origin-resource-policy': 'cross-origin', 'content-security-policy': "default-src 'none'" } }); }
    if (get && m[2]) { const a = told(await b.have(await key())); return json({ n: a.n, files: a.files }); }
    if (get) {
      const seen = +(url.searchParams.get('n') || 0); if (seen && await b.version() === seen) return json({ n: seen, same: true });
      const v = await b.read(); if (!v) throw new Refuse(404, 'This binder is not shared any more.');
      if (url.searchParams.has('brief')) return json({ n: v.n, at: v.at, title: v.binder.title, name: v.binder.name, fabric: v.binder.fabric, label: v.binder.label || null, ids: v.binder.cards.map(c => c.id) }); return json({ n: v.n, at: v.at, ...v.binder });
    }
    if (request.method === 'PUT' && m[3]) { const k = await key(); if (!FILE.test(m[3])) throw new Refuse(400, 'That is not a picture.'); const u = await body(request, m[3].startsWith('mv-') ? MOTION : PHOTO), type = kind(u); if (!type || u.length < 100) throw new Refuse(415, 'Only JPEG, PNG and WebP pictures can be shared.'); told(await b.putFile(k, m[3], type, u.buffer)); return json({ ok: true }); }
    if (request.method === 'PUT' && !m[2]) { const k = await key(); let d; try { d = JSON.parse(new TextDecoder().decode(await body(request, LIST))); } catch (e) { throw e instanceof Refuse ? e : new Refuse(400, 'That is not a binder.'); } const { binder, files } = tidy(d.binder), a = told(await b.publish(k, d.base, binder, [...files], d.same)); return json({ n: a.n, at: a.at }); }
    if (request.method === 'DELETE' && !m[2]) { told(await b.stop(await key())); return json({ ok: true }); }
  }
  if (get && (m = /^\/b\/([a-z0-9]+)\/?$/.exec(p)) && ID.test(m[1])) {
    const v = await at(m[1]).read(); if (!v) throw new Refuse(404, 'binder'); const b = v.binder, app = env.APP_URL, go = `${app}#b=${m[1]}`, t = esc(b.title), n = b.cards.length, d = esc(`${b.name ? b.name + '’s binder' : 'A 3D card binder'} with ${n} ${n === 1 ? 'card' : 'cards'}. Open it to flip through.`), move = !!b.motion && !small(request), show = move ? b.motion : b.preview, pic = show ? `${url.origin}/api/binders/${m[1]}/files/${show}` : app + 'icons/preview.jpg';
    return new Response(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>${t}</title><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="description" content="${d}"><meta name="theme-color" content="#d9302a">
<meta property="og:type" content="website"><meta property="og:site_name" content="Box card binder"><meta property="og:title" content="${t}"><meta property="og:description" content="${d}"><meta property="og:url" content="${url.origin}/b/${m[1]}">
<meta property="og:image" content="${pic}"><meta property="og:image:type" content="image/${move ? 'webp' : 'jpeg'}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="${t}"><meta name="twitter:card" content="summary_large_image">
<meta http-equiv="refresh" content="0;url=${esc(go)}"><style>body{margin:0;min-height:100vh;display:grid;place-content:center;text-align:center;background:#3b2016;color:#fff;font:18px/1.5 system-ui,sans-serif}a{color:#fff}</style></head><body><p>Opening the binder. <a href="${esc(go)}">Open it now</a></p></body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', ...guard, 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" } });
  }
  throw new Refuse(404, 'gone');
}

/* ---------- series logos, from The Movie Database (TMDB) ---------- */
/*SERIES (from series.py)*/
const SERIES=[["gundam","Mobile Suit Gundam",1979,"tv",["0079","msg","first gundam","original gundam","gundam 0079","mobile suit gundam 0079"]],["zeta","Mobile Suit Zeta Gundam",1985,"tv",["z gundam","mobile suit z gundam","gundam zeta"]],["zz","Mobile Suit Gundam ZZ",1986,"tv",["double zeta","zz gundam","gundam double zeta"]],["cca","Mobile Suit Gundam: Char's Counterattack",1988,"movie",["cca","chars counter attack"]],["0080","Mobile Suit Gundam 0080: War in the Pocket",1989,"tv",["0080","war in the pocket","gundam 0080"]],["0083","Mobile Suit Gundam 0083: Stardust Memory",1991,"tv",["0083","stardust memory","gundam 0083"]],["f91","Mobile Suit Gundam F91",1991,"movie",["f91"]],["victory","Mobile Suit Victory Gundam",1993,"tv",["victory","v gundam","gundam victory","mobile suit v gundam"]],["08ms","Mobile Suit Gundam: The 08th MS Team",1996,"tv",["08th ms team","the 08th ms team","08 ms team","08th team","gundam 08th ms team"]],["igloo","Mobile Suit Gundam MS IGLOO",2004,"tv",["igloo"]],["unicorn","Mobile Suit Gundam Unicorn",2010,"tv",["gundam uc","gundam unicorn re 0096","mobile suit gundam unicorn re 0096","unicorn re 0096"]],["origin","Mobile Suit Gundam: The Origin",2015,"tv",["origin","the origin","gundam origin"]],["thunderbolt","Mobile Suit Gundam Thunderbolt",2015,"tv",[]],["twilight","Mobile Suit Gundam: Twilight AXIS",2017,"movie",[]],["narrative","Mobile Suit Gundam Narrative",2018,"movie",["gundam nt","mobile suit gundam nt"]],["hathaway","Mobile Suit Gundam Hathaway",2021,"movie",["hathaways flash","gundam hathaways flash","mobile suit gundam hathaways flash"]],["doan","Mobile Suit Gundam: Cucuruz Doan's Island",2022,"movie",["doans island"]],["requiem","Gundam: Requiem for Vengeance",2024,"tv",["requiem for vengeance"]],["msv","Mobile Suit Variation",1983,"-",["msv"]],["sentinel","Gundam Sentinel",1987,"-",[]],["crossbone","Mobile Suit Crossbone Gundam",1994,"-",["crossbone"]],["blue","Gundam Side Story: The Blue Destiny",1996,"-",["blue destiny"]],["aoz","Advance of Zeta: The Flag of Titans",2002,"-",["aoz","advance of zeta"]],["g","Mobile Fighter G Gundam",1994,"tv",["g gundam"]],["wing","Mobile Suit Gundam Wing",1995,"tv",["new mobile report gundam wing"]],["ew","Mobile Suit Gundam Wing: Endless Waltz",1998,"movie",["endless waltz","gundam wing the endless waltz","gundam wing ew","wing endless waltz"]],["x","After War Gundam X",1996,"tv",["gundam x","gundamx","mobile suit gundam x"]],["turna","Turn A Gundam",1999,"tv",["turn a","∀ gundam","∀"]],["seed","Mobile Suit Gundam SEED",2002,"tv",[]],["destiny","Mobile Suit Gundam SEED Destiny",2004,"tv",["destiny"]],["astray","Mobile Suit Gundam SEED Astray",2002,"-",["astray","gundam astray"]],["stargazer","Mobile Suit Gundam SEED C.E. 73: Stargazer",2006,"tv",["stargazer","seed stargazer","gundam seed stargazer"]],["freedom","Mobile Suit Gundam SEED Freedom",2024,"movie",[]],["00","Mobile Suit Gundam 00",2007,"tv",["00","double o","gundam double o"]],["trailblazer","Mobile Suit Gundam 00: A Wakening of the Trailblazer",2010,"movie",["awakening of the trailblazer","a wakening of the trailblazer","gundam 00 awakening of the trailblazer"]],["age","Mobile Suit Gundam AGE",2011,"tv",[]],["greco","Gundam Reconguista in G",2014,"tv",["g reco","reconguista in g","gundam g no reconguista"]],["ibo","Mobile Suit Gundam: Iron-Blooded Orphans",2015,"tv",["ibo","tekketsu"]],["urdr","Mobile Suit Gundam: Iron-Blooded Orphans - Urdr-Hunt",2025,"movie",["urdr hunt","ibo urdr hunt","Mobile Suit Gundam: Iron-Blooded Orphans - Urdr-Hunt: Path of the Little Challenger"]],["witch","Mobile Suit Gundam: The Witch from Mercury",2022,"tv",["g witch","witch from mercury","twfm","gwitch","the witch from mercury","gundam witch from mercury","gundam the witch from mercury"]],["gquuuuuux","Mobile Suit Gundam GQuuuuuuX",2025,"tv",["gquuuuuux","gquuux","gquuuux","gquuuuux","g quuuuuux"]],["beginning","Model Suit Gunpla Builders Beginning G",2010,"tv",["gunpla builders beginning g","gunpla builders","beginning g"]],["bf","Gundam Build Fighters",2013,"tv",["build fighters","gbf"]],["bft","Gundam Build Fighters Try",2014,"tv",["build fighters try","gbft"]],["bd","Gundam Build Divers",2018,"tv",["build divers","gbd"]],["rerise","Gundam Build Divers Re:RISE",2019,"tv",["build divers rerise","rerise","gbdr"]],["breaker","Gundam Breaker Battlogue",2021,"tv",["breaker battlogue"]],["metaverse","Gundam Build Metaverse",2023,"tv",["build metaverse"]],["sdforce","SD Gundam Force",2004,"tv",["superior defender gundam force"]],["sangoku","SD Gundam World Sangoku Soketsuden",2019,"tv",["sangoku soketsuden"]],["heroes","SD Gundam World Heroes",2021,"tv",[]]];
const sNorm=t=>String(t||'').toLowerCase().normalize('NFKD').replace(/[^a-z0-9∀]/g,''),sKeys=new Map();
for(const s of SERIES)for(const n of [s[1],...s[4]]){const f=sNorm(n);for(const v of [f,f.replace(/^mobilesuit(?=.{3})/,''),f.replace(/^(mobilesuit)?gundam(the)?(?=.{3})/,'')])if(v!=='gundam'&&(v.length>2||v===f)&&!sKeys.has(v))sKeys.set(v,s)}
const seriesOf=t=>sKeys.get(sNorm(t))||null;
/*END SERIES*/
// The TMDB_KEY secret stays here. Each logo is looked up once, then kept for 30 days (3 days if there is none).
const tmdb = async (env, path, q = {}) => {
  const u = new URL('https://api.themoviedb.org/3' + path), v3 = /^[a-f0-9]{32}$/i.test(env.TMDB_KEY); for (const k in q) u.searchParams.set(k, q[k]); if (v3) u.searchParams.set('api_key', env.TMDB_KEY);
  const r = await fetch(u, { headers: { accept: 'application/json', ...(v3 ? {} : { authorization: 'Bearer ' + env.TMDB_KEY }) } }); if (!r.ok) throw new Error('TMDB answered ' + r.status); return r.json();
};
// series that TMDB files under another title, or as a season (#2) of an earlier show
const REFS = { origin: ['tv/88865'], trailblazer: ['movie/37048'], sangoku: ['tv/91566'], sdforce: ['tv/9157'], breaker: ['tv/134821'], rerise: ['tv/76821#2'], bft: ['tv/60667#2'], destiny: ['tv/20111#2'] };
const lang = l => l.iso_639_1 === 'en' ? 0 : l.iso_639_1 ? 2 : 1, top = (list, ok) => (list || []).filter(l => ok.test(l.file_path)).sort((a, b) => lang(a) - lang(b) || b.vote_average - a.vote_average || b.width - a.width)[0];
// a title logo if there is one, otherwise a poster
async function findLogo(env, s) {
  let poster = null; const want = { include_image_language: 'en,null,ja' };
  const look = async ref => {
    const [show, season] = ref.split('#'), d = await tmdb(env, `/${show}${season ? '/season/' + season : ''}/images`, want), l = !season && top(d.logos, /^\/[\w-]+\.png$/); if (l) return { path: l.file_path, from: ref, lang: l.iso_639_1 || '' };
    const p = top(d.posters, /^\/[\w-]+\.(jpg|png)$/); if (p && !poster) poster = { path: p.file_path, from: ref, lang: p.iso_639_1 || '', poster: true }; return null;
  };
  if (REFS[s[0]]) { for (const ref of REFS[s[0]]) { const f = await look(ref); if (f) return f; } return poster; }

  const names = new Set([s[1], ...s[4]].map(sNorm)), first = s[3], year = r => +String(r.first_air_date || r.release_date || '').slice(0, 4);
  for (const type of [first, first === 'tv' ? 'movie' : 'tv']) {
    const { results = [] } = await tmdb(env, '/search/' + type, { query: s[1], include_adult: 'false' });
    // only a title that matches in full counts, closest year first: a wrong logo is worse than none
    const hits = results.filter(r => [r.name, r.title, r.original_name, r.original_title].some(n => n && names.has(sNorm(n))) && Math.abs(year(r) - s[2]) <= 3).sort((a, b) => Math.abs(year(a) - s[2]) - Math.abs(year(b) - s[2]));
    for (const h of hits.slice(0, 2)) {
      const f = await look(`${type}/${h.id}`); if (f) return f;
    }
  }
  return poster;
}
async function logo(env, id) {
  const s = SERIES.find(x => x[0] === id), none = secs => new Response(null, { status: 404, headers: { 'cache-control': 'public, max-age=' + secs, ...guard, 'access-control-allow-origin': '*' } }); if (!s || s[3] === '-') return none(86400);
  const give = data => new Response(data, { headers: { 'content-type': kind(new Uint8Array(data)) || 'image/png', 'cache-control': 'public, max-age=604800', ...guard, 'access-control-allow-origin': '*', 'cross-origin-resource-policy': 'cross-origin', 'content-security-policy': "default-src 'none'" } });
  const { value, metadata } = await env.CARDS.getWithMetadata('l:' + id, 'arrayBuffer'); if (metadata) return metadata.none ? none(86400) : give(value); if (!env.TMDB_KEY) return none(60);
  let f, data; try { f = await findLogo(env, s); if (f) { const r = await fetch('https://image.tmdb.org/t/p/' + (f.poster ? 'w185' : 'w300') + f.path); data = r.ok ? await r.arrayBuffer() : null; if (!data || data.byteLength > MB || !kind(new Uint8Array(data))) throw new Error('logo picture ' + r.status); } }
  catch (e) { console.error(JSON.stringify({ message: 'logo lookup failed', series: id, error: String(e.message) })); return none(60); } // nothing is kept, so it is tried again
  try { await env.CARDS.put('l:' + id, f ? data : '', { expirationTtl: f ? 30 * 86400 : 3 * 86400, metadata: f || { none: true } }); } catch { /* out of saves for today: still show it */ }
  return f ? give(data) : none(86400);
}

// the same poster, larger, for its own box and the full screen view. Only for series shown with a poster
async function bigPoster(env, id) {
  const first = await logo(env, id); if (!first.ok) return first; const { metadata: m } = await env.CARDS.getWithMetadata('l:' + id, 'arrayBuffer'); if (!m?.poster) return new Response(null, { status: 404, headers: { 'cache-control': 'public, max-age=3600', ...guard, 'access-control-allow-origin': '*' } });
  const h = new Headers(first.headers), give = data => { h.set('content-type', kind(new Uint8Array(data)) || 'image/jpeg'); return new Response(data, { headers: h }); }, had = await env.CARDS.getWithMetadata('lp:' + id, 'arrayBuffer'); if (had.value && had.metadata?.path === m.path) return give(had.value);
  let data = null; try { const r = await fetch('https://image.tmdb.org/t/p/w780' + m.path); data = r.ok ? await r.arrayBuffer() : null; if (!data || data.byteLength > MB || !kind(new Uint8Array(data))) throw new Error('poster ' + r.status); }
  catch (e) { console.error(JSON.stringify({ message: 'large poster failed', series: id, error: String(e.message) })); h.set('cache-control', 'public, max-age=60'); return new Response(first.body, { headers: h }); } // the small one will do for now
  try { await env.CARDS.put('lp:' + id, data, { expirationTtl: 30 * 86400, metadata: { path: m.path } }); } catch { /* out of saves for today */ }
  return give(data);
}

async function admin(request, env) {
  if (!env.ADMIN_PASSWORD || env.ADMIN_PASSWORD.length < 10) throw new Refuse(403, 'Set an ADMIN_PASSWORD of at least 10 characters in Cloudflare first.');
  if (env.BURST && !(await env.BURST.limit({ key: 'admin' + request.headers.get('cf-connecting-ip') })).success) throw new Refuse(429, 'Too many tries. Wait a minute.');
  if (!same(await hash(bearer(request)), await hash(env.ADMIN_PASSWORD))) throw new Refuse(401, 'Wrong password.');
}
const drop = (env, id) => Promise.all([env.CARDS.delete('m:' + id), env.CARDS.delete('f:' + id)]);
const guard = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex' };
const json = (v, status = 200, more = {}) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...guard, ...more } });

// links offer the moving picture to every app: those that cannot play it show its first frame, which is the still picture. These two leave out large pictures, so they get the small one
const small = request => /whatsapp|mastodon/i.test(request.headers.get('user-agent') || '');
function page(env, url, id, m, move) {
  const app = env.APP_URL, t = esc(m.name), here = `${url.origin}/c/${id}/`, d = esc([[m.meta, m.series].filter(Boolean).join(', '), m.done && 'Finished ' + m.done].filter(Boolean).join('. ')), from = new URL(app).origin;
  return new Response(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>${t}</title><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="description" content="${d}"><meta name="theme-color" content="#d9302a">
<meta property="og:type" content="website"><meta property="og:site_name" content="${esc(m.binder || 'Box card binder')}"><meta property="og:title" content="${t}"><meta property="og:description" content="${d}"><meta property="og:url" content="${here}">
<meta property="og:image" content="${here}${move ? 'motion.webp' : 'preview'}?v=${m.n}"><meta property="og:image:type" content="${(move ? m.files.motion : m.files.preview).type}"><meta property="og:image:width" content="${move ? 1200 : 1600}"><meta property="og:image:height" content="${move ? 675 : 900}"><meta property="og:image:alt" content="${t}"><meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="${app}icons/icon-192.png"><link rel="stylesheet" href="${app}vendor/fonts.css"><link rel="stylesheet" href="${app}card.css"></head>
<body><noscript><img src="preview" alt="${t}" style="width:100%"></noscript><script src="${app}card.js"></script></body></html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', ...guard, 'content-security-policy': `default-src 'none'; script-src ${from}; style-src ${from} 'unsafe-inline'; font-src ${from}; img-src 'self' ${from}; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` } });
}
const ADMIN = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Shared cards</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0 auto;max-width:900px;padding:24px 16px;background:#202226;color:#fff;font:17px/1.5 system-ui,sans-serif}h1{font-size:28px}input,button{font:inherit;min-height:44px;border-radius:8px;border:1px solid #ffffff3b;background:#121316;color:#fff;padding:0 14px}button{background:#d9302a;border:0;font-weight:600;cursor:pointer}button.q{background:#ffffff24}form,.r{display:flex;gap:10px;flex-wrap:wrap;align-items:center}ul{list-style:none;padding:0;display:grid;gap:10px}li{display:flex;gap:14px;align-items:center;background:#17181c;border-radius:10px;padding:10px}#g li{background:#6b717b}#g{grid-template-columns:repeat(auto-fill,minmax(230px,1fr))}#g li{display:grid;gap:6px;align-content:start}#g img{width:100%;height:60px;object-fit:contain;aspect-ratio:auto}li img{width:128px;aspect-ratio:16/9;object-fit:cover;border-radius:6px}li div{flex:1;min-width:0;overflow-wrap:anywhere}a{color:#fff}small{color:#c9ced6}@media(max-width:560px){li{flex-wrap:wrap}}</style></head><body><h1>Shared cards</h1><form id="f"><input id="p" type="password" autocomplete="current-password" aria-label="Admin password" placeholder="Admin password"><button>Show what is shared</button></form><p id="s" role="status"></p><ul id="l"></ul><button id="m" class="q" hidden>Show more</button><h2 id="bh" hidden>Shared binders</h2><ul id="b"></ul><h2 id="gh" hidden>Series logos</h2><ul id="g"></ul><script src="/admin.js"></script></body></html>`;
const ADMINJS = `const $=i=>document.getElementById(i);let key='',next='';
async function call(p,method){const r=await fetch(p,{method,headers:{authorization:'Bearer '+key}});const j=await r.json();if(!r.ok)throw new Error(j.error);return j}
async function load(){try{const j=await call('/api/admin/cards?cursor='+encodeURIComponent(next));next=j.cursor||'';$('m').hidden=!next;for(const c of j.cards){const li=document.createElement('li'),im=new Image(),d=document.createElement('div'),a=document.createElement('a'),s=document.createElement('small'),b=document.createElement('button');im.src='/c/'+c.id+'/preview';im.alt='';im.loading='lazy';a.href='/c/'+c.id+'/';a.target='_blank';a.textContent=c.name;s.textContent=new Date(c.at).toLocaleString()+', '+(c.size/1048576).toFixed(1)+' MB';d.append(a,document.createElement('br'),s);b.textContent='Remove';b.className='q';let sure=false;b.onclick=async()=>{if(!sure){sure=true;b.textContent='Remove for good?';b.className='';setTimeout(()=>{sure=false;b.textContent='Remove';b.className='q'},4000);return}try{await call('/api/admin/cards/'+c.id,'DELETE');li.remove()}catch(e){$('s').textContent=e.message}};li.append(im,d,b);$('l').append(li)}$('s').textContent=$('l').children.length?'':'Nothing is shared right now.'}catch(e){$('s').textContent=e.message}}
async function loadB(){try{const j=await call('/api/admin/binders');$('bh').hidden=false;$('bh').textContent='Shared and synced binders ('+(j.total/1048576).toFixed(0)+' MB of 4400 MB)';$('b').replaceChildren(...j.binders.map(c=>{const li=document.createElement('li'),d=document.createElement('div'),a=document.createElement('a'),s=document.createElement('small'),b=document.createElement('button');const priv=c.id.startsWith('s:');if(!priv){a.href='/b/'+c.id;a.target='_blank'}a.textContent=priv?'Private synced binder':(c.title||'Not finished yet')+(c.name?' ('+c.name+')':'');s.textContent=c.cards+' cards, '+(c.size/1048576).toFixed(1)+' MB, '+new Date(c.at).toLocaleString();d.append(a,document.createElement('br'),s);b.textContent='Remove';b.className='q';let sure=false;b.onclick=async()=>{if(!sure){sure=true;b.textContent='Remove for good?';b.className='';setTimeout(()=>{sure=false;b.textContent='Remove';b.className='q'},4000);return}try{await call('/api/admin/binders/'+c.id,'DELETE');li.remove()}catch(e){$('s').textContent=e.message}};li.append(d,b);return li}))}catch(e){$('s').textContent=e.message}}
const SERIES=${JSON.stringify(SERIES.map(s => [s[0], s[1], s[3]]))};
function loadG(){if(!$('b').children.length&&!$('l').children.length&&$('bh').hidden)return;$('gh').hidden=false;let ok=0,no=0;const say=()=>$('gh').textContent='Series logos ('+ok+' found, '+no+' shown as text)';$('g').replaceChildren(...SERIES.map(s=>{const li=document.createElement('li'),t=document.createElement('small');t.textContent=s[1];li.append(t);const miss=()=>{no++;say();t.textContent=s[1]+': no logo'};if(s[2]==='-'){miss();return li}const i=new Image();i.alt='';i.onload=()=>{ok++;say()};i.onerror=()=>{i.remove();miss()};i.src='/logo/'+s[0]+'?v=2';li.prepend(i);return li}));say()}
$('f').onsubmit=e=>{e.preventDefault();key=$('p').value;next='';$('l').replaceChildren();load().then(loadB).then(loadG)};$('m').onclick=load;`;

async function route(request, env) {
  const url = new URL(request.url), p = url.pathname, get = request.method === 'GET' || request.method === 'HEAD'; let m;
  if (get && p === '/') return Response.redirect(env.APP_URL, 302);
  if (get && p === '/admin') return new Response(ADMIN, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...guard, 'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" } });
  if (get && (m = /^\/logo\/([a-z0-9]{1,20})$/.exec(p))) return logo(env, m[1]);
  if (get && (m = /^\/logo\/([a-z0-9]{1,20})\/poster$/.exec(p))) return bigPoster(env, m[1]);
  if (get && p === '/reviews.json') { const list = await env.REGISTRY.getByName('all').kits(); return new Response(list || '{"wait":true}', { headers: { 'content-type': 'application/json', 'cache-control': list ? 'public, max-age=43200' : 'no-store', ...guard, 'access-control-allow-origin': '*' } }); }
  if (get && p === '/admin.js') return new Response(ADMINJS, { headers: { 'content-type': 'text/javascript', 'cache-control': 'no-store', ...guard } });
  if (get && p === '/api/admin/cards') { await admin(request, env); const l = await env.CARDS.list({ prefix: 'm:', limit: 100, cursor: url.searchParams.get('cursor') || undefined }); return json({ cards: l.keys.map(k => ({ id: k.name.slice(2), ...k.metadata })), cursor: l.list_complete ? '' : l.cursor }); }
  if (request.method === 'DELETE' && (m = /^\/api\/admin\/cards\/([a-z0-9]+)$/.exec(p)) && ID.test(m[1])) { await admin(request, env); await drop(env, m[1]); return json({ ok: true }); }
  if (get && p === '/api/admin/binders') { await admin(request, env); return json(await env.REGISTRY.getByName('all').all()); }
  if (request.method === 'DELETE' && (m = /^\/api\/admin\/binders\/((?:s:)?[a-z0-9]{10})$/.exec(decodeURIComponent(p)))) { await admin(request, env); await env.BINDERS.getByName(m[1]).wipe(); await env.REGISTRY.getByName('all').forget(m[1]); return json({ ok: true }); }
  if (p === '/api/sync' || p.startsWith('/api/sync/')) return sync(request, env, url, p, get);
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
    if (m[2] === '') return page(env, url, m[1], c, !small(request) && !!c.files.motion);
    if (m[2] === 'card.json') { const { files, key, at, n, ...d } = c, v = k => files[k] ? `${k}?v=${n}` : null; const sr = seriesOf(d.series); return json({ ...d, ...(sr && sr[3] !== '-' ? { logo: '/logo/' + sr[0] + '?v=2' } : {}), home: env.APP_URL, front: v('front'), back: v('back'), photos: Object.keys(files).filter(k => k.startsWith('build-')).map(v) }); }
    const f = m[2] === 'motion.webp' ? c.files.motion || c.files.preview : c.files[m[2]]; if (!f) throw new Refuse(404, 'gone');
    const all = await env.CARDS.get('f:' + m[1], 'arrayBuffer'); if (!all) throw new Refuse(404, 'gone');
    return new Response(new Uint8Array(all, f.off, f.size), { headers: { 'content-type': f.type, 'cache-control': url.searchParams.get('v') === String(c.n) ? 'public, max-age=86400' : 'public, max-age=60', ...guard, 'content-security-policy': "default-src 'none'" } });
  }
  throw new Refuse(404, 'gone');
}
export default {
  // a timer, four times a day: starts reading the review list again once it is a week old
  async scheduled(event, env) { await env.REGISTRY.getByName('all').kits(); },
  async fetch(request, env) {
    const url = new URL(request.url), api = /^\/api\/(cards|binders|sync)/.test(url.pathname), from = new URL(env.APP_URL).origin, cors = api && request.headers.get('origin') === from ? { 'access-control-allow-origin': from, vary: 'origin' } : {};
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
