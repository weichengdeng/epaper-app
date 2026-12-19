// The phone's own cache (IndexedDB "epaper" v1): frames it sent or fetched, photo thumbnails and
// GitHub data (pages.txt ETag, page pictures). Everything here can be lost at any time: the
// frame or GitHub has the original, so every caller treats a failure as a cache miss.
//
// Records are stored as {v, t}: `t` (last use) lets `frames` stay a small LRU, because 60
// frames are ~11 MB and Android may evict the whole origin when storage gets tight.
const DB = "epaper", VERSION = 1, STORES = ["frames", "thumbs", "gh"];
const LIMIT = { frames: 60 };

let dbP = null;
function db() {
  if (dbP) return dbP;
  dbP = new Promise((resolve, reject) => {
    const rq = indexedDB.open(DB, VERSION);
    rq.onupgradeneeded = () => {
      for (const s of STORES) if (!rq.result.objectStoreNames.contains(s)) rq.result.createObjectStore(s);
    };
    rq.onsuccess = () => {
      const d = rq.result;
      // another tab upgrading (a newer page version) must not be blocked by this one
      d.onversionchange = () => { d.close(); dbP = null; };
      resolve(d);
    };
    rq.onerror = () => reject(rq.error);
    rq.onblocked = () => reject(new Error("idb blocked"));
  });
  dbP.catch(() => { dbP = null; }); // try again on the next call (private mode, quota, ...)
  return dbP;
}

function tx(store, mode, fn) {
  return db().then((d) => new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const os = t.objectStore(store);
    let out;
    Promise.resolve(fn(os)).then((v) => { out = v; }, reject);
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error("idb aborted"));
  }));
}
const req = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });

export async function idbGet(store, key) {
  const rec = await tx(store, "readonly", (os) => req(os.get(key)));
  if (!rec || typeof rec !== "object" || !("v" in rec)) return undefined;
  // LRU touch, not awaited: a read should not wait for a write
  if (LIMIT[store]) tx(store, "readwrite", (os) => { os.put({ v: rec.v, t: Date.now() }, key); }).catch(() => {});
  return rec.v;
}

export async function idbPut(store, key, val) {
  await tx(store, "readwrite", (os) => { os.put({ v: val, t: Date.now() }, key); });
  if (LIMIT[store]) await trim(store, LIMIT[store]).catch(() => {});
}

export async function idbDel(store, key) {
  await tx(store, "readwrite", (os) => { os.delete(key); });
}

export async function idbKeys(store) {
  return tx(store, "readonly", (os) => req(os.getAllKeys()));
}

// Drops the least recently used records past `max`. Only runs when the store is over the limit
// (getAllKeys first), so the costly getAll of ~11 MB happens about once per new frame at most.
async function trim(store, max) {
  await tx(store, "readwrite", async (os) => {
    const keys = await req(os.getAllKeys());
    if (keys.length <= max) return;
    const recs = await req(os.getAll());
    const order = keys.map((k, i) => [k, recs[i]?.t || 0]).sort((a, b) => a[1] - b[1]);
    for (const [k] of order.slice(0, keys.length - max)) os.delete(k);
  });
}
