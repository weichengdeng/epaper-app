// What the page used to get from the gateway over HTTP, now from the frame over Bluetooth LE.
// index.html and draw.html keep their old "/api/..." URL strings: api() answers each one with a
// Response-like object, so their call sites stay as they were. Most URLs go to the frame
// verbatim as an RPC; uploads, downloads and the GitHub side (regen, paper, wake) are done here.
import * as ble from "./ble.js";
import { idbGet, idbPut } from "./idb.js";
import * as gh from "./gh.js";
import * as sync from "./sync.js";

export { onLink, linkState, disconnect } from "./ble.js";

const FRAME = ble.FRAME_BYTES;
const LAND_TEXT = "横向きでは画報と名画は表示できません";
const enc = new TextEncoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const disconnected = () => new TypeError("disconnected");
const aborted = () => new DOMException("中止しました", "AbortError");

// ------------------------------------------------------------------ events
const eventCbs = new Set();
let stSeq = 0; // bumped by every "st" event: a cached status older than that is stale
function emit(ev) {
  for (const cb of [...eventCbs]) { try { cb(ev); } catch (e) { console.error(e); } }
}
export function onEvent(cb) {
  wire();
  eventCbs.add(cb);
  return () => eventCbs.delete(cb);
}
// For gh.js and sync.js: their state is part of the merged status, so a change is an "st"
export function notify() { emit({ ev: "st" }); }

// Installed on first use, not at module load: the modules import each other in a cycle
let wired = false;
function wire() {
  if (wired) return;
  wired = true;
  ble.onEvent((ev) => {
    if (ev && ev.ev === "st") stSeq++;
    emit(ev);
  });
  ble.onLink((st) => {
    stSeq++;
    if (st === "open") {
      // prev/grev restart at 1 when the frame reboots, and another phone may have changed things
      // meanwhile: a matching counter proves nothing across connections, so refetch the lists
      listsStale = true;
      retryThumbs();
      sync.daily({ connect: true }).catch(() => {});
    }
    emit({ ev: "st" });
  });
  // the daily update only happens while the page is open: look every 10 minutes
  setInterval(() => {
    if (ble.linkState() === "open" && (typeof document === "undefined" || document.visibilityState === "visible")) {
      sync.daily().catch(() => {});
    }
  }, 10 * 60 * 1000);
}

// Same as ble.connect (a user gesture is needed), plus the wiring above
export async function connect() {
  wire();
  return ble.connect();
}

// ------------------------------------------------------------------ helpers
export async function sha256hex(u8) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", u8));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}
async function pipe(u8, stream) {
  return new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(stream)).arrayBuffer());
}
export async function deflateRaw(u8) { return pipe(u8, new CompressionStream("deflate-raw")); }
export async function inflateRaw(u8) {
  try { return await pipe(u8, new DecompressionStream("deflate-raw")); }
  catch { throw new Error("データが壊れています"); }
}

function httpError(status, body) {
  const e = new Error(body || String(status));
  e.status = status;
  return e;
}
// An RPC whose answer must be 200: -> parsed JSON (type j) or text
export async function call(text, timeoutMs) {
  const r = await ble.rpc(text, timeoutMs);
  if (r.status !== 200) throw httpError(r.status, r.body);
  return r.type === "j" ? JSON.parse(r.body || "null") : r.body;
}
const qs = (o) => Object.entries(o)
  .filter(([, v]) => v !== undefined && v !== null && v !== "")
  .map(([k, v]) => `${k}=${encodeURIComponent(typeof v === "boolean" ? (v ? 1 : 0) : v)}`)
  .join("&");
const isLinkErr = (e) => e instanceof TypeError && e.message === "disconnected";

// Response-like, enough for index.html's api() and draw.html
function reply(status, body = "", type = "j") {
  const ct = type === "j" ? "application/json" : type === "b" ? "application/octet-stream" : "text/plain; charset=utf-8";
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (n) => (String(n).toLowerCase() === "content-type" ? ct : null) },
    text: async () => (typeof body === "string" ? body : ""),
    json: async () => JSON.parse(typeof body === "string" ? body : "null"),
    arrayBuffer: async () => (body instanceof Uint8Array ? body.slice().buffer : enc.encode(body).buffer),
  };
}
const okJson = (o = { ok: true }) => reply(200, JSON.stringify(o), "j");
const errText = (status, t) => reply(status, t, "t");

