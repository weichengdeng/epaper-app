// The phone's side of the standalone frame's Bluetooth LE link (protocol v1).
// The numbers below are copied by hand from include/epd_frame_ble.h: change both or neither.
//
// Android has ONE GATT operation in flight per connection (not per characteristic), so every
// read, write and startNotifications goes through a single queue here. The queue has two lanes:
// RPC writes, DOWN acks and reads jump ahead of bulk upload chunks, otherwise a status poll would
// wait behind a whole 192 KB upload.

export const PROTO = 1;
export const SERVICE = "8f1d0100-7c3a-4e55-9b2e-5d6a3c1f0e01";
export const RPC = "8f1d0101-7c3a-4e55-9b2e-5d6a3c1f0e01"; // WRITE (with response) + NOTIFY
export const UP = "8f1d0102-7c3a-4e55-9b2e-5d6a3c1f0e01"; // WRITE_NR: upload chunks
export const DOWN = "8f1d0103-7c3a-4e55-9b2e-5d6a3c1f0e01"; // NOTIFY: download chunks; WRITE_NR: acks
export const VER = "8f1d0104-7c3a-4e55-9b2e-5d6a3c1f0e01"; // READ: {"p":1,"fw":"...","tag":"..."}

export const RPC_HDR = 2;
export const RPC_FINAL = 0x80;
export const RPC_SEQ_MASK = 0x7f;
export const RPC_EVENT_ID = 0;
export const RPC_WRITE_MAX = 512;
export const RPC_REQ_MAX = 8704;
export const RPC_INFLIGHT_MAX = 4;
export const UP_HDR = 4;
export const UP_CHUNK = 508;
export const UP_HAVE_EVERY = 16384;
export const UP_UNACKED_MAX = 65536;
export const DOWN_HDR = 5;
export const DOWN_ACK_LEN = 5;
export const DOWN_WINDOW = 16384;
export const DOWN_ACK_EVERY = 8192;
export const DOWN_STALL_MS = 5000;
export const FRAME_BYTES = 192000;
export const THUMB_MAX = 16384;
export const LIST_MAX = 8192;
export const IDLE_DISCONNECT_S = 60;
export const XFER_KEEP_S = 60;
export const XFER_IDLE_S = 30;

