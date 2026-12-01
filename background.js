// FetchAll background: media sniffer, per-tab state (storage.session),
// single writer for queue/history/settings, per-job header replay (DNR),
// panel tokens, context menus, page files and page saving.
// The message API is documented in coord/reports/PKG-1A-interface.md.
/* global importScripts */
if (typeof importScripts === "function" && !(self.FA && self.FA.util)) importScripts("lib/util.js", "lib/words.js", "lib/netlog.js");
if (typeof importScripts === "function" && !(self.FATitle)) importScripts("lib/title.js");
const U = self.FA.util, W = self.FA.words;
// [extras] Files and More tools
if (typeof importScripts === "function") importScripts("lib/formats.js", "lib/folder.js", "extras-bg.js");

const EXT_ID = chrome.runtime.id;
const EXT_ORIGIN = new URL(chrome.runtime.getURL("/")).origin;
const EXT_HOST = new URL(chrome.runtime.getURL("/")).host;
const MAX_PER_TAB = 60;
const QUEUE_CAP = 500, HIST_CAP = 500;
const K = { queue: "fetchall_queue", history: "fetchall_history", settings: "settings", progress: "fetchall_progress" };

const isOurs = (d) => (d.initiator || "").startsWith(EXT_ORIGIN) || (d.documentUrl || "").startsWith(EXT_ORIGIN) || (d.originUrl || "").startsWith(EXT_ORIGIN);
const ss = chrome.storage.session;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ======================= per-tab state (survives worker restarts) =======================
// session keys: "tab:<id>" -> {videos:{[url]:item}, page:{...}}, "hdr" -> captured headers,
// "tokens", "panels", "dnr_jobs", "rule_seq", fetchall_progress
const tabs = new Map();
let headers = { byUrl: {}, byOrigin: {} };
let meta = { tokens: {}, panels: {}, dnr_jobs: {}, rule_seq: 1000, armed: {} };
let loading = null;
// the settings the sniffer needs, kept current
let prefs = U.sanitizeSettings({});
chrome.storage.onChanged.addListener((chg, area) => {
  if (area !== "local" || !chg.settings) return;
  prefs = U.sanitizeSettings(chg.settings.newValue);
  for (const id of tabs.keys()) badge(id);
});
function ready() {
  if (!loading) loading = (async () => {
    let all = {};
    try { all = await ss.get(null); } catch {}
    for (const [k, v] of Object.entries(all)) {
      if (k.startsWith("tab:") && v && v.videos) tabs.set(+k.slice(4), v);
    }
    if (all.hdr && all.hdr.byOrigin) {
      headers = all.hdr;
      // records written by an earlier version may hold sign-in headers: drop everything but the allowed ones
      for (const map of [headers.byUrl, headers.byOrigin]) for (const r of Object.values(map)) r.h = (r.h || []).filter(([n]) => /^(referer|origin|sec-fetch-.*)$/i.test(n));
    }
    for (const k of Object.keys(meta)) if (all[k] !== undefined) meta[k] = all[k];
    try { prefs = U.sanitizeSettings((await chrome.storage.local.get("settings")).settings); } catch {}
  })();
  return loading;
}
const dirtyTabs = new Set();
let dirtyMeta = false, dirtyHdr = false, flushTimer = null;
function schedule() { if (!flushTimer) flushTimer = setTimeout(flush, 300); }
function touchTab(tabId) { dirtyTabs.add(tabId); schedule(); }
function touchMeta() { dirtyMeta = true; schedule(); }
async function flush() {
  flushTimer = null;
  const set = {}, rm = [];
  for (const id of dirtyTabs) { const e = tabs.get(id); if (e) set["tab:" + id] = e; else rm.push("tab:" + id); }
  dirtyTabs.clear();
  if (dirtyMeta) { Object.assign(set, meta); dirtyMeta = false; }
  if (dirtyHdr) { set.hdr = headers; dirtyHdr = false; }
  try { if (Object.keys(set).length) await ss.set(set); if (rm.length) await ss.remove(rm); } catch {}
}

function tabEntry(tabId) {
  let e = tabs.get(tabId);
  if (!e) { e = { videos: {}, page: { title: "", url: "", mainUrl: "", favicon: "", image: "" } }; tabs.set(tabId, e); }
  return e;
}
function dropTab(tabId) {
  tabs.delete(tabId);
  touchTab(tabId);
  badge(tabId);
}
// host+path: signing hosts give the same stream a new query on every request
const address = (u) => { try { const x = new URL(u); return x.host + x.pathname; } catch { return u; } };
// Is `url` a stream or piece that a known playlist is made of?
function ownerOf(e, url) {
  const a = address(url);
  for (const [u, it] of Object.entries(e.videos)) {
    if (u === url) continue;
    if (it.childUrls && (it.childUrls.includes(url) || it.childUrls.some((c) => U.sameOnMirror(c, url)))) return u;
    // a child that shares the playlist's own path is told apart by its query: exact only
    if (it.children && a !== address(u) && it.children.includes(a)) return u;
  }
  return null;
}
function fold(e) {
  for (const [u, it] of Object.entries(e.videos)) {
    if (it.childUrls && it.childUrls.length) continue; // a master stays listed
    const owner = ownerOf(e, u);
    if (owner) it.hiddenBy = owner;
  }
}
function visibleVideos(e) {
  return Object.values(e.videos).filter((v) => !v.hiddenBy || !e.videos[v.hiddenBy]);
}
// "" = FetchAll watches this tab; otherwise why not
function offReason(tabId, pageUrl) {
  const e = tabs.get(tabId);
  const site = W.siteOff(U.hostOf((e && e.page.mainUrl) || pageUrl || ""), prefs);
  if (site) return site;
  return prefs.clickToScan && !meta.armed[tabId] ? "click" : "";
}
const busyTabs = new Map(); // tabId -> percent of the downloads running from that tab
function badge(tabId) {
  const e = tabs.get(tabId);
  const n = e && !offReason(tabId) ? visibleVideos(e).length : 0;
  const busy = busyTabs.get(tabId);
  try {
    chrome.action.setBadgeText({ tabId, text: busy !== undefined ? busy + "%" : prefs.badge && n ? String(n) : "" }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ tabId, color: busy !== undefined ? "#15803d" : "#1f6feb" }).catch(() => {});
  } catch {}
}

const NAME_BIND_MS = 7000;
function askNames(tabId, e) {
  if (e.asking) return;
  e.asking = true;
  const ask = () => chrome.tabs.sendMessage(tabId, { kind: "page-info-request" }, { frameId: 0 }).catch(() => {});
  setTimeout(ask, 300);
  setTimeout(() => { e.asking = false; ask(); }, 3000); // titles often update late
}
// the page's name, with the episode a framed player says it is showing
const nameFor = (e) => (e.frameEp && self.FATitle ? self.FATitle.withEpisode(e.page.title, e.frameEp) : e.page.title);
// A video keeps the name the page had when it appeared; later episodes do not rename it.
function bindNames(e) {
  if (!e.page.title) return;
  const name = nameFor(e), ep = (s) => (self.FATitle ? self.FATitle.epOf(s) : null);
  const newest = Math.max(0, ...Object.values(e.videos).map((v) => v.firstSeen));
  for (const v of Object.values(e.videos)) {
    if (v.stale || (v.title && Date.now() > (v.bindUntil || 0))) continue;
    // once a later video appeared, an earlier one never moves to another episode
    if (v.title && newest > v.firstSeen + 1500 && ep(v.title) !== null && ep(name) !== null && ep(v.title) !== ep(name)) continue;
    v.title = name;
  }
}

function addVideo(tabId, url, extra) {
  if (!U.isHttp(url) || tabId < 0) return;
  if (offReason(tabId, extra.initiator)) return;
  const e = tabEntry(tabId);
  const now = Date.now();
  // one file seen under two addresses (before and after a redirect) is one entry:
  // keep the address that was asked for first, it is the lasting one
  const alias = e.alias || {};
  if (alias[url] && e.videos[alias[url]]) url = alias[url];
  for (const [to, from] of Object.entries(alias)) {
    if (from === url && !e.videos[url] && e.videos[to]) { e.videos[url] = { ...e.videos[to], url }; delete e.videos[to]; }
  }
  const old = e.videos[url];
  const at = extra.at || now;
  if (old) {
    old.reqAt = Math.max(old.reqAt || 0, at);
    if (old.stale) { delete old.stale; delete old.pageUrl; old.title = extra.title || ""; old.bindUntil = now + NAME_BIND_MS; askNames(tabId, e); }
    for (const k of ["duration", "width", "height", "size", "poster", "frameId", "kind"]) {
      if (extra[k] !== undefined && extra[k] !== null && extra[k] !== "" && extra[k] !== 0) old[k] = extra[k];
    }
    if (extra.title && (!old.title || U.isJunkTitle(old.title))) old.title = extra.title;
    old.lastSeen = now;
    touchTab(tabId);
    return;
  }
  // Tokenized hosts mint a new query string per play: same path = same
  // video, fresher URL. Replace the stale one.
  let carried = null;
  if (extra.type === "hls" || extra.type === "dash") {
    const base = U.pathOf(url) + "@" + U.hostOf(url);
    for (const [u, it] of Object.entries(e.videos)) {
      if (it.type === extra.type && U.pathOf(u) + "@" + U.hostOf(u) === base) {
        delete e.videos[u];
        if (it.children) carried = { children: it.children, childUrls: it.childUrls };
        for (const other of Object.values(e.videos)) if (other.hiddenBy === u) other.hiddenBy = url;
        break;
      }
    }
  }
  const list = Object.values(e.videos);
  if (list.length >= MAX_PER_TAB) {
    // evict progressive files before manifests, oldest first
    const rank = (v) => (v.type === "hls" || v.type === "dash" ? 1 : 0);
    list.sort((a, b) => rank(a) - rank(b) || a.lastSeen - b.lastSeen);
    delete e.videos[list[0].url];
  }
  e.videos[url] = {
    id: U.newId("v"), url, type: extra.type,
    title: extra.title || "",
    duration: extra.duration || 0, size: extra.size || 0,
    width: extra.width || 0, height: extra.height || 0,
    poster: extra.poster || "",
    frameId: Number.isInteger(extra.frameId) ? extra.frameId : null,
    source: extra.source || "network",
    kind: extra.kind || (extra.type === "audio" ? "audio" : "video"),
    hiddenBy: null, firstSeen: now, lastSeen: now, reqAt: at
  };
  if (carried) Object.assign(e.videos[url], carried);
  e.videos[url].hiddenBy = ownerOf(e, url);
  // The top page's names label this video: ask again now, because a single-page
  // site may have moved to another episode since the last look.
  e.videos[url].bindUntil = now + NAME_BIND_MS;
  askNames(tabId, e);
  touchTab(tabId);
  badge(tabId);
}