// Keep the phone's screen on while bytes move: Android freezes a page whose screen went off
let lockCount = 0, lock = null;
async function holdScreen(on) {
  try {
    if (on && lockCount++ === 0) lock = await navigator.wakeLock?.request?.("screen");
    if (!on && --lockCount === 0) { const l = lock; lock = null; await l?.release?.(); }
  } catch {}
}

// One upload at a time (the frame keeps one; a new put would cancel the old), one download at a time
function mutex() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn);
    tail = run.catch(() => {});
    return run;
  };
}
const upLock = mutex(), downLock = mutex();

// ------------------------------------------------------------------ status
let raw = null, photosC = null, pagesC = null;
let listsStale = true, pagesDay = "";
// The phone's local date: a page's "stale" flag (ed < today) flips at midnight with no grev bump
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
let fetchedAt = 0, fetchedSeq = -1, statusRun = null;

function merged() {
  if (!raw) return null;
  const v = sync.view(), rg = gh.regenState();
  return {
    ...raw,
    photos: photosC?.photos || [],
    photosLand: photosC?.photosLand || [],
    pages: (pagesC?.pages || []).map((p) => ({ ...p })), // a copy: act()'s guesses edit it
    display: { online: true, rssi: raw.ble?.rssi ?? 0, seen: "", error: "" },
    progress: 0,
    fetch: !!v.fetch,
    paper: v.paper || "",
    canRegen: !!gh.token(),
    regen: rg.regen,
    regenStep: rg.regenStep,
    regenError: rg.regenError,
    regenFor: rg.regenFor,
    wake: sync.wake(),
    via: "ble",
  };
}
export function status() { return merged(); }
export const frameTag = () => raw?.tag || ble.version()?.tag || "";

async function fetchStatus() {
  if (raw && Date.now() - fetchedAt < 700 && fetchedSeq === stSeq) return merged();
  if (statusRun) return statusRun;
  statusRun = (async () => {
    const seq = stSeq;
    const r = await call("/api/status");
    const newTag = !raw || r.tag !== raw.tag;
    const fresh = listsStale, day = today();
    listsStale = false;
    // the lists are fetched apart, only when their revision moved: the status stays small
    if (fresh || newTag || !photosC || photosC.prev !== r.prev) photosC = await call("/api/c6/photos");
    if (fresh || newTag || !pagesC || pagesC.grev !== r.grev || pagesDay !== day) {
      pagesC = await call("/api/c6/pages");
      pagesDay = day;
    }
    raw = r;
    fetchedAt = Date.now();
    fetchedSeq = seq;
    return merged();
  })();
  try { return await statusRun; } finally { statusRun = null; }
}
const staleStatus = () => { stSeq++; };

// ------------------------------------------------------------------ upload (§1.2)
function waitOpen(ms, signal) {
  if (ble.linkState() === "open") return Promise.resolve();
  return new Promise((resolve, reject) => {
    let off = () => {};
    const done = (err) => { clearTimeout(t); off(); signal?.removeEventListener?.("abort", onAbort); err ? reject(err) : resolve(); };
    const onAbort = () => done(aborted());
    const t = setTimeout(() => done(disconnected()), ms);
    off = ble.onLink((s) => { if (s === "open") done(); else if (s === "idle") done(disconnected()); });
    signal?.addEventListener?.("abort", onAbort);
  });
}

// Sends z from where the frame says it has got to; -> the fin JSON (or {ok,same})
async function push(putUrl, z, onProgress, signal) {
  const check = () => { if (signal?.aborted) throw aborted(); };
  for (let resumes = 0; ; resumes++) {
    check();
    let finSent = false;
    try {
      const j = await call(putUrl, 15000); // the frame waits up to 5 s for its frame buffer
      if (j.same) { onProgress?.(1); return j; }
      await sendChunks(z, j.have | 0, Math.min(ble.UP_CHUNK, j.chunk || ble.UP_CHUNK), onProgress, check);
      finSent = true;
      const f = await call("/api/c6/fin", 30000);
      onProgress?.(1);
      return f;
    } catch (e) {
      // a link lost while the frame finishes is not resumed: it may have stored it already
      if (!isLinkErr(e) || finSent || resumes >= 5) throw e;
      await waitOpen(60000, signal); // the frame keeps a paused upload for 60 s
    }
  }
}

