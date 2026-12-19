// Service worker: keeps the app shell (the pages and their modules) so the page opens with no
// signal, next to the frame. It handles only this site's own files: GitHub (api.github.com,
// which carries the token), MediaPipe's CDN and everything else cross-origin go straight to the
// network and are never stored here (gh.js keeps its own copies in IndexedDB).
//
// Network first, cache as the fallback: the modules must match each other and the frame's
// firmware (ble.js), so a fresh copy wins whenever the network answers; the cache only stands in
// when it does not, or answers too slowly: next to the frame the phone may have a signal that is
// up but crawling, and waiting for TCP to give up would keep the app closed for tens of seconds.
// After NET_WAIT the cached copy is served and the network's answer still refreshes the cache.
// Bump VERSION to drop the old cache when the file list changes.
const VERSION = "frame-app-v2";
const NET_WAIT = 3000;
const SHELL = [
  "./",
  "index.html",
  "draw.html",
  "epd.js",
  "freehand.js",
  "ble.js",
  "transport.js",
  "idb.js",
  "gh.js",
  "sync.js",
  "manifest.webmanifest",
  "icon-192.png",
  "icon-512.png",
  "icon-maskable-512.png",
];

self.addEventListener("install", (e) => {
  // one by one, not cache.addAll: a single missing file must not keep the rest out of the cache
  e.waitUntil((async () => {
    const c = await caches.open(VERSION);
    await Promise.all(SHELL.map((u) => c.add(new Request(u, { cache: "reload" })).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== VERSION) await caches.delete(k);
    await self.clients.claim();
  })());
});

const scope = new URL(self.registration.scope);
const shellPaths = new Set(SHELL.map((u) => new URL(u, scope).pathname));

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  // only our own shell files; anything else (GitHub, the CDN, blob: thumbnails) is left alone
  if (url.origin !== scope.origin || !shellPaths.has(url.pathname)) return;
  e.respondWith((async () => {
    const c = await caches.open(VERSION);
    const cached = async () => await c.match(url.pathname) || (req.mode === "navigate" && await c.match(new URL("index.html", scope).pathname)) || null;
    // "no-cache": revalidate with the server (a cheap 304 when nothing changed) rather than
    // trust the browser's HTTP cache, which GitHub Pages fills for 10 minutes
    const net = fetch(req, { cache: "no-cache" }).then(async (r) => {
      if (r.ok && r.type === "basic") await c.put(url.pathname, r.clone());
      return r;
    });
    e.waitUntil(net.catch(() => {}));  // a late answer still lands in the cache
    let timer;
    const slow = new Promise((res) => { timer = setTimeout(res, NET_WAIT, "slow"); });
    try {
      const r = await Promise.race([net, slow]);
      if (r !== "slow") return r;
      const hit = await cached();
      return hit || await net;  // nothing cached yet: the network is all there is
    } catch (err) {
      const hit = await cached();
      if (hit) return hit;
      throw err;
    } finally { clearTimeout(timer); }
  })());
});