// ======================= network sniffing =======================
const SNIFF_TYPES = ["xmlhttprequest", "media", "other", "main_frame", "sub_frame", "object"];
chrome.webRequest.onBeforeRedirect.addListener((d) => {
  if (d.tabId < 0 || isOurs(d) || !["xmlhttprequest", "media", "other", "object"].includes(d.type)) return;
  ready().then(() => {
    const e = tabEntry(d.tabId);
    const alias = e.alias || (e.alias = {});
    const first = alias[d.url] || d.url;
    if (d.redirectUrl !== first && U.isHttp(d.redirectUrl)) alias[d.redirectUrl] = first;
    const keys = Object.keys(alias);
    for (const k of keys.slice(0, Math.max(0, keys.length - 100))) delete alias[k];
    touchTab(d.tabId);
  });
}, { urls: ["http://*/*", "https://*/*"] });
chrome.webRequest.onBeforeRequest.addListener((d) => {
  if (d.tabId < 0 || isOurs(d) || !SNIFF_TYPES.includes(d.type)) return;
  const c = U.classify(d.url, "", { xhr: d.type === "xmlhttprequest" });
  if (!c.type || c.segment) return;
  ready().then(() => addVideo(d.tabId, d.url, { type: c.type, frameId: d.frameId, source: "network", at: d.timeStamp, initiator: d.initiator || d.documentUrl }));
}, { urls: ["http://*/*", "https://*/*"] });

// Request headers are noted before anyone knows what the answer is. Forget them again for
// anything that turns out not to be media or a playlist (API calls, pages, data).
chrome.webRequest.onHeadersReceived.addListener((d) => {
  if (d.tabId < 0 || isOurs(d) || d.type !== "xmlhttprequest") return;
  const ct = ((d.responseHeaders || []).find((x) => x.name.toLowerCase() === "content-type") || {}).value || "";
  if (!/json|html|javascript|css|^image\/|^font\/|\bxml\b|\/xml/i.test(ct) || /mpegurl|dash/i.test(ct)) return;
  const c = U.classify(d.url, "", { xhr: true });
  if (c.type || c.segment) return;
  ready().then(() => {
    const rec = headers.byUrl[d.url];
    if (!rec) return;
    delete headers.byUrl[d.url];
    for (const [k, v] of Object.entries(headers.byOrigin)) if (v === rec || (v.ts === rec.ts && k === new URL(d.url).origin)) delete headers.byOrigin[k];
    dirtyHdr = true; schedule();
  });
}, { urls: ["http://*/*", "https://*/*"] }, ["responseHeaders"]);

chrome.webRequest.onHeadersReceived.addListener((d) => {
  if (d.tabId < 0 || isOurs(d) || !SNIFF_TYPES.includes(d.type)) return;
  if (d.statusCode && d.statusCode >= 400) return;
  const h = (n) => ((d.responseHeaders || []).find((x) => x.name.toLowerCase() === n) || {}).value || "";
  const ct = h("content-type");
  if (!/video\/|audio\/|mpegurl|dash\+xml/i.test(ct)) return;
  const c = U.classify(d.url, ct, { xhr: d.type === "xmlhttprequest" });
  if (!c.type || c.segment) return;
  let size = parseInt(h("content-length"), 10) || 0;
  const cr = h("content-range").match(/\/(\d+)$/);
  if (cr) size = parseInt(cr[1], 10) || size;
  ready().then(() => addVideo(d.tabId, d.url, { type: c.type, size, frameId: d.frameId, source: "network", at: d.timeStamp, initiator: d.initiator || d.documentUrl }));
}, { urls: ["http://*/*", "https://*/*"] }, ["responseHeaders"]);

// --- how the player asked for media, replayed on OUR requests for it. Only the
// headers that say which page asked: cookies, Authorization and any other
// sign-in header are never read into storage.
const HEADERS_TTL = 15 * 60 * 1000;
const REPLAY_ALLOW = [/^Sec-Fetch-/i, /^Origin$/i, /^Referer$/i];
function onSendHeaders(d) {
  try {
    if (d.tabId < 0 || isOurs(d) || !d.requestHeaders) return;
    if (!["xmlhttprequest", "media", "other"].includes(d.type)) return;
    const c = U.classify(d.url, "", { xhr: d.type === "xmlhttprequest" });
    // playlists without an extension are XHR too: keep XHR, drop obvious non-media
    if (!c.type && !c.segment && !(d.type === "xmlhttprequest" && !/\.(js|css|json|png|jpe?g|gif|webp|svg|woff2?|html?)(\?|$)/i.test(d.url))) return;
    const keep = d.requestHeaders
      .filter((x) => x.value && REPLAY_ALLOW.some((rx) => rx.test(x.name)))
      .map((x) => [x.name, x.value]);
    if (!keep.length) return;
    ready().then(() => {
      const rec = { h: keep, ts: Date.now() };
      headers.byUrl[d.url] = rec;
      headers.byOrigin[new URL(d.url).origin] = rec;
      // nothing older than the replay window stays behind
      for (const map of [headers.byUrl, headers.byOrigin]) for (const [k, v] of Object.entries(map)) if (rec.ts - v.ts > HEADERS_TTL) delete map[k];
      const keys = Object.keys(headers.byUrl);
      if (keys.length > 300) {
        keys.sort((a, b) => headers.byUrl[a].ts - headers.byUrl[b].ts).slice(0, keys.length - 250).forEach((k) => delete headers.byUrl[k]);
      }
      dirtyHdr = true; schedule();
    });
  } catch {}
}
try {
  chrome.webRequest.onSendHeaders.addListener(onSendHeaders, { urls: ["http://*/*", "https://*/*"] }, ["requestHeaders", "extraHeaders"]);
} catch {
  // Firefox has no "extraHeaders" (and needs none for Referer)
  chrome.webRequest.onSendHeaders.addListener(onSendHeaders, { urls: ["http://*/*", "https://*/*"] }, ["requestHeaders"]);
}
function findHeaders(url) {
  const now = Date.now();
  const fresh = (r) => r && now - r.ts < HEADERS_TTL;
  if (fresh(headers.byUrl[url])) return headers.byUrl[url].h;
  try {
    const dir = new URL(".", url).href;
    let best = null;
    for (const [k, v] of Object.entries(headers.byUrl)) if (fresh(v) && k.startsWith(dir) && (!best || v.ts > best.ts)) best = v;
    if (best) return best.h;
    // another page or path on the same origin: only what describes the request, never credentials
    const h = headers.byOrigin[new URL(url).origin];
    if (fresh(h)) return h.h.filter(([n]) => /^(referer|origin|sec-fetch-.*)$/i.test(n));
  } catch {}
  return null;
}

// ======================= tab lifecycle =======================
chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready();
  dropTab(tabId);
  busyTabs.delete(tabId);
  if (meta.armed[tabId]) { delete meta.armed[tabId]; touchMeta(); }
  await panelsGone((p) => p.hostTabId === tabId);
});
chrome.webNavigation.onCommitted.addListener(async (d) => {
  if (d.frameId !== 0 || d.documentLifecycle === "prerender") return;
  if ((d.url || "").startsWith(EXT_ORIGIN)) return;
  await ready();
  // Events from different APIs can arrive out of order: on a fast page the player's
  // first requests may already be listed. Those started after this commit; keep them.
  const before = tabs.get(d.tabId);
  const fresh = before ? Object.values(before.videos).filter((v) => v.source === "network" && v.reqAt >= d.timeStamp) : [];
  dropTab(d.tabId);
  if (fresh.length) {
    const e = tabEntry(d.tabId);
    for (const v of fresh) e.videos[v.url] = v;
    touchTab(d.tabId);
    badge(d.tabId);
  }
  // the page (and the panel iframe inside it) is gone
  await panelsGone((p) => p.hostTabId === d.tabId && !p.standalone);
});

