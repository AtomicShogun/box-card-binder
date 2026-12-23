/* Keeps the binder on this device, in the browser's own database (IndexedDB).
   It gives the app the few calls it needs: db (cards and settings), assets (photos and PDFs) and downloads. */
{
const open = new Promise((ok, no) => {
  const r = indexedDB.open('box-card-binder', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('docs'); r.result.createObjectStore('files'); };
  r.onsuccess = () => { r.result.onversionchange = () => r.result.close(); ok(r.result); };
  r.onerror = () => no(r.error);
});
const full = e => e?.name === 'QuotaExceededError'
  ? new Error('This device is out of space for the binder. Save a backup, then remove some photos.')
  : new Error('This browser could not save. Private windows often block it.');
async function run(store, mode, fn) {
  const d = await open;
  return new Promise((ok, no) => {
    const t = d.transaction(store, mode), r = fn(t.objectStore(store));
    t.oncomplete = () => ok(r?.result);
    t.onerror = t.onabort = () => no(full(t.error));
  });
}

/* photos: held as files, handed to the page as local links */
const links = new Map();
window.localUrl = id => links.get(id) || '';
const link = (id, blob) => { if (!links.has(id)) links.set(id, URL.createObjectURL(blob)); };
let ready;
const loadFiles = () => ready ||= (async () => {
  const d = await open;
  await new Promise((ok, no) => {
    const r = d.transaction('files').objectStore('files').openCursor();
    r.onsuccess = () => { const c = r.result; if (!c) return ok(); link(c.key, new Blob([c.value.data], { type: c.value.type })); c.continue(); };
    r.onerror = () => no(r.error);
  });
})();

/* cards and settings; other open tabs are told about changes */
const watchers = new Set();
const channel = 'BroadcastChannel' in window ? new BroadcastChannel('box-card-binder') : null;
const tell = () => { for (const w of watchers) w(); };
if (channel) channel.onmessage = async () => { ready = null; await loadFiles(); tell(); };
const changed = () => { tell(); channel?.postMessage(1); };
let asked = false;
const keep = () => { if (!asked) { asked = true; navigator.storage?.persist?.().catch(() => {}); } };
const snap = (path, v) => ({ id: path.split('/').pop(), exists: v !== undefined, metadata: { fromCache: false }, data: () => v });

const own = p => p !== 'sync/main'; // the sync notes are kept apart: changing them is not a change to the binder
const db = {
  // for syncing: everything at once, and several changes in one go. A change is left out if the item is no longer what the caller last saw.
  all: async () => { const d = await open, s = d.transaction('docs').objectStore('docs'), [k, v] = await Promise.all([s.getAllKeys(), s.getAll()].map(r => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); }))); return new Map(k.map((x, i) => [x, v[i]]).filter(([x]) => own(x))); },
  many: async list => { const done = []; keep(); await run('docs', 'readwrite', s => { for (const { path, to, was } of list) { const r = s.get(path); r.onsuccess = () => { if ((r.result === undefined ? '' : JSON.stringify(r.result)) !== was) return; if (to === undefined) s.delete(path); else s.put(to, path); done.push(path); }; } }); if (done.length) changed(); return new Set(done); },
  notes: async v => v === undefined ? run('docs', 'readonly', s => s.get('sync/main')) : run('docs', 'readwrite', s => v ? s.put(v, 'sync/main') : s.delete('sync/main')),
  watch: w => { watchers.add(w); return () => watchers.delete(w); },
  doc: path => ({
    set: async v => { keep(); await run('docs', 'readwrite', s => s.put(v, path)); changed(); },
    update: async v => { const old = await run('docs', 'readonly', s => s.get(path)); if (!old) return; await run('docs', 'readwrite', s => s.put({ ...old, ...v }, path)); changed(); },
    delete: async () => { await run('docs', 'readwrite', s => s.delete(path)); changed(); },
    onSnapshot: (cb, bad = () => {}) => {
      const w = () => run('docs', 'readonly', s => s.get(path)).then(v => cb(snap(path, v)), bad);
      watchers.add(w); w(); return () => watchers.delete(w);
    },
  }),
  collection: name => ({
    onSnapshot: (cb, bad = () => {}) => {
      const range = IDBKeyRange.bound(name + '/', name + '/\uffff');
      const w = async () => {
        try {
          const d = await open, s = d.transaction('docs').objectStore('docs');
          const [keys, vals] = await Promise.all([s.getAllKeys(range), s.getAll(range)].map(r => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); })));
          cb({ metadata: { fromCache: false }, docs: keys.map((k, i) => snap(k, vals[i])) });
        } catch (e) { bad(e); }
      };
      watchers.add(w); w(); return () => watchers.delete(w);
    },
  }),
};
const assets = {
  upload: async blob => {
    keep();
    const id = 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
    // kept as raw bytes, which every browser stores reliably
    const data = await blob.arrayBuffer();
    await run('files', 'readwrite', s => s.put({ type: blob.type, data }, id));
    link(id, blob); return { id };
  },
  // a photo from another device keeps its name
  put: async (id, blob) => { keep(); const data = await blob.arrayBuffer(); await run('files', 'readwrite', s => s.put({ type: blob.type, data }, id)); link(id, blob); },
  has: id => links.has(id),
  delete: async id => { await run('files', 'readwrite', s => s.delete(id)); const u = links.get(id); links.delete(id); if (u) setTimeout(() => URL.revokeObjectURL(u), 5000); },
};
const downloads = {
  save: async ({ filename, data }) => {
    const file = new File([data], filename, { type: data.type || 'application/octet-stream' });
    // phones and tablets get the share sheet, which lists Discord, Photos, Files and so on
    if (matchMedia('(pointer:coarse)').matches && navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file] }); return; }
      catch (e) { if (e.name === 'AbortError') throw Object.assign(new Error('Cancelled'), { code: 'declined' }); }
    }
    const a = document.createElement('a'), u = URL.createObjectURL(file);
    a.href = u; a.download = filename; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 60000);
  },
};
window.binderStore = async name => {
  if (name === 'downloads') return downloads;
  try { await loadFiles(); } catch { return null; }
  return { db, assets }[name] || null;
};
}