async function sendChunks(z, start, C, onProgress, check) {
  const total = z.length;
  let sent = start, lastHave = start, prevEv = start, epoch = 0, rewound = -1, rewoundAt = 0;
  let waker = null;
  const wake = () => { const w = waker; waker = null; w?.(); };
  const offEv = ble.onEvent((ev) => {
    if (!ev || ev.ev !== "have" || typeof ev.have !== "number") return;
    const h = ev.have;
    lastHave = h;
    // The frame already has everything up to h (e.g. after a rewind that turned out needless):
    // skip ahead instead of sending those bytes a second time.
    if (h > sent) { sent = h; epoch++; }
    // A "have" behind what was sent is normally just lag. Progress events carry the real count
    // just after it crossed a 16 KB mark, i.e. less than one chunk past the mark; a value
    // further past one can only be a drop report, so rewind at once. A drop report that happens
    // to sit within a chunk of a mark is caught when it repeats: a real hole leaves the frame
    // stuck at h (a report per 250 ms), while progress values never repeat.
    const drop = h < sent && (h % ble.UP_HAVE_EVERY >= C || h === prevEv);
    prevEv = h;
    if (drop && !(h === rewound && Date.now() - rewoundAt < 1000)) {
      sent = h;
      epoch++;
      rewound = h;
      rewoundAt = Date.now();
    }
    wake();
  });
  const offDisc = ble.onDisconnect(wake);
  const waitEv = (ms) => new Promise((r) => {
    const t = setTimeout(() => { waker = null; r(false); }, ms);
    waker = () => { clearTimeout(t); r(true); };
  });
  try {
    let stalls = 0, endTries = 0;
    for (;;) {
      while (sent < total) {
        check();
        if (ble.linkState() !== "open") throw disconnected();
        if (sent - lastHave > ble.UP_UNACKED_MAX) {
          const before = lastHave;
          if (!(await waitEv(3000)) && lastHave === before) {
            if (++stalls > 3) throw new Error("データを送れませんでした");
            sent = lastHave;
            epoch++;
          }
          continue;
        }
        const n = Math.min(C, total - sent);
        const chunk = new Uint8Array(ble.UP_HDR + n);
        new DataView(chunk.buffer).setUint32(0, sent, true);
        chunk.set(z.subarray(sent, sent + n), ble.UP_HDR);
        const e0 = epoch;
        await ble.writeUp(chunk);
        if (epoch === e0) sent += n; // a rewind while the write was queued wins
        onProgress?.(0.98 * Math.min(sent, total) / total);
      }
      // everything is out: the frame confirms the end with have == zsize
      const t0 = Date.now();
      while (lastHave < total && sent >= total) {
        const left = 3000 - (Date.now() - t0);
        if (left <= 0) break;
        await waitEv(left);
      }
      if (lastHave >= total) return;
      if (sent < total) continue; // a drop report rewound us
      if (++endTries > 3) throw new Error("データを送れませんでした");
      if (ble.linkState() !== "open") throw disconnected();
      sent = lastHave;
      epoch++;
    }
  } finally { offEv(); offDisc(); }
}

async function abortUpload() {
  if (ble.linkState() === "open") { try { await ble.rpc("/api/c6/abort"); } catch {} }
}