// Sites that switch video without loading a new page. Nothing is removed (the new
// stream may already be listed): older items are marked and keep their own title.
const pageKey = (u) => {
  try {
    const x = new URL(u);
    for (const k of ["t", "time", "start", "ts"]) x.searchParams.delete(k); // players write the position here
    return x.pathname + "?" + x.searchParams;
  } catch { return u; }
};
chrome.webNavigation.onHistoryStateUpdated.addListener(async (d) => {
  if (d.frameId !== 0) return;
  await ready();
  const e = tabs.get(d.tabId);
  if (!e || !e.page.mainUrl || pageKey(d.url) === pageKey(e.page.mainUrl)) return;
  for (const v of Object.values(e.videos)) {
    if (v.reqAt >= d.timeStamp - 4000) continue; // fetched for the page being opened
    if (!v.stale) { v.title = v.title || e.page.title; v.pageUrl = e.page.url || e.page.mainUrl; }
    v.stale = true;
  }
  if (!e.page.url || e.page.url === e.page.mainUrl) e.page.url = d.url;
  e.page.mainUrl = d.url;
  delete e.frameEp;
  touchTab(d.tabId);
  // let the page update its title, then ask what is on it now
  setTimeout(() => chrome.tabs.sendMessage(d.tabId, { kind: "rescan" }).catch(() => {}), 1500);
});

// ======================= panels: tokens and registration =======================
function newToken() {
  const a = new Uint8Array(18);
  crypto.getRandomValues(a);
  return Array.from(a, (x) => x.toString(16).padStart(2, "0")).join("");
}
async function issueToken(targetTabId, standalone) {
  await ready();
  const now = Date.now();
  for (const [t, r] of Object.entries(meta.tokens)) if (now - r.ts > 120000) delete meta.tokens[t];
  const token = newToken();
  meta.tokens[token] = { targetTabId, standalone: !!standalone, ts: now };
  touchMeta();
  await flush();
  return token;
}
function senderIsPanel(sender) {
  return (sender.url || "").startsWith(EXT_ORIGIN + "/panel.html");
}
function panelOf(sender) {
  if (!senderIsPanel(sender)) return null;
  for (const [id, p] of Object.entries(meta.panels)) {
    if (sender.documentId && p.documentId) { if (p.documentId === sender.documentId) return { id, ...p }; continue; }
    if (sender.tab && p.hostTabId === sender.tab.id && p.frameId === sender.frameId) return { id, ...p };
  }
  return null;
}
async function panelHello(msg, sender) {
  await ready();
  // A registered panel document that reloaded (same tab, same frame).
  if (msg.resume && meta.panels[msg.resume] && sender.tab && senderIsPanel(sender)) {
    const p = meta.panels[msg.resume];
    if (p.hostTabId === sender.tab.id && p.frameId === sender.frameId) {
      p.documentId = sender.documentId || null;
      touchMeta();
      await flush();
      return { ok: true, panelId: msg.resume, tabId: p.targetTabId, standalone: p.standalone };
    }
  }
  const rec = meta.tokens[msg.token || ""];
  if (!rec || !senderIsPanel(sender) || !sender.tab) return { ok: false, error: "This panel must be opened from the FetchAll toolbar button." };
  delete meta.tokens[msg.token];
  if (!rec.standalone && rec.targetTabId !== sender.tab.id) return { ok: false, error: "token/tab mismatch" };
  if (rec.standalone && sender.frameId !== 0) return { ok: false, error: "standalone panel must be a tab" };
  // one registration per frame
  for (const [id, p] of Object.entries(meta.panels)) if (p.hostTabId === sender.tab.id && p.frameId === sender.frameId) delete meta.panels[id];
  const panelId = U.newId("p");
  meta.panels[panelId] = {
    targetTabId: rec.targetTabId, hostTabId: sender.tab.id, frameId: sender.frameId,
    documentId: sender.documentId || null, standalone: rec.standalone, ts: Date.now()
  };
  const firstLook = !meta.armed[rec.targetTabId];
  meta.armed[rec.targetTabId] = true;
  touchMeta();
  await flush();
  sweepOwners();
  if (firstLook && prefs.clickToScan) chrome.tabs.sendMessage(rec.targetTabId, { kind: "rescan" }).catch(() => {});
  return { ok: true, panelId, tabId: rec.targetTabId, standalone: rec.standalone, extId: EXT_ID };
}
// Panels that died: release their queue items and header rules.
async function panelsGone(pred) {
  const dead = Object.entries(meta.panels).filter(([, p]) => pred(p)).map(([id]) => id);
  if (!dead.length) return;
  for (const id of dead) delete meta.panels[id];
  touchMeta();
  for (const [jobId, j] of Object.entries(meta.dnr_jobs)) if (dead.includes(j.panelId)) await releaseRules(jobId);
  await releaseOwners(dead);
}
async function sweepOwners() {
  // owners whose tab no longer exists
  const alive = new Set();
  try { for (const t of await chrome.tabs.query({})) alive.add(t.id); } catch { return; }
  await panelsGone((p) => !alive.has(p.hostTabId));
}

// ======================= header replay rules (DNR, per job) =======================
function dirFilter(url) {
  try { return "|" + new URL(".", url).href + "*"; } catch { return null; }
}
async function armRules(jobId, panelId, urls, pageUrl) {
  await ready();
  const job = meta.dnr_jobs[jobId] || (meta.dnr_jobs[jobId] = { ids: [], filters: [], panelId, ts: Date.now() });
  const add = [];
  const armed = new Set();
  for (const url of (urls || []).slice(0, 24)) {
    const filter = dirFilter(url);
    if (!filter || job.filters.includes(filter)) continue;
    const cap = findHeaders(url) || [];
    const set = [];
    for (const [name, value] of cap) {
      if (REPLAY_ALLOW.some((rx) => rx.test(name)) && !set.some((h) => h.header.toLowerCase() === name.toLowerCase())) {
        set.push({ operation: "set", header: name, value });
      }
    }
    if (!set.some((h) => /^referer$/i.test(h.header)) && U.isHttp(pageUrl)) {
      // like the browser's default policy: a third-party host learns the origin, not the page address
      let value = pageUrl;
      try { const page = new URL(pageUrl).origin; if (new URL(url).origin !== page) value = page + "/"; } catch {}
      set.push({ operation: "set", header: "Referer", value });
    }
    if (!set.length) continue;
    set.forEach((h) => armed.add(h.header));
    add.push({
      id: ++meta.rule_seq,
      priority: 2,
      action: { type: "modifyHeaders", requestHeaders: set },
      // initiatorDomains: only requests made by this extension are touched,
      // never the user's normal browsing of that site.
      // (Chrome: the extension id; Firefox: the per-install moz-extension uuid)
      condition: { urlFilter: filter, initiatorDomains: [EXT_HOST], resourceTypes: ["xmlhttprequest", "media", "other"] }
    });
    job.filters.push(filter);
  }
  touchMeta();
  if (!add.length) return { ok: true, headers: [], rules: job.ids.length };
  const slim = (rules, rx) => rules.map((r) => ({ ...r, action: { ...r.action, requestHeaders: r.action.requestHeaders.filter((h) => rx.test(h.header)) } })).filter((r) => r.action.requestHeaders.length);
  for (const variant of [add, slim(add, /^(referer|origin)$/i)]) {
    try {
      await chrome.declarativeNetRequest.updateSessionRules({ addRules: variant });
      job.ids.push(...variant.map((r) => r.id));
      await flush();
      return { ok: true, headers: [...new Set(variant.flatMap((r) => r.action.requestHeaders.map((h) => h.header)))], rules: job.ids.length };
    } catch (e) { /* try slimmer */ }
  }
  return { ok: false, error: "browser rejected header rules" };
}
async function releaseRules(jobId) {
  const job = meta.dnr_jobs[jobId];
  delete meta.dnr_jobs[jobId];
  touchMeta();
  if (job && job.ids.length) {
    try { await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: job.ids }); } catch {}
  }
}
// Rules nobody owns any more (worker restarted after a crash, etc.)
async function sweepRules() {
  await ready();
  try {
    const owned = new Set(Object.values(meta.dnr_jobs).flatMap((j) => j.ids));
    const stale = (await chrome.declarativeNetRequest.getSessionRules()).map((r) => r.id).filter((id) => !owned.has(id));
    if (stale.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: stale });
  } catch {}
}

// ======================= library: single writer =======================
let libChain = Promise.resolve();
function withLib(fn) {
  const run = libChain.then(async () => {
    const o = await chrome.storage.local.get([K.queue, K.history, K.settings]);
    const lib = {
      stripTokens: !!(o[K.settings] && o[K.settings].stripTokens),
      queue: Array.isArray(o[K.queue]) ? o[K.queue] : [],
      history: Array.isArray(o[K.history]) ? o[K.history] : [],
      dirty: false
    };
    const out = await fn(lib);
    if (lib.dirty) {
      await chrome.storage.local.set({ [K.queue]: capQueue(lib.queue), [K.history]: lib.history.slice(0, HIST_CAP) });
    }
    return out;
  });
  libChain = run.catch(() => {});
  return run;
}
function capQueue(q) {
  if (q.length <= QUEUE_CAP) return q;
  // drop finished first, then failed, oldest first; never active or queued work
  const out = q.slice();
  for (const st of ["done", "error"]) {
    for (let i = 0; i < out.length && out.length > QUEUE_CAP; ) {
      if (out[i].status === st) out.splice(i, 1); else i++;
    }
  }
  return out;
}
async function isPrivateTab(tabId) {
  try { return !!(await chrome.tabs.get(tabId)).incognito; } catch { return false; }
}
function addHistory(lib, entry) {
  const h = U.sanitizeHistory({ ...entry, id: U.newId("h"), date: Date.now() });
  if (!h) return null;
  if (lib.stripTokens) for (const k of ["url", "masterUrl", "pageUrl"]) h[k] = U.stripTokens(h[k]);
  lib.history.unshift(h);
  lib.dirty = true;
  return h;
}
const liveOwner = (it) => it.owner && (it.owner.panelId === "browser" || meta.panels[it.owner.panelId]);