const FRAG = RPC_WRITE_MAX - RPC_HDR; // 510 payload bytes per request fragment
const BACKOFF = [1000, 2000, 4000, 8000, 15000];
const enc = new TextEncoder();
const dec = new TextDecoder("utf-8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let device = null; // kept for the whole page session: reconnecting needs no chooser
let chars = null; // {rpc, up, down, ver} of the current connection (they die with it)
let ready = false; // GATT usable (set inside open(), before the state turns "open")
let state = "idle";
let info = null; // the VER JSON
let wanted = false; // the user wants a link: auto-reconnect after a drop
let reconnecting = false;
let persisted = false;
const linkCbs = new Set(), eventCbs = new Set(), downCbs = new Set(), discCbs = new Set();

const emit = (set, v) => { for (const cb of [...set]) { try { cb(v); } catch (e) { console.error(e); } } };
function setState(s) {
  if (state === s) return;
  state = s;
  emit(linkCbs, s);
}
const disconnectedError = () => new TypeError("disconnected");

// ------------------------------------------------------------------ the single GATT queue
const high = [], low = [];
let running = false;
function enqueue(lane, fn) {
  return new Promise((resolve, reject) => {
    lane.push({ fn, resolve, reject });
    pump();
  });
}
async function pump() {
  if (running) return;
  running = true;
  try {
    for (;;) {
      const job = high.shift() || low.shift(); // high lane always first
      if (!job) break;
      try { job.resolve(await job.fn()); } catch (e) { job.reject(e); }
    }
  } finally { running = false; }
}
function flushQueue(err) {
  for (const lane of [high, low]) for (const job of lane.splice(0)) job.reject(err);
}

// Chrome on Android refuses a write while its stack is still busy with the previous one
// ("GATT operation already in progress") and sometimes reports a transient NetworkError.
const retryable = (e) => e && (e.name === "NetworkError" || /in progress/i.test(e.message || ""));
async function withRetry(op) {
  for (let i = 0; ; i++) {
    if (!ready) throw disconnectedError();
    try { return await op(); }
    catch (e) {
      if (!ready) throw disconnectedError();
      if (!retryable(e) || i >= 49) throw e;
      await sleep(20);
    }
  }
}

// ------------------------------------------------------------------ RPC
const pending = new Map(); // id -> {resolve, reject, parts, seq, timer}
const recentlyDead = new Map(); // id -> time it timed out: a late answer must not land on a new request
let nextId = 1;
let inflight = 0;
const slotWaiters = [];

function takeId() {
  const now = Date.now();
  for (let n = 0; n < 255; n++) {
    const id = nextId;
    nextId = nextId >= 255 ? 1 : nextId + 1;
    const dead = recentlyDead.get(id);
    if (dead && now - dead < 30000) continue;
    recentlyDead.delete(id);
    if (!pending.has(id)) return id;
  }
  return 0;
}
async function takeSlot() {
  while (inflight >= RPC_INFLIGHT_MAX) await new Promise((r) => slotWaiters.push(r));
  inflight++;
}
function freeSlot() {
  inflight--;
  const w = slotWaiters.shift();
  if (w) w();
}

// -> {status, type, body}. `text` is "URL" or "URL\nbody".
export async function rpc(text, timeoutMs = 8000) {
  if (!ready) throw disconnectedError();
  const bytes = enc.encode(text);
  if (bytes.length > RPC_REQ_MAX) throw new Error("大きすぎます");
  await takeSlot();
  if (!ready) { freeSlot(); throw disconnectedError(); }
  const id = takeId();
  if (!id) { freeSlot(); throw new Error("フレームから応答がありません"); }
  // Registered before the write: the answer's notify can arrive before writeValueWithResponse resolves
  const p = new Promise((resolve, reject) => {
    const entry = { parts: [], seq: 0, resolve, reject, timer: 0 };
    entry.timer = setTimeout(() => {
      if (pending.get(id) !== entry) return;
      pending.delete(id);
      recentlyDead.set(id, Date.now());
      reject(new Error("フレームから応答がありません"));
    }, timeoutMs);
    pending.set(id, entry);
  });
  // One job writes every fragment of the request, so requests never interleave on the air
  const n = Math.max(1, Math.ceil(bytes.length / FRAG));
  enqueue(high, async () => {
    for (let i = 0; i < n; i++) {
      if (!pending.has(id)) return; // timed out or the link died meanwhile
      const part = bytes.subarray(i * FRAG, Math.min(bytes.length, (i + 1) * FRAG));
      const frag = new Uint8Array(RPC_HDR + part.length);
      frag[0] = id;
      frag[1] = i | (i === n - 1 ? RPC_FINAL : 0);
      frag.set(part, RPC_HDR);
      await withRetry(() => chars.rpc.writeValueWithResponse(frag));
    }
  }).catch((e) => {
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    clearTimeout(entry.timer);
    entry.reject(ready ? e : disconnectedError());
  });
  try { return await p; } finally { freeSlot(); }
}

function onRpcNotify(ev) {
  const v = ev.target.value;
  // copied at once: Chrome may reuse the DataView's buffer for the next notification
  const b = new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
  if (b.length < RPC_HDR) return;
  const id = b[0], seq = b[1] & RPC_SEQ_MASK, final = !!(b[1] & RPC_FINAL);
  if (id === RPC_EVENT_ID) {
    let obj;
    try { obj = JSON.parse(dec.decode(b.subarray(RPC_HDR))); } catch { return; }
    emit(eventCbs, obj);
    return;
  }
  const entry = pending.get(id);
  if (!entry) return; // an answer to a request that already timed out
  // seq is 7 bits on the air and the frame wraps it (gatt.cpp): a long answer at a small MTU
  // (e.g. /api/c6/pages at 23 bytes) has more than 128 fragments
  if (seq !== (entry.seq & RPC_SEQ_MASK)) { // a lost fragment: the answer can't be put together any more
    pending.delete(id);
    clearTimeout(entry.timer);
    entry.reject(new Error("フレームから応答がありません"));
    return;
  }
  entry.seq++;
  entry.parts.push(b.subarray(RPC_HDR));
  if (!final) return;
  pending.delete(id);
  clearTimeout(entry.timer);
  const len = entry.parts.reduce((a, x) => a + x.length, 0);
  const all = new Uint8Array(len);
  let o = 0;
  for (const x of entry.parts) { all.set(x, o); o += x.length; }
  // decoded only now: a fragment boundary can split a multi-byte character
  const status = parseInt(String.fromCharCode(all[0] || 48, all[1] || 48, all[2] || 48), 10) || 0;
  const type = String.fromCharCode(all[3] || 116);
  entry.resolve({ status, type, body: dec.decode(all.subarray(4)) });
}

function onDownNotify(ev) {
  const v = ev.target.value;
  const b = new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
  emit(downCbs, b);
}

// ------------------------------------------------------------------ bulk lanes
// Upload chunk [u32 off][data]: low lane, so RPCs get in between chunks
export function writeUp(u8) {
  if (!ready) return Promise.reject(disconnectedError());
  return enqueue(low, () => withRetry(() => chars.up.writeValueWithoutResponse(u8)));
}
// Download ack [did][u32 received]: high lane, the C6 stops streaming without it
export function ackDown(u8) {
  if (!ready) return Promise.reject(disconnectedError());
  return enqueue(high, () => withRetry(() => chars.down.writeValueWithoutResponse(u8)));
}

// ------------------------------------------------------------------ link
export const linkState = () => state;
export const version = () => info; // {"p":1,"fw":"...","tag":"..."} of the connected frame
export function onLink(cb) { linkCbs.add(cb); return () => linkCbs.delete(cb); }
export function onEvent(cb) { eventCbs.add(cb); return () => eventCbs.delete(cb); }
export function onDown(cb) { downCbs.add(cb); return () => downCbs.delete(cb); }
export function onDisconnect(cb) { discCbs.add(cb); return () => discCbs.delete(cb); }

// Must run from a user gesture: the chooser needs one
export async function connect() {
  if (!navigator.bluetooth) throw new Error("このブラウザは Bluetooth に対応していません（Android の Chrome で開いてください）");
  if (state === "open") return;
  setState("connecting");
  try {
    const d = await navigator.bluetooth.requestDevice({ filters: [{ services: [SERVICE] }] });
    if (device && device !== d) device.removeEventListener("gattserverdisconnected", onGattDisconnected);
    if (device !== d) d.addEventListener("gattserverdisconnected", onGattDisconnected);
    device = d;
    wanted = true;
    await open();
  } catch (e) {
    wanted = false;
    try { device?.gatt?.connected && device.gatt.disconnect(); } catch {}
    setState("idle");
    throw e.name === "NotFoundError" ? new Error("フレームが選ばれませんでした") : e;
  }
}

export function disconnect() {
  wanted = false;
  try { device?.gatt?.connected && device.gatt.disconnect(); } catch {}
  linkDown();
  setState("idle");
}

async function open() {
  const server = await device.gatt.connect();
  try {
    const svc = await server.getPrimaryService(SERVICE);
    const [rpcC, upC, downC, verC] = await Promise.all([RPC, UP, DOWN, VER].map((u) => svc.getCharacteristic(u)));
    if (chars) {
      chars.rpc.removeEventListener("characteristicvaluechanged", onRpcNotify);
      chars.down.removeEventListener("characteristicvaluechanged", onDownNotify);
    }
    chars = { rpc: rpcC, up: upC, down: downC, ver: verC };
    ready = true;
    const v = await enqueue(high, () => withRetry(() => chars.ver.readValue()));
    try { info = JSON.parse(dec.decode(new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength)))); }
    catch { info = null; }
    if (!info || info.p !== PROTO) {
      const e = new Error("ファームウェアの更新が必要です");
      e.fatal = true;
      throw e;
    }
    rpcC.addEventListener("characteristicvaluechanged", onRpcNotify);
    downC.addEventListener("characteristicvaluechanged", onDownNotify);
    await enqueue(high, () => withRetry(() => rpcC.startNotifications()));
    await enqueue(high, () => withRetry(() => downC.startNotifications()));
    // The first RPC of every connection: the frame has no clock of its own after a power cut
    const t = await rpc(`/api/time?t=${Math.floor(Date.now() / 1000)}&tz=${-new Date().getTimezoneOffset()}`);
    if (t.status !== 200) throw new Error(t.body || "フレームから応答がありません");
  } catch (e) {
    ready = false;
    try { device.gatt.disconnect(); } catch {}
    throw e;
  }
  setState("open");
  if (!persisted) {
    persisted = true;
    try { navigator.storage?.persist?.(); } catch {}
  }
}

// Everything in flight dies with the link; the callers see TypeError("disconnected")
function linkDown() {
  const was = ready;
  ready = false;
  const err = disconnectedError();
  flushQueue(err);
  for (const [id, entry] of pending) {
    pending.delete(id);
    clearTimeout(entry.timer);
    entry.reject(err);
  }
  if (was) emit(discCbs, err);
}

function onGattDisconnected() {
  linkDown();
  if (!wanted) { setState("idle"); return; }
  setState("lost");
  reconnect();
}

// Same device object, no chooser. Only while the page is in front: Android freezes background
// tabs anyway, and a hidden page should not hold the frame's only connection.
async function reconnect() {
  if (reconnecting) return;
  reconnecting = true;
  try {
    for (let i = 0; wanted && state !== "open"; i++) {
      await sleep(BACKOFF[Math.min(i, BACKOFF.length - 1)]);
      while (wanted && typeof document !== "undefined" && document.visibilityState !== "visible") {
        await new Promise((r) => document.addEventListener("visibilitychange", r, { once: true }));
      }
      if (!wanted || state === "open") break;
      try { await open(); }
      catch (e) {
        if (e.fatal) { wanted = false; setState("idle"); break; }
      }
    }
  } finally { reconnecting = false; }
}