// {what:"photo"|"msg"|"page", bytes: Uint8Array(192000), args, key} -> the fin JSON
export async function uploadFrame({ what, bytes, args = {}, key }, onProgress, opts = {}) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== FRAME) throw new Error("データが壊れています");
  const z = await deflateRaw(bytes);
  if (z.length > FRAME) throw new Error("圧縮できませんでした");
  const sha = await sha256hex(bytes);
  // the same string on every resume: the frame matches what, sha, zsize (and key/id)
  const putUrl = "/api/c6/put?" + qs({ what, ...args, size: FRAME, zsize: z.length, sha });
  const signal = opts.signal;
  return upLock(async () => {
    if (signal?.aborted) throw aborted();
    await holdScreen(true);
    try {
      const f = await push(putUrl, z, onProgress, signal);
      staleStatus();
      const tag = frameTag();
      const k = key || (what === "photo" ? `photo:${f.id}` : what === "msg" ? `msg:${f.id}` : what === "page" ? `paper:${sha.slice(0, 16)}` : "");
      if (tag && k && !f.same) idbPut("frames", `${tag}:${k}`, bytes).catch(() => {});
      return f;
    } catch (e) {
      if (e.name === "AbortError") { await abortUpload(); throw aborted(); }
      throw e;
    } finally { await holdScreen(false); }
  });
}

// Re-encoded smaller until it fits the frame's 16 KB thumbnail limit
async function shrinkThumb(blob) {
  if (typeof createImageBitmap === "function" && typeof OffscreenCanvas === "function") {
    const bmp = await createImageBitmap(blob);
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    c.getContext("2d").drawImage(bmp, 0, 0);
    bmp.close?.();
    for (const quality of [0.8, 0.7, 0.6, 0.5, 0.4]) {
      const b = await c.convertToBlob({ type: "image/jpeg", quality });
      if (b.size <= ble.THUMB_MAX) return new Uint8Array(await b.arrayBuffer());
    }
    return null;
  }
  // no canvas here (tests): the JPEG as it came, if it fits
  return blob.size <= ble.THUMB_MAX ? new Uint8Array(await blob.arrayBuffer()) : null;
}

// Thumbnails whose upload was cut off after their photo was stored; kept in memory only
// (a lost one just stays a placeholder), per frame tag so another frame never gets them
const thumbQueue = new Map();
function queueThumb(id, blob) {
  const tag = frameTag();
  if (tag) thumbQueue.set(`${tag}:${id}`, { tag, id, blob });
}
let thumbRetrying = false;
async function retryThumbs() {
  if (thumbRetrying || !thumbQueue.size) return;
  thumbRetrying = true;
  try {
    for (const [k, t] of [...thumbQueue]) {
      if (ble.linkState() !== "open") break;
      // the connected frame's own tag (read before "open"); raw may still be the last frame's
      if (ble.version()?.tag !== t.tag) continue;
      try { await uploadThumb(t.id, t.blob); thumbQueue.delete(k); }
      catch (e) { if (isLinkErr(e)) break; thumbQueue.delete(k); console.warn("thumb retry", e); }
    }
  } finally { thumbRetrying = false; }
}

// -> true, or false when even quality 0.4 is too big (the album shows a placeholder)
export async function uploadThumb(id, blob, onProgress, opts = {}) {
  const jpg = await shrinkThumb(blob);
  if (!jpg) return false;
  const sha = await sha256hex(jpg);
  const putUrl = "/api/c6/put?" + qs({ what: "thumb", id, size: jpg.length, zsize: jpg.length, sha });
  await upLock(async () => {
    await holdScreen(true);
    try { await push(putUrl, jpg, onProgress, opts.signal); }
    catch (e) {
      if (e.name === "AbortError") { await abortUpload(); throw aborted(); }
      throw e;
    } finally { await holdScreen(false); }
  });
  const tag = frameTag();
  const b = new Blob([jpg], { type: "image/jpeg" });
  if (tag) {
    idbPut("thumbs", `${tag}:${id}`, b).catch(() => {});
    thumbUrls.set(`${tag}:${id}`, Promise.resolve(URL.createObjectURL(b)));
  }
  return true;
}