async function releaseOwners(deadPanelIds) {
  const watch = [];
  await withLib((lib) => {
    for (const it of lib.queue) {
      if (it.status !== "downloading" || !it.owner || !deadPanelIds.includes(it.owner.panelId)) continue;
      if (Number.isInteger(it.downloadId)) { it.owner = { panelId: "browser", tabId: -1 }; watch.push(it.downloadId); }
      else { it.status = "queued"; it.owner = null; it.interrupted = true; }
      lib.dirty = true;
    }
  });
  for (const id of watch) checkDownload(id);
}
// Downloads that outlived their panel: finish them when the browser does.
async function checkDownload(id) {
  let item = null;
  try { [item] = await chrome.downloads.search({ id }); } catch {}
  if (!item || item.state === "in_progress") return;
  await withLib((lib) => {
    // only downloads whose panel is gone; a live panel finishes its own items
    const it = lib.queue.find((x) => x.downloadId === id && x.status === "downloading" && x.owner && x.owner.panelId === "browser");
    if (!it) return;
    const ok = item.state === "complete";
    it.status = ok ? "done" : "error";
    it.error = ok ? "" : "download " + String(item.error || "interrupted").toLowerCase();
    it.owner = null;
    it.result = { outName: item.filename || "", size: item.fileSize || item.bytesReceived || 0, via: "browser download", notes: [] };
    addHistory(lib, { ...it, url: it.mediaUrl, masterUrl: it.masterUrl, pageUrl: it.pageUrl, filename: it.filename, type: it.type, host: it.host, size: it.result.size, via: "browser download", status: it.status, error: it.error, downloadId: id });
    lib.dirty = true;
  });
}
chrome.downloads.onChanged.addListener((d) => { if (d.state && d.state.current !== "in_progress") checkDownload(d.id); });

// progress lives in storage.session (cheap, not on disk, not in the queue)
let progress = null, progressTimer = null;
async function setProgress(id, p) {
  if (!progress) { try { progress = (await ss.get(K.progress))[K.progress] || {}; } catch { progress = {}; } }
  if (p) progress[id] = { done: +p.done || 0, total: +p.total || 0, note: String(p.note || "").slice(0, 200), bytes: +p.bytes || 0, ts: Date.now() };
  else delete progress[id];
  if (!progressTimer) progressTimer = setTimeout(() => { progressTimer = null; ss.set({ [K.progress]: progress }).catch(() => {}); }, 400);
}

const Q = {
  async add(msg, panel) {
    const added = [], dup = [];
    const secret = await isPrivateTab(panel ? panel.targetTabId : msg.tabId);
    await withLib((lib) => {
      for (const raw of (msg.items || []).slice(0, 500)) {
        const it = U.sanitizeQueueItem(raw, false);
        if (!it) continue;
        const ex = lib.queue.find((x) => x.mediaUrl === it.mediaUrl && x.status !== "done");
        if (ex) { dup.push(ex.id); continue; }
        it.tabId = panel ? panel.targetTabId : (Number.isInteger(msg.tabId) ? msg.tabId : null);
        if (msg.autostart && Number.isInteger(it.tabId)) it.autostart = it.tabId;
        it.private = secret;
        lib.queue.push(it);
        added.push(it.id);
        lib.dirty = true;
      }
    });
    return { ok: true, added, dup };
  },
  // Atomic: an item is handed to exactly one panel.
  async claim(msg, panel) {
    const claimed = [];
    await withLib((lib) => {
      for (const it of lib.queue) {
        if (msg.ids && !msg.ids.includes(it.id)) continue;
        if (Array.isArray(msg.skip) && msg.skip.includes(it.id)) continue; // already tried in this batch
        if (msg.autostartOnly && it.autostart !== panel.targetTabId) continue;
        if (it.hold) continue; // paused by the user
        const free = it.status === "queued" || it.status === "error" || (it.status === "downloading" && !liveOwner(it));
        if (!free) continue;
        if (!msg.ids && !msg.autostartOnly && it.status === "error" && !msg.includeErrors) continue;
        it.status = "downloading";
        it.owner = { panelId: panel.id, tabId: panel.hostTabId };
        it.autostart = null; it.interrupted = false; it.error = ""; it.downloadId = null; it.result = null;
        claimed.push({ ...it });
        lib.dirty = true;
        if (msg.max && claimed.length >= msg.max) break;
      }
    });
    return { ok: true, items: claimed };
  },
  async progress(msg, panel) {
    let ok = false;
    // only touch the queue (disk) when a download id appears
    if (Number.isInteger(msg.downloadId)) {
      await withLib((lib) => {
        const it = lib.queue.find((x) => x.id === msg.id && x.owner && x.owner.panelId === panel.id);
        if (it) { it.downloadId = msg.downloadId; lib.dirty = true; ok = true; }
      });
    } else ok = true;
    await setProgress(msg.id, msg.progress);
    return { ok };
  },
  async finish(msg, panel) {
    let entry = null;
    await withLib((lib) => {
      const it = lib.queue.find((x) => x.id === msg.id);
      if (!it || !it.owner || it.owner.panelId !== panel.id) return;
      it.owner = null;
      if (msg.cancelled) { it.status = "queued"; it.interrupted = true; lib.dirty = true; return; }
      it.status = msg.ok ? "done" : "error";
      it.error = msg.ok ? "" : String(msg.error || "failed").slice(0, 200);
      it.downloadId = Number.isInteger(msg.downloadId) ? msg.downloadId : null;
      const r = msg.result || {};
      it.result = { outName: String(r.outName || "").slice(0, 300), size: +r.size || 0, via: String(r.via || "").slice(0, 60), notes: (r.notes || []).slice(0, 6).map((n) => String(n).slice(0, 300)), partial: !!r.partial, checked: String(r.checked || "").slice(0, 200) };
      if (r.duration && !it.duration) it.duration = +r.duration || 0;
      // private windows: no history; a finished item leaves the queue, a failed one stays so it is not lost unseen
      if (it.private) { if (msg.ok) lib.queue.splice(lib.queue.indexOf(it), 1); lib.dirty = true; entry = {}; return; }
      entry = addHistory(lib, {
        partial: it.result.partial,
        ...it, url: it.mediaUrl, masterUrl: it.masterUrl, pageUrl: it.pageUrl, filename: it.result.outName || it.filename,
        type: it.type, host: it.host, size: it.result.size, via: it.result.via, notes: it.result.notes,
        status: it.status, error: it.error, downloadId: it.downloadId
      });
      lib.dirty = true;
    });
    await setProgress(msg.id, null);
    return { ok: !!entry || !!msg.cancelled, history: entry };
  },
  async update(msg) {
    let ok = false;
    await withLib((lib) => {
      const it = lib.queue.find((x) => x.id === msg.id);
      if (!it || !msg.patch) return;
      if (typeof msg.patch.filename === "string") it.filename = U.safeName(U.stripMediaExt(msg.patch.filename));
      if (typeof msg.patch.hold === "boolean") { it.hold = msg.patch.hold; if (it.hold) it.autostart = null; }
      lib.dirty = ok = true;
    });
    return { ok };
  },
  // where in line: "top" (do next), "up" or "down"
  async move(msg) {
    await withLib((lib) => {
      const at = lib.queue.findIndex((x) => x.id === msg.id);
      if (at < 0) return;
      const to = msg.to === "top" ? 0 : msg.to === "down" ? Math.min(lib.queue.length - 1, at + 1) : Math.max(0, at - 1);
      lib.queue.splice(to, 0, ...lib.queue.splice(at, 1));
      lib.dirty = true;
    });
    return { ok: true };
  },
  // put removed items back (Undo)
  async restore(msg) {
    await withLib((lib) => {
      for (const raw of (msg.items || []).slice(0, 500)) {
        const it = U.sanitizeQueueItem(raw, true);
        if (!it || lib.queue.some((x) => x.id === it.id)) continue;
        it.status = it.status === "downloading" ? "queued" : it.status; it.owner = null; it.autostart = null;
        lib.queue.splice(Math.min(lib.queue.length, Number.isInteger(raw.at) ? raw.at : lib.queue.length), 0, it);
        lib.dirty = true;
      }
    });
    return { ok: true };
  },
  async remove(msg) {
    await withLib((lib) => {
      const n = lib.queue.length;
      lib.queue = lib.queue.filter((x) => !(msg.ids || []).includes(x.id) || (x.status === "downloading" && liveOwner(x)));
      lib.dirty = lib.queue.length !== n;
    });
    return { ok: true };
  },
  async clear(msg) {
    await withLib((lib) => {
      lib.queue = lib.queue.filter((x) => (msg.which === "all" ? x.status === "downloading" && liveOwner(x) : x.status !== "done"));
      lib.dirty = true;
    });
    return { ok: true };
  },
  async retry(msg) {
    await withLib((lib) => {
      for (const it of lib.queue) {
        if ((msg.ids || []).includes(it.id) && (it.status === "error" || it.status === "done")) {
          it.status = "queued"; it.error = ""; it.result = null; it.downloadId = null; lib.dirty = true;
        }
      }
    });
    return { ok: true };
  }
};
const HIST = {
  async add(msg, panel) {
    let h = null;
    if (await isPrivateTab(panel.targetTabId)) return { ok: true, entry: null };
    await withLib((lib) => { h = addHistory(lib, msg.entry || {}); });
    return { ok: !!h, entry: h };
  },
  async remove(msg) {
    await withLib((lib) => { lib.history = lib.history.filter((h) => !(msg.ids || []).includes(h.id)); lib.dirty = true; });
    return { ok: true };
  },
  async clear() {
    await withLib((lib) => { lib.history = []; lib.dirty = true; });
    return { ok: true };
  },
  async label(msg) {
    await withLib((lib) => {
      const h = lib.history.find((x) => x.id === msg.id);
      if (!h) return;
      h.labels = (Array.isArray(msg.labels) ? msg.labels : []).slice(0, 10).map((t) => String(t).slice(0, 30).trim()).filter(Boolean);
      lib.dirty = true;
    });
    return { ok: true };
  },
  async restore(msg) {
    await withLib((lib) => {
      for (const raw of (msg.items || []).slice(0, HIST_CAP)) {
        const h = U.sanitizeHistory(raw);
        if (h && !lib.history.some((x) => x.id === h.id)) { lib.history.push(h); lib.dirty = true; }
      }
      lib.history.sort((a, b) => b.date - a.date);
    });
    return { ok: true };
  },
  // the SHA-256 of the saved file, worked out when the user picks it
  async hash(msg) {
    await withLib((lib) => {
      const h = lib.history.find((x) => x.id === msg.id);
      if (!h || !/^[0-9a-f]{64}$/.test(msg.sha256 || "")) return;
      h.sha256 = msg.sha256;
      lib.dirty = true;
    });
    return { ok: true };
  },
  // queue a history entry again with its real type (not forced to hls)
  async requeue(msg, panel) {
    let item = null;
    await withLib((lib) => {
      const h = lib.history.find((x) => x.id === msg.id);
      if (!h) return;
      const it = U.sanitizeQueueItem({ ...h, mediaUrl: h.url, url: h.masterUrl || h.url }, false);
      if (!it || lib.queue.some((x) => x.mediaUrl === it.mediaUrl && x.status !== "done")) return;
      it.tabId = panel.targetTabId;
      lib.queue.push(it);
      item = it;
      lib.dirty = true;
    });
    return { ok: !!item, item };
  }
};
async function exportLibrary() {
  const o = await chrome.storage.local.get([K.queue, K.history]);
  return {
    app: "FetchAll", version: 3, exportedAt: Date.now(),
    // an exported file gets shared: signed addresses lose their access tokens
    queue: (o[K.queue] || []).map((x) => U.sanitizeQueueItem(x, false)).filter(Boolean).map(U.stripRecord),
    history: (o[K.history] || []).map(U.sanitizeHistory).filter(Boolean).map(U.stripRecord)
  };
}
async function importLibrary(data) {
  if (!data || typeof data !== "object" || data.app !== "FetchAll") return { ok: false, error: "not a FetchAll library file" };
  let q = 0, h = 0;
  await withLib((lib) => {
    for (const raw of (Array.isArray(data.queue) ? data.queue : []).slice(0, QUEUE_CAP)) {
      const it = U.sanitizeQueueItem(raw, false);
      if (!it || lib.queue.some((x) => x.mediaUrl === it.mediaUrl)) continue;
      lib.queue.push(it); q++;
    }
    for (const raw of (Array.isArray(data.history) ? data.history : []).slice(0, HIST_CAP)) {
      const e = U.sanitizeHistory(U.cleanOldName(raw));
      if (!e || lib.history.some((x) => x.id === e.id)) continue;
      lib.history.push(e); h++;
    }
    lib.history.sort((a, b) => b.date - a.date);
    lib.dirty = true;
  });
  return { ok: true, queue: q, history: h };
}

