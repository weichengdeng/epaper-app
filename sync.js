// Brings the frame's stored pages in line with GitHub's newest edition. The frame has no
// internet of its own, so this runs only while the page is open and connected: on connect,
// every 10 minutes (the daily time), on 画報をいますぐ更新, and when the owner picks other pages.
import * as T from "./transport.js";
import * as gh from "./gh.js";

const isWork = (key) => /^g\d\d$/.test(key);
const LOW_SPACE = "容量不足のため一部の画報を転送できませんでした";
const FAILED = "画報のダウンロードに失敗しました";
const lsGet = (k) => { try { return globalThis.localStorage?.getItem(k) ?? null; } catch { return null; } };
const lsSet = (k, v) => { try { globalThis.localStorage?.setItem(k, String(v)); } catch {} };
const isLinkErr = (e) => e instanceof TypeError && e.message === "disconnected";

// ------------------------------------------------------------------ what the status shows
let busyN = 0, paper = null;
function stamp(ms) { // as frame.cpp put it: "画報 MM/DD HH:MM 更新"
  const d = new Date(ms), p = (n) => String(n).padStart(2, "0");
  return `画報 ${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())} 更新`;
}
export function view() {
  if (paper === null) { const t = +lsGet("lastSync"); paper = t ? stamp(t) : ""; }
  return { fetch: busyN > 0, paper };
}
function busy(d) { busyN += d; T.notify(); }
function setPaper(t) { paper = t; T.notify(); }

export function wake() { const w = lsGet("wake"); return /^\d\d:\d\d$/.test(w || "") ? w : "07:00"; }
export function setWake(hhmm) { if (/^\d\d:\d\d$/.test(hhmm)) lsSet("wake", hhmm); }

// The pages the frame should hold: the chosen paper pages and every work, the one on its way
// to the screen first, then the paper, then the gallery, each in display order
export function targets(pages, want = "") {
  const t = pages.filter((p) => (!isWork(p.key) && p.on) || isWork(p.key));
  const first = want.startsWith("paper:") ? t.find((p) => p.sha.slice(0, 16) === want.slice(6)) : null;
  return [...(first ? [first] : []), ...t.filter((p) => p !== first && !isWork(p.key)), ...t.filter((p) => p !== first && isWork(p.key))];
}

const c6pages = () => T.call("/api/c6/pages");
const sendList = (text) => T.call("/api/c6/list\n" + text, 15000);

async function pushOne(p, list) {
  const full = list.pages.find((x) => x.key === p.key);
  if (!full) return false;
  const bytes = await gh.bin(p.key, full.sha);
  const f = await T.uploadFrame({ what: "page", bytes, args: { key: p.key, ed: list.edition } });
  return !f.same;
}

// ------------------------------------------------------------------ run
let running = null, rerun = null;
export function run({ force = false } = {}) {
  if (!running) {
    running = doRun(force).finally(() => { running = null; });
    return running; // a second plain call joins the first
  }
  if (!force) return rerun || running;
  // A forced call (a new edition has just been published) must not join a run that may be
  // working from the previous pages.txt: queue one forced run after it; later forced calls
  // join that queued one.
  if (!rerun) {
    rerun = running.catch(() => {}).then(() => { rerun = null; return run({ force: true }); });
  }
  return rerun;
}

async function doRun(force) {
  if (!gh.token()) return { pushed: 0 };
  if (T.linkState() !== "open") return { pushed: 0, error: "disconnected" };
  busy(1);
  let pushed = 0, error = "", why = "";
  try {
    const list = await gh.pagesTxt();
    let c6 = await c6pages();
    if (force || c6.edition !== list.edition) {
      await sendList(list.text);
      c6 = await c6pages();
    }
    const T_ = targets(c6.pages || [], T.status()?.want || "");
    // pruned before pushing: the old pages of a dropped source would otherwise fill the space;
    // a sync cut off halfway still leaves the not-yet-replaced old pages to show
    await T.call(`/api/c6/prune?keep=${encodeURIComponent(T_.map((p) => p.key).join(","))}`);
    for (const p of T_) {
      if (p.st === 1) continue;
      try { if (await pushOne(p, list)) pushed++; }
      catch (e) {
        if (e.status === 507) { error = LOW_SPACE; break; }
        error = FAILED;
        if (isLinkErr(e)) { why = "disconnected"; break; }
        console.warn("sync", p.key, e.message);
      }
      T.notify();
    }
  } catch (e) {
    error = e.status === 507 ? LOW_SPACE : e.tooBig ? e.message : FAILED;
    if (isLinkErr(e)) why = "disconnected";
    console.warn("sync", e.message);
  } finally {
    if (!error) lsSet("lastSync", Date.now());
    setPaper(error || stamp(Date.now()));
    busy(-1);
  }
  return error ? { pushed, error: why || error } : { pushed };
}

// After the owner chose other pages or another mode: push what the frame lacks, once things settle
let kickTimer = 0;
export function kick() {
  clearTimeout(kickTimer);
  kickTimer = setTimeout(async () => {
    if (!gh.token() || T.linkState() !== "open") return;
    try {
      const c6 = await c6pages();
      if (targets(c6.pages || [], T.status()?.want || "").some((p) => p.st !== 1)) await run();
    } catch {}
  }, 2000);
}

// For /api/page answered 424: the page is in the list but not on the frame yet. -> pushed?
export async function pushKeys(keys) {
  if (!gh.token() || T.linkState() !== "open") return false;
  busy(1);
  try {
    const list = await gh.pagesTxt();
    let c6 = await c6pages();
    if (c6.edition !== list.edition || keys.some((k) => !(c6.pages || []).some((p) => p.key === k))) {
      await sendList(list.text);
      c6 = await c6pages();
    }
    for (const k of keys) {
      const p = (c6.pages || []).find((x) => x.key === k);
      if (!p) return false;
      if (p.st !== 1) await pushOne(p, list);
    }
    return true;
  } catch (e) {
    if (e.status === 507) setPaper(LOW_SPACE);
    return false;
  } finally { busy(-1); }
}

// ------------------------------------------------------------------ daily (frame.cpp:652-664)
// At the wake time (or the first look after it) the day's edition comes over. If GitHub only has
// an old one (the workflow's 06:00 run late or failed), a new one is made first; the regen then
// runs the sync itself once it is published.
export async function daily({ connect = false } = {}) {
  if (!gh.token() || T.linkState() !== "open") return;
  const now = new Date();
  const [h, m] = wake().split(":").map(Number);
  const at = new Date(now);
  at.setHours(h, m, 0, 0);
  if (now >= at && (+lsGet("lastDaily") || 0) < +at) {
    lsSet("lastDaily", +now);
    let list = null;
    try { list = await gh.pagesTxt(); } catch {}
    const age = list ? Date.now() - Date.parse(list.edition) : NaN;
    const idle = ["", "failed"].includes(gh.regenState().regen);
    if (list && idle && !(age <= 2 * 3600 * 1000) && !gh.regenToday()) {
      try { await gh.regen(); return; } catch {} // no Actions right: take what GitHub has
    }
    if (!["start", "running", "fetch"].includes(gh.regenState().regen)) await run();
    return;
  }
  if (!connect) return;
  // on every connect: a cheap 304 when nothing changed
  try {
    const list = await gh.pagesTxt();
    const c6 = await c6pages();
    if (c6.edition !== list.edition) await run();
    else kick(); // the same edition, but a sync cut off earlier may have left pages out
  } catch {}
}