// ------------------------------------------------------------------ download (§1.3)
// -> {bytes, z}
export function download(k, onProgress) {
  return downLock(async () => {
    let size = -1, received = 0, did = -1, lastAck = 0, buf = null, tries = 0, moved = 0;
    let waker = null;
    const early = []; // notifies that beat the get's answer to the page
    const ack = () => {
      const a = new Uint8Array(ble.DOWN_ACK_LEN);
      a[0] = did;
      new DataView(a.buffer).setUint32(1, received, true);
      ble.ackDown(a).catch(() => {});
    };
    const take = (b) => {
      if (b.length < ble.DOWN_HDR || b[0] !== did) return;
      const off = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(1, true);
      if (off !== received) return;
      const n = Math.min(b.length - ble.DOWN_HDR, size - received);
      if (n <= 0) return;
      buf.set(b.subarray(ble.DOWN_HDR, ble.DOWN_HDR + n), received);
      received += n;
      moved = Date.now();
      if (received - lastAck >= ble.DOWN_ACK_EVERY || received === size) { lastAck = received; ack(); }
      onProgress?.(received / size);
      if (received === size) { const w = waker; waker = null; w?.(); }
    };
    const off = ble.onDown((b) => { if (did < 0) { if (early.length < 64) early.push(b); } else take(b); });
    const offDisc = ble.onDisconnect(() => { const w = waker; waker = null; w?.(); });
    await holdScreen(true);
    try {
      for (;;) {
        const r = await call(`/api/c6/get?k=${encodeURIComponent(k)}&from=${received}`);
        if (typeof r?.size !== "number" || r.size < 0 || r.size > FRAME + 8192) throw new Error("データが壊れています");
        if (r.size !== size) { // first time, or the file changed under us: from the start
          if (size >= 0 && received > 0) { size = -1; received = 0; did = -1; early.length = 0; continue; }
          size = r.size;
          buf = new Uint8Array(size);
        }
        did = r.did;
        lastAck = received;
        for (const b of early.splice(0)) take(b);
        moved = Date.now();
        while (received < size) {
          if (ble.linkState() !== "open") throw disconnected();
          const left = 3000 - (Date.now() - moved);
          if (left <= 0) break;
          await new Promise((res) => { const t = setTimeout(res, Math.min(left, 500)); waker = () => { clearTimeout(t); res(); }; });
        }
        if (received === size) return { bytes: buf, z: !!r.z };
        if (++tries > 3) throw new Error("フレームから応答がありません");
        did = -1; // a stalled stream: ask again from where it stopped
      }
    } finally { off(); offDisc(); await holdScreen(false); }
  });
}

// -> Uint8Array(192000), from this phone's cache when it has it
export async function getScreen(key, onProgress) {
  const tag = frameTag();
  if (tag) {
    try {
      const v = await idbGet("frames", `${tag}:${key}`);
      if (v && v.byteLength === FRAME) return new Uint8Array(v.buffer || v);
    } catch {}
  }
  const { bytes, z } = await download(key, onProgress);
  const frame = z ? await inflateRaw(bytes) : bytes;
  if (frame.length !== FRAME) throw new Error("データが壊れています");
  if (tag) idbPut("frames", `${tag}:${key}`, frame).catch(() => {});
  return frame;
}

// Photo ids start again on another frame, so the cache keys carry the frame's tag
const thumbUrls = new Map();
export function getThumbUrl(id) {
  const k = `${frameTag()}:${id}`;
  if (!thumbUrls.has(k)) {
    const p = (async () => {
      let b = null;
      try { b = await idbGet("thumbs", k); } catch {}
      if (!b) {
        const { bytes } = await download(`thumb:${id}`);
        b = new Blob([bytes], { type: "image/jpeg" });
        if (frameTag()) idbPut("thumbs", k, b).catch(() => {});
      }
      return URL.createObjectURL(b);
    })();
    thumbUrls.set(k, p);
    p.catch(() => thumbUrls.delete(k)); // try again next render
  }
  return thumbUrls.get(k);
}