// One-time migration of 2.x records + recovery after a browser restart.
async function migrate(startup) {
  await withLib(async (lib) => {
    const o = await chrome.storage.local.get(["fetchall_schema", "fetchall_autostart", "fetchall_batchRunning"]);
    if (o.fetchall_schema !== 4) {
      lib.queue = lib.queue.map((x) => U.sanitizeQueueItem({ ...x, filename: x.filename }, true)).filter(Boolean);
      // 4: history keeps file names only, never local folders
      lib.history = lib.history.map((h) => U.sanitizeHistory(U.cleanOldName(h))).filter(Boolean);
      await chrome.storage.local.set({ fetchall_schema: 4 });
      await chrome.storage.local.remove(["fetchall_autostart", "fetchall_batchRunning"]);
      lib.dirty = true;
    }
    if (startup) {
      // what a private window left unfinished does not outlive the browser
      if (lib.queue.some((i) => i.private)) { lib.queue = lib.queue.filter((i) => !i.private); lib.dirty = true; }
      for (const it of lib.queue) {
        if (it.status === "downloading") { it.status = "queued"; it.owner = null; it.interrupted = true; lib.dirty = true; }
      }
    }
  });
}

// ======================= fetch text (playlists) =======================
const TEXT_LIMIT = 8_000_000;
// The body, or null once it grows past the limit (then the connection is dropped).
async function boundedText(r) {
  if (+r.headers.get("content-length") > TEXT_LIMIT) return null;
  if (!r.body) return (await r.text()).slice(0, TEXT_LIMIT);
  const reader = r.body.getReader(), decoder = new TextDecoder();
  let text = "", bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    bytes += value.length;
    if (bytes > TEXT_LIMIT) { reader.cancel().catch(() => {}); return null; }
    text += decoder.decode(value, { stream: true });
  }
}
// auto: a look the user did not click for. The address comes from the page either way.
async function fetchText(url, pageUrl, auto) {
  if (!U.isHttp(url)) return { ok: false, error: "bad url" };
  if (U.leaksInward(url, pageUrl)) return { ok: false, refused: true, error: "refused: a public page pointed at an address on this computer or local network" };
  const base = { referrer: U.isHttp(pageUrl) ? pageUrl : undefined, referrerPolicy: "strict-origin-when-cross-origin", cache: "no-store" };
  // cookies only for the site the page itself belongs to, and only on a click
  const mayRetry = !auto && U.sameSite(url, pageUrl);
  let r;
  try { r = await fetch(url, { ...base, credentials: "omit" }); }
  catch (e) {
    if (!mayRetry) return { ok: false, error: String(e && e.message || e) };
    try { r = await fetch(url, { ...base, credentials: "include" }); } catch { return { ok: false, error: String(e && e.message || e) }; }
  }
  if (mayRetry && (r.status === 401 || r.status === 403)) {
    try { const r2 = await fetch(url, { ...base, credentials: "include" }); if (r2.ok || r2.status !== r.status) r = r2; } catch {}
  }
  if (!r.ok) return { ok: false, status: r.status, error: "HTTP " + r.status };
  const text = await boundedText(r);
  if (text === null) return { ok: false, error: "response too large for a playlist" };
  return { ok: true, text, finalUrl: r.url || url, contentType: r.headers.get("content-type") || "" };
}

// ======================= page files + page saving =======================
// [extras] file collection lives in page/collect.js and extras-bg.js
function extFromMime(m) {
  return ({ "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/svg+xml": "svg", "image/avif": "avif" })[String(m).toLowerCase()] || "";
}
async function downloadFiles(items, sub) {
  const s = U.sanitizeSettings((await chrome.storage.local.get(K.settings))[K.settings]);
  const folder = [s.saveFolder, U.safeFolder(sub || "")].filter(Boolean).join("/");
  const ids = [], errors = [];
  const used = new Set();
  for (const it of (items || []).slice(0, 1000)) {
    const url = String(it.url || "");
    if (!/^(https?:|data:image\/)/i.test(url)) continue;
    let ext = U.pathExt(url);
    let stem = U.safeName(String(it.name || "").replace(/\.[a-z0-9]{1,5}$/i, "") || "file", 120);
    if (url.startsWith("data:")) ext = extFromMime(url.slice(5, url.indexOf(";"))) || "bin";
    let name = stem + (ext ? "." + ext : "");
    for (let k = 2; used.has(name.toLowerCase()); k++) name = stem + " (" + k + ")" + (ext ? "." + ext : "");
    used.add(name.toLowerCase());
    try {
      const to = folder ? folder + "/" + name : name;
      if ((await FA.folder.state()).access === "granted") {
        const r = await fetch(url, { credentials: "omit", cache: "no-store" }).catch(() => null);
        if (r && r.ok && r.body && (await FA.folder.save(to, r.body))) { ids.push(-1); continue; }
      }
      ids.push(await chrome.downloads.download({ url, filename: to, conflictAction: "uniquify", saveAs: false }));
    } catch (e) { errors.push(name + ": " + String(e.message || e).slice(0, 80)); }
  }
  return { ok: true, ids, errors };
}
// A "picture" saved from the right-click menu that is really something else gets a warning.
async function checkImage(url, name, pageUrl) {
  if (!U.isHttp(url) || U.leaksInward(url, pageUrl)) return;
  try {
    const r = await fetch(url, { credentials: "omit", headers: { Range: "bytes=0-1023" }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return;
    const reader = r.body.getReader();
    const { value } = await reader.read();
    reader.cancel().catch(() => {});
    const head = (value || new Uint8Array()).subarray(0, 1024);
    const why = self.FA.formats.mismatch(name, head);
    if (why) notify("FetchAll", `Check the saved file ${name}: it ${why}.`);
  } catch {}
}
async function savePage(tabId) {
  if (!chrome.pageCapture) return { ok: false, error: "page saving is not supported in this browser" };
  let tab;
  try { tab = await chrome.tabs.get(tabId); } catch { return { ok: false, error: "tab not found" }; }
  if (!U.isHttp(tab.url || "")) return { ok: false, error: "only web pages can be saved" };
  try {
    // the browser backs the capture with a temporary file that is sometimes gone before we read it
    let blob = null, bytes = null;
    for (let attempt = 1; !bytes; attempt++) {
      try {
        blob = await chrome.pageCapture.saveAsMHTML({ tabId });
        if (!blob) return { ok: false, error: "the browser refused to capture this page" };
        if (blob.size > 200_000_000) return { ok: false, error: "page too large to save (" + U.fmtSize(blob.size) + ")" };
        bytes = new Uint8Array(await blob.arrayBuffer());
      } catch (e) {
        if (attempt >= 3) throw e;
        await new Promise((r) => setTimeout(r, 300 * attempt));
      }
    }
    const url = "data:multipart/related;base64," + U.bytesToB64(bytes);
    const s = U.sanitizeSettings((await chrome.storage.local.get(K.settings))[K.settings]);
    const stem = U.applyTemplate(s.template, { title: U.cleanTitle(tab.title || U.hostOf(tab.url)), host: U.hostOf(tab.url), date: new Date().toISOString().slice(0, 10) });
    const filename = U.savePath(s.saveFolder, stem, "mhtml");
    const inFolder = await FA.folder.save(filename, new Blob([bytes], { type: "multipart/related" }));
    const id = inFolder ? null : await chrome.downloads.download({ url, filename, conflictAction: "uniquify", saveAs: false });
    // a private window leaves no history, as everywhere else
    if (!tab.incognito) await withLib((lib) => addHistory(lib, { url: tab.url, pageUrl: tab.url, filename, type: "file", host: U.hostOf(tab.url), size: bytes.length, via: "page (MHTML)", status: "done", downloadId: id }));
    return { ok: true, downloadId: id, filename, size: bytes.length };
  } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 160) }; }
}

