// The paper (画報) and gallery (名画) come from the private repo's `frame` branch, fetched by the
// phone through api.github.com with a token the owner pastes once. raw.githubusercontent.com is
// not usable: it refuses the Authorization header in a CORS preflight, and its CDN serves old
// files for about 5 minutes. The token never goes into a URL or a log.
import { idbGet, idbPut, idbDel, idbKeys } from "./idb.js";
import * as T from "./transport.js";
import * as sync from "./sync.js";

export const REPO = "weichengdeng/epaper-daily", BRANCH = "frame", WORKFLOW = "daily.yml", REF = "main";
const API = "https://api.github.com/repos/" + REPO;
const FRAME = 192000;
const ls = () => { try { return globalThis.localStorage || null; } catch { return null; } };
const lsGet = (k) => { try { return ls()?.getItem(k) ?? null; } catch { return null; } };
const lsSet = (k, v) => { try { v === null ? ls()?.removeItem(k) : ls()?.setItem(k, v); } catch {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function token() { return lsGet("ghToken") || ""; }
export function setToken(t) {
  t = String(t || "").trim();
  lsSet("ghToken", t || null);
  if (t) { try { navigator.storage?.persist?.(); } catch {} } // keep it from being evicted
  emit();
}

const cbs = new Set();
export function onChange(cb) { cbs.add(cb); return () => cbs.delete(cb); }
function emit() {
  for (const cb of [...cbs]) { try { cb(); } catch (e) { console.error(e); } }
  try { T.notify(); } catch {}
}

// ------------------------------------------------------------------ HTTP
function authError(r) {
  if (r.status === 401) return new Error("GitHub トークンが無効です");
  if (r.status === 403 && r.headers.get("x-ratelimit-remaining") === "0") return new Error("GitHub の利用制限中です");
  if (r.status === 404) return new Error("リポジトリにアクセスできません（トークンの権限を確認）");
  return null;
}
async function gh(path, { accept = "application/vnd.github.raw", method = "GET", body, headers = {} } = {}) {
  const t = token();
  if (!t) throw new Error("GitHub トークンが設定されていません");
  try {
    return await fetch(API + path, {
      method,
      body,
      cache: "no-store", // our own ETag handling; the browser cache must not answer for GitHub
      headers: { Authorization: `Bearer ${t}`, Accept: accept, "X-GitHub-Api-Version": "2022-11-28", ...headers },
    });
  } catch { throw new Error("GitHub につながりません"); }
}
const contents = (p, opts) => gh(`/contents/${p}?ref=${BRANCH}`, opts);

export async function test() {
  const r = await gh("", { accept: "application/vnd.github+json" });
  if (r.ok) return { ok: true };
  throw authError(r) || new Error(`GitHub からの取得に失敗しました（HTTP ${r.status}）`);
}

// pages.txt: "# <edition>" then "key\ttitle\tsha64" per page, in display order
export function parsePages(text) {
  const lines = String(text || "").split(/\r?\n/);
  let edition = "";
  const pages = [];
  for (const l of lines) {
    if (l.startsWith("#")) { if (!edition) edition = l.slice(1).trim(); continue; }
    const [key, title, sha] = l.split("\t");
    if (key && title && /^[0-9a-f]{64}$/i.test(sha || "")) pages.push({ key, title, sha: sha.toLowerCase() });
  }
  return { edition, pages };
}

let current = null; // {text, edition, pages} of the newest pages.txt seen
async function cached() {
  if (current) return current;
  try {
    const c = await idbGet("gh", "etag:pages.txt");
    if (c?.text) current = { text: c.text, ...parsePages(c.text) };
  } catch {}
  return current;
}
export const edition = () => current?.edition || "";

// -> {text, edition, pages, changed}. A 304 costs nothing against the rate limit.
export async function pagesTxt() {
  const old = await cached();
  let etag = "";
  try { etag = (await idbGet("gh", "etag:pages.txt"))?.etag || ""; } catch {}
  const r = await contents("pages.txt", { headers: etag && old ? { "If-None-Match": etag } : {} });
  if (r.status === 304 && old) return { ...old, changed: false };
  if (!r.ok) throw authError(r) || new Error("画報のダウンロードに失敗しました");
  const text = await r.text();
  const parsed = parsePages(text);
  if (!parsed.pages.length) throw new Error("画報のダウンロードに失敗しました");
  // The frame's limit is in UTF-8 bytes; a Japanese title takes 3 bytes per character, so the
  // string length (UTF-16 units) would let a too-big list through to a vague failure later
  if (new TextEncoder().encode(text).length > 8192) {
    const e = new Error("画報の一覧が大きすぎます");
    e.tooBig = true; // sync.js shows this message instead of its generic one
    throw e;
  }
  current = { text, ...parsed };
  try { await idbPut("gh", "etag:pages.txt", { etag: r.headers.get("etag") || "", text }); } catch {}
  const changed = !old || old.text !== text;
  if (changed) pruneThumbs(parsed.pages).catch(() => {});
  return { ...current, changed };
}

export async function sha256hex(u8) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", u8));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

// -> Uint8Array(192000) whose SHA-256 is `sha` (pages.txt's sha is over the uncompressed .bin)
export async function bin(key, sha) {
  const r = await contents(`pages/${encodeURIComponent(key)}.bin`);
  if (!r.ok) throw authError(r) || new Error("画報のダウンロードに失敗しました");
  const b = new Uint8Array(await r.arrayBuffer());
  if (b.length !== FRAME || (await sha256hex(b)) !== String(sha).toLowerCase()) throw new Error("画報のダウンロードに失敗しました");
  return b;
}

// A page's picture for the page list, kept per edition of that page (its sha)
const thumbUrls = new Map();
export function thumbUrl(key, sha16) {
  sha16 = String(sha16 || "").slice(0, 16).toLowerCase();
  if (!thumbUrls.has(sha16)) {
    const p = (async () => {
      let b = null;
      try { b = await idbGet("gh", "jpg:" + sha16); } catch {}
      if (!b) {
        // only the picture of this very version: the frame may still hold an older one
        const list = await cached();
        const p = list?.pages.find((x) => x.key === key);
        if (!p || !p.sha.startsWith(sha16)) throw new Error("no thumbnail");
        const r = await contents(`pages/${encodeURIComponent(key)}.jpg`);
        if (!r.ok) throw authError(r) || new Error("no thumbnail");
        b = new Blob([await r.arrayBuffer()], { type: "image/jpeg" });
        try { await idbPut("gh", "jpg:" + sha16, b); } catch {}
      }
      return URL.createObjectURL(b);
    })();
    thumbUrls.set(sha16, p);
    p.catch(() => thumbUrls.delete(sha16));
  }
  return thumbUrls.get(sha16);
}
// pictures of versions no longer in the list go: about 25 a day otherwise pile up
async function pruneThumbs(pages) {
  const keep = new Set(pages.map((p) => p.sha.slice(0, 16)));
  for (const k of await idbKeys("gh")) {
    if (typeof k === "string" && k.startsWith("jpg:") && !keep.has(k.slice(4))) await idbDel("gh", k);
  }
}

// ------------------------------------------------------------------ regen (frame.cpp:589-648)
// A new edition now: dispatch the workflow that makes it, watch its run every 15 s, then fetch.
// The state lives in localStorage too, so a reload in the middle keeps watching.
let rg = null;
function rgLoad() {
  if (rg) return rg;
  rg = { regen: "", regenStep: "", regenError: "", since: "", at: 0, seen: false, before: "" };
  try { Object.assign(rg, JSON.parse(lsGet("regen") || "{}")); } catch {}
  if (rg.regen === "start") rg.regen = ""; // a dispatch cut off by a reload: unknown, start over
  if (rg.regen === "running" || rg.regen === "fetch") setTimeout(() => (rg.regen === "running" ? watch() : fetchNew()), 0);
  return rg;
}
function rgSet(o) {
  Object.assign(rgLoad(), o);
  lsSet("regen", JSON.stringify(rg));
  emit();
}
export function regenState() {
  const r = rgLoad();
  return { regen: r.regen, regenStep: r.regenStep, regenError: r.regenError, regenFor: r.at ? Math.max(0, Math.floor((Date.now() - r.at) / 1000)) : 0 };
}
const busy = () => ["start", "running", "fetch"].includes(rgLoad().regen);
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
export const regenToday = () => lsGet("regenDay") === localDay();

export async function regen() {
  if (busy()) throw new Error("すでに生成中です");
  const before = (await cached())?.edition || "";
  // GitHub's clock and ours may differ a little
  const since = new Date(Date.now() - 60000).toISOString().replace(/\.\d+Z$/, "Z");
  rgSet({ regen: "start", regenStep: "", regenError: "", at: Date.now(), since, seen: false, before });
  let r;
  try {
    r = await gh(`/actions/workflows/${WORKFLOW}/dispatches`, {
      method: "POST", accept: "application/vnd.github+json",
      body: JSON.stringify({ ref: REF }), headers: { "Content-Type": "application/json" },
    });
  } catch (e) { rgSet({ regen: "failed", regenError: e.message }); throw e; }
  if (r.status === 204 || r.status === 200) {
    lsSet("regenDay", localDay());
    rgSet({ regen: "running", regenStep: "queued" });
    setTimeout(watch, 15000);
    return;
  }
  const msg = r.status === 401 ? "GitHub トークンが無効です"
    : r.status === 403 || r.status === 404 ? "GitHub トークンに Actions の権限がありません"
    : `生成を始められませんでした（HTTP ${r.status}）`;
  rgSet({ regen: "failed", regenError: msg });
  throw new Error(msg);
}

let watching = false;
async function watch() {
  if (watching || rgLoad().regen !== "running") return;
  watching = true;
  try {
    while (rg.regen === "running") {
      try {
        const r = await gh(`/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=1`, { accept: "application/vnd.github+json" });
        const run = r.ok ? (await r.json()).workflow_runs?.[0] : null;
        if (run && run.created_at >= rg.since) { // ours, not an earlier run
          if (!rg.seen || rg.regenStep !== run.status) rgSet({ seen: true, regenStep: run.status || "" });
          if (run.status === "completed") {
            if (run.conclusion === "success") { rgSet({ regen: "fetch" }); fetchNew(); }
            else rgSet({ regen: "failed", regenError: "生成に失敗しました。しばらくしてから再試行してください" });
            return;
          }
        }
      } catch {} // a missed poll is tried again in 15 s
      // GitHub can keep a run queued for a long while: an hour for a run it has listed, 10 minutes for one it never did
      if (Date.now() - rg.at > (rg.seen ? 60 : 10) * 60000) {
        rgSet({ regen: "failed", regenError: rg.seen ? "GitHub で1時間たっても生成が終わりません。しばらくしてから再試行してください" : "GitHub で生成が始まりませんでした" });
        return;
      }
      await sleep(15000);
    }
  } finally { watching = false; }
}

// Just after a run ends GitHub can still hand out the list it replaces: ask again every 10 s, up to 8 times
let fetching = false;
async function fetchNew() {
  if (fetching) return;
  fetching = true;
  try {
    for (let i = 0; i < 8; i++) {
      try { if ((await pagesTxt()).edition !== rg.before) break; } catch {}
      if (i < 7) await sleep(10000);
    }
    const res = await sync.run({ force: true });
    // not connected: the new edition goes to the frame on the next connect (sync.daily)
    const offline = res?.error === "disconnected";
    rgSet(res?.error && !offline ? { regen: "failed", regenError: "新しい版をダウンロードできませんでした" } : { regen: "", regenStep: "" });
  } catch {
    rgSet({ regen: "failed", regenError: "新しい版をダウンロードできませんでした" });
  } finally { fetching = false; }
}