// ------------------------------------------------------------------ api()
async function bodyBytes(body, name) {
  let v = body;
  if (body && typeof body.get === "function") v = body.get(name); // FormData
  if (!v) return null;
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  if (typeof v.arrayBuffer === "function") return new Uint8Array(await v.arrayBuffer());
  return null;
}
const hhmm = (v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(v || "");

export async function api(url, opts = {}) {
  wire();
  if (ble.linkState() !== "open") throw disconnected();
  const u = new URL(url, "http://frame");
  const path = u.pathname.replace(/^.*?(\/api\/)/, "/api/"), q = u.searchParams;
  const rel = path + u.search; // what the frame gets: the old URL string, verbatim
  const signal = opts.signal, onProgress = opts.onProgress;
  if (signal?.aborted) throw aborted();

  if (path === "/api/status") return okJson(await fetchStatus());
  if (path === "/api/time") return okJson(); // ble.js sent the time when it connected
  if (path.startsWith("/api/wifi")) return errText(410, "このフレームには Wi-Fi がありません");

  if (path === "/api/upload") {
    const frame = await bodyBytes(opts.body, "frame");
    if (!frame) return errText(400, "データが壊れています");
    const thumb = opts.body && typeof opts.body.get === "function" ? opts.body.get("thumb") : null;
    const f = await uploadFrame({ what: "photo", bytes: frame, args: { land: q.get("land") || "0" } },
      (x) => onProgress?.(0.92 * x), { signal }).catch(toReply);
    if (f.status) return f; // an error reply
    if (thumb) {
      // The photo is stored once its fin succeeded: reporting a failure now would make the user
      // send it again (a duplicate). A missing thumbnail only shows a placeholder; one lost to
      // the link (or a cancel) is retried on the next connection.
      try { await uploadThumb(f.id, thumb, (x) => onProgress?.(0.92 + 0.08 * x), { signal }); }
      catch (e) {
        if (e.name === "AbortError" || isLinkErr(e)) queueThumb(f.id, thumb);
        console.warn("thumb", e);
      }
    }
    onProgress?.(1);
    return okJson({ id: f.id });
  }

  if (path === "/api/message") {
    const frame = await bodyBytes(opts.body, "frame");
    if (!frame) return errText(400, "データが壊れています");
    const args = { min: q.get("min") || "0", kind: q.get("kind") || undefined, land: q.get("land") || "0" };
    const f = await uploadFrame({ what: "msg", bytes: frame, args }, onProgress, { signal }).catch(toReply);
    if (f.status) return f;
    return okJson({ id: f.id });
  }

  if (path === "/api/screen") {
    try { return reply(200, await getScreen(q.get("k") || "", onProgress), "b"); }
    catch (e) {
      if (isLinkErr(e)) throw e;
      return errText(404, e.message || "その画面はありません");
    }
  }

  if (path === "/api/regen") {
    if (!gh.token()) return errText(400, "GitHub トークンが設定されていません");
    if (["start", "running", "fetch"].includes(gh.regenState().regen)) return errText(409, "すでに生成中です");
    try { await gh.regen(); } catch (e) { return errText(400, e.message); }
    return okJson();
  }

  if (path === "/api/paper") {
    if (raw?.land) return errText(409, LAND_TEXT);
    if (!gh.token()) return errText(400, "GitHub トークンを設定してください");
    sync.run({ force: true }).catch(() => {});
    return okJson();
  }

  if (path === "/api/wake") {
    const at = q.get("at");
    if (!hhmm(at)) return errText(400, "時刻が正しくありません");
    sync.setWake(at);
    notify();
    return okJson();
  }

  let r = await rpcAbortable(rel, signal);
  if (path === "/api/page" && r.status === 424) {
    // a page in the list the frame has not got yet: fetch it from GitHub and push it, then again
    if (await sync.pushKeys([q.get("key") || ""])) r = await rpcAbortable(rel, signal);
  }
  if (r.status === 200) {
    staleStatus();
    if (path === "/api/mode" || path === "/api/pages" || path === "/api/news") sync.kick();
  }
  return reply(r.status, r.body, r.type);
}

function toReply(e) {
  if (e.name === "AbortError" || isLinkErr(e)) throw e;
  return errText(e.status || 400, e.message);
}
function rpcAbortable(text, signal) {
  const p = ble.rpc(text);
  if (!signal) return p;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(aborted());
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

// draw.html runs in an iframe and talks to the frame through its parent
if (typeof window !== "undefined") window.epaper = { api, status, onEvent, connect };