// ======================= panel show / toggle =======================
async function sendPanel(tabId, mode) {
  const msg = { kind: "panel", mode };
  // an open panel (embedded or standalone) switches view, e.g. to "files"
  const tell = () => { if (mode !== "toggle") chrome.runtime.sendMessage({ kind: "panel-mode", tabId, mode }).catch(() => {}); };
  try { const r = await chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }); if (r && r.ok) return tell(); } catch {}
  try {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ["lib/title.js", "content.js"] });
    const r = await chrome.tabs.sendMessage(tabId, msg, { frameId: 0 });
    if (r && r.ok) return tell();
  } catch {}
  await openStandalone(tabId, mode);
}
async function openStandalone(targetTabId, mode) {
  const token = await issueToken(targetTabId, true);
  let index;
  try { index = (await chrome.tabs.get(targetTabId)).index + 1; } catch {}
  await chrome.tabs.create({ url: chrome.runtime.getURL("panel.html") + "?standalone=1#t=" + token + "&m=" + encodeURIComponent(mode || "show"), index });
}
// the folder picker cannot open inside the framed panel, so it has a small window of its own
async function openFolderPage() {
  const url = chrome.runtime.getURL("folder.html");
  const [open] = (await chrome.tabs.query({}).catch(() => [])).filter((t) => t.url === url);
  if (open) {
    await chrome.tabs.update(open.id, { active: true }).catch(() => {});
    if (chrome.windows) await chrome.windows.update(open.windowId, { focused: true }).catch(() => {});
    return;
  }
  if (chrome.windows) await chrome.windows.create({ url, type: "popup", width: 560, height: 520 });
  else await chrome.tabs.create({ url });
}
chrome.action.onClicked.addListener((tab) => { if (tab && tab.id >= 0) sendPanel(tab.id, "toggle"); });
if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener(async (cmd, tab) => {
    if (cmd !== "toggle-panel" && cmd !== "save-main") return;
    if (!tab) { try { [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }); } catch {} }
    if (!tab || tab.id < 0) return;
    if (cmd === "save-main") saveMain(tab.id);
    else sendPanel(tab.id, "toggle");
  });
}

// ======================= context menus =======================
let noteSeq = 0;
function notify(title, message) {
  try {
    const p = chrome.notifications.create("fa-" + Date.now() + "-" + ++noteSeq, { type: "basic", iconUrl: "icons/icon48.png", title, message: String(message).slice(0, 250) });
    if (p && p.catch) p.catch(() => {});
  } catch {}
}
function setupMenus() {
  chrome.contextMenus.removeAll(() => {
    const mk = (o) => { try { chrome.contextMenus.create(o, () => void chrome.runtime.lastError); } catch {} };
    mk({ id: "fa-dl", title: "Download with FetchAll", contexts: ["video", "audio", "link"] });
    mk({ id: "fa-queue", title: "Add to FetchAll queue", contexts: ["video", "audio", "link"] });
    mk({ id: "fa-img", title: "Save image with FetchAll", contexts: ["image"] });
    mk({ id: "fa-queue-page", title: "Queue all videos on this page", contexts: ["page", "video"] });
    mk({ id: "fa-files", title: "Images, files and links on this page", contexts: ["page"] });
    mk({ id: "fa-seltext", title: "Save the selected text with FetchAll", contexts: ["selection"] });
    if (chrome.pageCapture) mk({ id: "fa-savepage", title: "Save this page as one file (MHTML)", contexts: ["page"] });
    self.FA.extrasBg.setupMenus(); // [extras]
  });
}
chrome.runtime.onInstalled.addListener((d) => {
  setupMenus(); migrate(false);
  if (d.reason === "install") chrome.tabs.create({ url: chrome.runtime.getURL("welcome.html") }).catch(() => {});
});
chrome.runtime.onStartup.addListener(async () => {
  setupMenus(); sweepRules();
  await migrate(true);
  await ready();
  // "clear at next start": closing the browser gives no reliable moment
  if (prefs.clearOnStart) {
    await HIST.clear();
    await Q.clear({ which: "done" });
    await chrome.storage.local.remove(["fetchall_log"]);
  }
});
// ---------- one key: save the main video the usual way ----------
// the selected text as a .txt file, with where it came from
async function saveSelection(tab, info) {
  let text = "";
  // the content script keeps the line breaks the menu's own copy loses
  try { text = ((await chrome.tabs.sendMessage(tab.id, { kind: "fa-player", op: "selection" }, { frameId: info.frameId || 0 })) || {}).text || ""; } catch {}
  text = (text || info.selectionText || "").slice(0, 400000);
  if (!text.trim()) return;
  const body = text + "\n\n" + U.stripTokens(info.pageUrl || tab.url || "") + "\n";
  const url = typeof URL.createObjectURL === "function" ? URL.createObjectURL(new Blob([body], { type: "text/plain;charset=utf-8" })) : "data:text/plain;charset=utf-8," + encodeURIComponent(body);
  const folder = U.safeFolder(prefs.saveFolder);
  const noteName = (folder ? folder + "/" : "") + U.safeName((tab.title || "page") + " selection", 120) + ".txt";
  if (await FA.folder.save(noteName, new Blob([body], { type: "text/plain;charset=utf-8" }))) return;
  try { await chrome.downloads.download({ url, filename: noteName, saveAs: false, conflictAction: "uniquify" }); }
  catch (e) { notify("FetchAll", "The selection was not saved: " + e.message); }
}
async function saveMain(tabId) {
  await ready();
  const e = tabs.get(tabId);
  const live = e && !offReason(tabId) ? visibleVideos(e).filter((v) => !v.stale) : [];
  // a short clip looks like an advert, but when it is all there is, it is the video
  const real = live.filter((v) => !W.looksLikeAd(v)), vids = real.length ? real : live;
  const score = (v) => (v.childUrls && v.childUrls.length ? 4 : v.type === "hls" || v.type === "dash" ? 3 : 1);
  const v = vids.sort((a, b) => score(b) - score(a) || (b.duration || 0) - (a.duration || 0) || (b.size || 0) - (a.size || 0))[0];
  if (!v) {
    const off = offReason(tabId);
    notify("FetchAll", off === "click" ? "Click-to-scan is on: open the FetchAll panel on this page, reload it, then try again." : off ? "FetchAll is switched off for this site (see Settings in the panel)." : "No video found on this page yet. Press Play, then try again.");
    return sendPanel(tabId, "show");
  }
  await Q.add({ items: [{ mediaUrl: v.url, type: v.type, pageUrl: v.pageUrl || (e.frames && e.frames[v.frameId]) || e.page.url, filename: v.title || e.page.title || U.nameFromUrl(v.url), duration: v.duration, poster: v.poster, frameId: v.frameId }], tabId, autostart: true }, null);
  return sendPanel(tabId, "show");
}

// ---------- address bar: type "fa", space, paste a link ----------
if (chrome.omnibox) {
  chrome.omnibox.onInputEntered.addListener(async (text) => {
    const url = String(text).trim();
    let tab = null;
    try { [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }); } catch {}
    if (!U.isHttp(url)) return notify("FetchAll", "Type a full link starting with http after fa.");
    await ready();
    // the same look as the right-click menu: a web page is not a download
    const p = await probeLink(url);
    if (!p.type) return notify("FetchAll", p.html ? "That link is a web page, not a media file. Open it and use FetchAll there." : "Could not tell what that link is.");
    await Q.add({ items: [{ mediaUrl: url, type: p.type, filename: U.nameFromUrl(url) }], tabId: tab ? tab.id : null }, null);
    if (tab) sendPanel(tab.id, "queue");
  });
}

// ---------- podcast feeds the user chose to follow ----------
const FEEDS = "fetchall_feeds";
const FEED_BATCH = 20;
// A check takes minutes while the panel can follow and unfollow: each result is
// merged into the list as it is now, never written over it.
async function updateFeed(url, change) {
  const list = (await chrome.storage.local.get(FEEDS))[FEEDS] || [];
  const f = list.find((x) => x.url === url);
  if (!f) return null;
  change(f);
  await chrome.storage.local.set({ [FEEDS]: list });
  return f;
}
let checking = null;
function checkFeeds() {
  return checking || (checking = checkAllFeeds().finally(() => { checking = null; }));
}
async function checkAllFeeds() {
  const list = (await chrome.storage.local.get(FEEDS))[FEEDS] || [];
  for (const { url } of list.slice(0, W.FEED_CAP)) {
    let body = null, why = "";
    try {
      const r = await fetch(url, { credentials: "omit", signal: AbortSignal.timeout(20000) });
      body = r.ok ? await boundedText(r) : null;
      if (!body) why = r.ok ? "the feed is empty or too large" : "the server answered " + r.status;
    } catch (e) { why = String((e && e.message) || e).slice(0, 80); }
    const items = body ? W.feedItems(body).filter((i) => U.isHttp(i.url) && !U.leaksInward(i.url, url)) : [];
    if (body && !items.length && !/<(rss|feed|channel)[\s>]/i.test(body)) why = "this address no longer holds a feed";
    let fresh = [];
    const f = await updateFeed(url, (f) => {
      f.checked = Date.now();
      f.error = why;
      f.fails = why ? (f.fails || 0) + 1 : 0;
      const unseen = items.filter((i) => !(f.seen || []).includes(U.stripTokens(i.url)));
      // a few at a time; the rest stay unseen and come with the next check
      fresh = unseen.slice(0, FEED_BATCH);
      f.waiting = unseen.length - fresh.length;
      f.seen = [...new Set(fresh.map((i) => U.stripTokens(i.url)).concat(f.seen || []))].slice(0, 600);
    });
    if (!f) continue;
    if (f.fails === 3) notify("FetchAll", `The feed ${f.title} could not be read three times in a row: ${f.error}.`);
    if (!fresh.length) continue;
    if (f.queue) await Q.add({ items: fresh.map((i) => ({ mediaUrl: i.url, type: "audio", filename: i.title || U.nameFromUrl(i.url), pageUrl: f.url, tags: { title: i.title, album: f.title } })) }, null);
    notify("FetchAll", `${fresh.length} new episode(s) of ${f.title}${f.queue ? " added to the queue" : ""}${f.waiting ? `, ${f.waiting} more at the next check` : ""}.`);
  }
}
if (chrome.alarms) {
  chrome.alarms.onAlarm.addListener((a) => { if (a.name === "fa-feeds") checkFeeds(); });
  // the alarm exists only while at least one feed is followed
  const arm = async () => {
    const list = (await chrome.storage.local.get(FEEDS))[FEEDS] || [];
    if (!list.length) return chrome.alarms.clear("fa-feeds");
    if (!(await chrome.alarms.get("fa-feeds"))) chrome.alarms.create("fa-feeds", { delayInMinutes: 5, periodInMinutes: 360 });
  };
  chrome.storage.onChanged.addListener((chg, area) => { if (area === "local" && chg[FEEDS]) arm(); });
  chrome.runtime.onStartup.addListener(arm);
}

// ---------- new versions: only when you ask, or after you switch it on ----------
const UPDATE_API = "https://api.github.com/repos/5arpy/FetchAll/releases/latest";
async function checkUpdate() {
  const current = chrome.runtime.getManifest().version;
  try {
    const r = await fetch(UPDATE_API, { credentials: "omit", cache: "no-store", headers: { Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(15000) });
    if (r.status === 404) return { ok: true, current, latest: "", newer: false };
    if (!r.ok) return { ok: false, current, error: "github.com answered " + r.status };
    // only the version number is taken from the answer; the page to open is fixed
    const latest = U.releaseVersion(JSON.parse((await boundedText(r)) || "{}").tag_name);
    return { ok: true, current, latest, newer: U.newerVersion(latest, current) };
  } catch (e) { return { ok: false, current, error: String((e && e.message) || e).slice(0, 100) }; }
}
if (chrome.alarms) {
  const armUpdate = async () => {
    await ready();
    const on = U.sanitizeSettings((await chrome.storage.local.get(K.settings))[K.settings]).checkUpdates;
    if (!on) return chrome.alarms.clear("fa-update");
    if (!(await chrome.alarms.get("fa-update"))) chrome.alarms.create("fa-update", { delayInMinutes: 1, periodInMinutes: 1440 });
  };
  chrome.alarms.onAlarm.addListener(async (a) => {
    if (a.name !== "fa-update") return;
    const u = await checkUpdate();
    if (!u.newer) return;
    const told = (await chrome.storage.local.get("fetchall_update_told")).fetchall_update_told;
    if (told === u.latest) return;
    await chrome.storage.local.set({ fetchall_update_told: u.latest });
    notify("FetchAll", `Version ${u.latest} is out (you have ${u.current}). See More, About, in the panel.`);
  });
  chrome.storage.onChanged.addListener((chg, area) => { if (area === "local" && chg[K.settings]) armUpdate(); });
  chrome.runtime.onStartup.addListener(armUpdate);
}

// What is behind a link? Only the URL the user right-clicked is contacted.
async function probeLink(url, pageUrl) {
  const c = U.classify(url, "");
  if (c.type) return { type: c.type };
  const k = U.kindOf(url);
  if (k === "document" || k === "archive" || k === "image") return { type: "file" };
  // a public page's link into the local network is not looked at
  if (U.leaksInward(url, pageUrl)) return { type: null };
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 6000);
    let r = await fetch(url, { method: "HEAD", credentials: "omit", signal: ctl.signal });
    // some servers refuse HEAD: ask for the first byte instead
    if (r.status === 405 || r.status === 501) r = await fetch(url, { headers: { Range: "bytes=0-0" }, credentials: "omit", signal: ctl.signal });
    clearTimeout(t);
    const ct = (r.headers.get("content-type") || "").toLowerCase();
    if (r.body) r.body.cancel().catch(() => {});
    const cd = r.headers.get("content-disposition") || "";
    const c2 = U.classify(url, ct);
    if (c2.type) return { type: c2.type };
    // behind a sign-in the look without cookies fails: let the download itself decide
    if (!r.ok) return { type: "file" };
    if (/attachment/i.test(cd) || (!ct.startsWith("text/html") && !ct.startsWith("application/xhtml"))) return { type: "file" };
    return { type: null, html: true };
  } catch { return { type: null }; }
}
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const tabId = tab && tab.id;
  if (tabId === undefined || tabId < 0) return;
  await ready();
  const url = info.srcUrl || info.linkUrl || "";
  if (info.menuItemId === "fa-dl" || info.menuItemId === "fa-queue") {
    if (url.startsWith("blob:")) {
      notify("FetchAll", "This player streams from page memory (blob:). Open the panel: the stream itself is usually listed there.");
      return sendPanel(tabId, "show");
    }
    if (!U.isHttp(url)) return notify("FetchAll", "Nothing downloadable at that spot.");
    const p = await probeLink(url, info.pageUrl || tab.url);
    if (!p.type) return notify("FetchAll", p.html ? "That link is a web page, not a media file. Open it and use FetchAll there." : "Could not tell what that link is.");
    const e = tabs.get(tabId);
    // a program is only queued, never started by itself: you decide in the queue
    const program = W.PROGRAM_EXT.test((U.pathOf(url).split("/").pop().split(".").pop()) || "");
    if (program) notify("FetchAll", "That link is a program or script and can run code on your computer. It is in the queue: download it only if you trust the site.");
    await Q.add({
      items: [{ mediaUrl: url, url, type: p.type, pageUrl: (e && e.page.url) || tab.url, filename: U.nameFromUrl(url), host: U.hostOf(tab.url || url) }],
      autostart: info.menuItemId === "fa-dl" && !program, tabId
    }, null);
    return sendPanel(tabId, "show");
  }
  if (info.menuItemId === "fa-img") {
    const name = U.pathOf(url).split("/").pop();
    const r = await downloadFiles([{ url, name }], "");
    if (r.errors.length) notify("FetchAll", r.errors[0]);
    else checkImage(url, name, info.pageUrl || tab.url);
    return;
  }
  if (info.menuItemId === "fa-queue-page") {
    const e = tabs.get(tabId);
    const vids = e ? visibleVideos(e) : [];
    if (vids.length) {
      await Q.add({ items: vids.map((v) => ({ mediaUrl: v.url, type: v.type, pageUrl: v.pageUrl || (e.frames && e.frames[v.frameId]) || e.page.url || tab.url, filename: v.title || e.page.title || U.nameFromUrl(v.url), duration: v.duration, poster: v.poster, frameId: v.frameId })), tabId }, null);
    }
    return sendPanel(tabId, "show");
  }
  if (info.menuItemId === "fa-files") return sendPanel(tabId, "files");
  if (info.menuItemId === "fa-seltext") return saveSelection(tab, info);
  if (info.menuItemId === "fa-savepage") {
    const r = await savePage(tabId);
    notify("FetchAll", r.ok ? "Page saved: " + r.filename : "Page not saved: " + r.error);
  }
});

// ======================= messages =======================
const CONTENT_KINDS = new Set(["page-info", "content-videos", "panel-token", "panel-blocked", "episode-picked"]);
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.kind !== "string") return;
  if (sender.id !== EXT_ID) return;
  handle(msg, sender).then(sendResponse, (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
  return true;
});
async function handle(msg, sender) {
  await ready();
  const fromPage = !(sender.url || "").startsWith(EXT_ORIGIN);
  if (fromPage) {
    if (!CONTENT_KINDS.has(msg.kind) || !sender.tab) return { ok: false, error: "not allowed" };
    return handleContent(msg, sender);
  }
  if (msg.kind === "panel-hello") return panelHello(msg, sender);
  const panel = panelOf(sender);
  if (!panel) return { ok: false, error: "unregistered panel", code: "NO_PANEL" };
  const tabId = panel.targetTabId;
  switch (msg.kind) {
    case "get-videos": {
      const e = tabs.get(tabId);
      // playlists that list other streams come first: that is the main video
      const main = (v) => (v.childUrls && v.childUrls.length ? 1 : 0);
      const vids = e ? visibleVideos(e).sort((a, b) => !!a.stale - !!b.stale || main(b) - main(a) || b.lastSeen - a.lastSeen) : [];
      const frame = (v) => (v.frameId > 0 && e.frames && e.frames[v.frameId]) || "";
      const off = offReason(tabId);
      const hidden = e ? Object.values(e.videos).length - vids.length : 0;
      return { ok: true, tabId, off, hidden, videos: off ? [] : vids.map(({ children, childUrls, ...v }) => ({ ...v, frameUrl: frame(v), isMaster: !!(childUrls && childUrls.length) })), page: e ? e.page : {} };
    }
    case "remove-video": {
      const e = tabs.get(tabId);
      if (e) { for (const [u, v] of Object.entries(e.videos)) if (v.id === msg.id) delete e.videos[u]; touchTab(tabId); badge(tabId); }
      return { ok: true };
    }
    case "clear-videos": dropTab(tabId); return { ok: true };
    case "link-variants": {
      const e = tabs.get(tabId);
      if (e && e.videos[msg.masterUrl]) {
        const m = e.videos[msg.masterUrl];
        const web = (list, n) => (Array.isArray(list) ? list : []).filter((u) => U.isHttp(u) && u !== msg.masterUrl).slice(0, n);
        const urls = web(msg.variantUrls, 100);
        m.childUrls = urls;
        // remembered so that streams and pieces requested later are folded too
        m.children = [...new Set(urls.concat(web(msg.pieceUrls, 1500)).map(address))].slice(0, 800);
        fold(e);
        for (const k of ["duration", "height", "width"]) if (msg[k]) e.videos[msg.masterUrl][k] = msg[k];
        touchTab(tabId); badge(tabId);
      }
      return { ok: true };
    }
    case "rescan": {
      if (!msg.keep) dropTab(tabId);
      try { await chrome.tabs.sendMessage(tabId, { kind: "rescan" }); } catch {}
      return { ok: true };
    }
    case "fetch-text": return fetchText(msg.url, msg.pageUrl, !!msg.auto);
    case "dnr-arm": return armRules(String(msg.jobId), panel.id, msg.urls, msg.pageUrl);
    case "dnr-release": await releaseRules(String(msg.jobId)); return { ok: true };
    case "queue-add": return Q.add(msg, panel);
    case "queue-claim": return Q.claim(msg, panel);
    case "queue-progress": return Q.progress(msg, panel);
    case "queue-finish": return Q.finish(msg, panel);
    case "queue-update": return Q.update(msg, panel);
    case "queue-remove": return Q.remove(msg, panel);
    case "queue-clear": return Q.clear(msg, panel);
    case "queue-retry": return Q.retry(msg, panel);
    case "queue-move": return Q.move(msg, panel);
    case "queue-restore": return Q.restore(msg, panel);
    case "history-label": return HIST.label(msg, panel);
    case "history-hash": return HIST.hash(msg, panel);
    case "history-restore": return HIST.restore(msg, panel);
    case "activity": {
      if (Number.isFinite(msg.pct)) busyTabs.set(tabId, Math.max(0, Math.min(100, Math.round(msg.pct))));
      else busyTabs.delete(tabId);
      badge(tabId);
      return { ok: true };
    }
    case "open-tab": await openStandalone(tabId, String(msg.mode || "show").slice(0, 12)); return { ok: true };
    case "folder-open": await openFolderPage(); return { ok: true };
    case "save-setting-open": await chrome.tabs.create({ url: "chrome://settings/downloads" }); return { ok: true };
    case "feeds-check": await checkFeeds(); return { ok: true };
    case "dev-media": {
      const e = tabs.get(tabId);
      return { ok: true, items: e ? Object.values(e.videos).slice(0, 200).map((v) => ({ type: v.type, hidden: !!v.hiddenBy, a: address(v.url) })) : [] };
    }
    case "history-add": return HIST.add(msg, panel);
    case "history-remove": return HIST.remove(msg, panel);
    case "history-clear": return HIST.clear(msg, panel);
    case "history-requeue": return HIST.requeue(msg, panel);
    case "library-export": return { ok: true, data: await exportLibrary() };
    case "library-import": return importLibrary(msg.data);
    case "update-check": return checkUpdate();
    case "settings-set": {
      const s = U.sanitizeSettings(msg.settings);
      await chrome.storage.local.set({ [K.settings]: s });
      return { ok: true, settings: s };
    }
    case "scan-files": return self.FA.extrasBg.scanFiles(tabId); // [extras]
    case "download-files": return downloadFiles(msg.items, msg.subfolder);
    case "save-page": return savePage(tabId);
    case "panel-bye": await panelsGone((p) => p === meta.panels[panel.id]); return { ok: true };
    default:
      if (msg.kind.startsWith("x-")) return self.FA.extrasBg.handle(msg, tabId); // [extras]
      return { ok: false, error: "unknown kind " + msg.kind };
  }
}
async function handleContent(msg, sender) {
  const tabId = sender.tab.id;
  const isTop = sender.frameId === 0;
  if (msg.kind === "panel-token") {
    if (!isTop) return { ok: false };
    return { ok: true, token: await issueToken(tabId, false) };
  }
  if (msg.kind === "panel-blocked") { if (isTop) await openStandalone(tabId); return { ok: true }; }
  if (msg.kind === "episode-picked") {
    const e = tabs.get(tabId), n = Number(msg.ep);
    if (!e || !Number.isInteger(n) || n <= 0 || n >= 10000) return { ok: true };
    // what was listed before the click belongs to the episode before it
    if (msg.click) for (const v of Object.values(e.videos)) if (v.firstSeen < (Number(msg.at) || Date.now()) - 300) v.bindUntil = 0;
    if (!isTop) { e.frameEp = n; askNames(tabId, e); }
    touchTab(tabId);
    return { ok: true };
  }
  const e = tabEntry(tabId);
  const best = U.pickBestTitle([msg.ogTitle, msg.h1, msg.title], U.hostOf(sender.tab.url || msg.url));
  if (isTop) {
    // the page itself moved to another episode: what a frame said earlier is old
    if (best && e.frameEp && self.FATitle && self.FATitle.epOf(best) !== self.FATitle.epOf(e.page.title || "")) delete e.frameEp;
    if (best) e.page.title = best.slice(0, 200);
    if (U.isHttp(msg.url)) { e.page.mainUrl = msg.url; if (!e.page.url) e.page.url = msg.url; }
    if (U.isHttp(msg.favicon)) e.page.favicon = msg.favicon;
    if (U.isHttp(msg.ogImage)) e.page.image = msg.ogImage;
  } else {
    // An embed frame's URL is what hotlink guards expect as Referer, but only for
    // that frame's own videos; its title ("File 6752") is junk unless we have nothing else.
    if (U.isHttp(msg.url) && msg.kind === "content-videos") {
      const frames = e.frames || (e.frames = {});
      frames[sender.frameId] = String(msg.url).slice(0, 4000);
      for (const k of Object.keys(frames).slice(0, Math.max(0, Object.keys(frames).length - 30))) delete frames[k];
    }
    if (!e.page.title && best) e.page.title = best.slice(0, 200);
  }
  if (msg.kind === "content-videos") {
    for (const cv of (msg.videos || []).slice(0, 40)) {
      if (!U.isHttp(cv.src)) continue;
      const c = U.classify(cv.src, "");
      if (c.segment) continue;
      addVideo(tabId, cv.src, {
        type: c.type || (cv.audio ? "audio" : "mp4"),
        kind: cv.audio ? "audio" : "video",
        duration: cv.duration > 0 && isFinite(cv.duration) ? Math.round(cv.duration) : 0,
        width: cv.width || 0, height: cv.height || 0,
        poster: U.isHttp(cv.poster) ? cv.poster : "",
        frameId: sender.frameId,
        title: U.pickBestTitle([e.page.title, cv.vtitle]) || "",
        source: "page"
      });
    }
  }
  if (isTop) bindNames(e);
  touchTab(tabId);
  return { ok: true };
}

// Worker (re)start: drop rules nobody owns, recover orphans.
ready().then(() => { sweepRules(); sweepOwners(); });
