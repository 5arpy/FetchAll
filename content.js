// FetchAll content script (every frame, kept small):
//  - reports <video>/<audio> sources, only when they change
//  - fetches single segments / playlists / blob: data in page context for the
//    panel's engine (bytes travel as base64)
//  - top frame only: hosts the floating panel (closed shadow DOM, token-gated)
(function () {
  if (window.__fetchAllInit) return;
  window.__fetchAllInit = true;
  const EXT_ORIGIN = new URL(chrome.runtime.getURL("/")).origin;
  const isTop = window.top === window.self;

  // ---------- detection ----------
  const meta = (sel) => { const m = document.querySelector(sel); return (m && m.content || "").trim(); };
  let firstNames = null; // the page's names when we first looked
  function pageInfo() {
    const icon = document.querySelector('link[rel~="icon"]');
    let h1 = "";
    for (const h of document.querySelectorAll("h1")) {
      const t = (h.textContent || "").trim().replace(/\s+/g, " ");
      if (t.length > 3 && t.length > h1.length) h1 = t.slice(0, 200);
    }
    let names = {
      title: document.title || location.hostname,
      ogTitle: meta('meta[property="og:title"]') || meta('meta[name="twitter:title"]'),
      h1
    };
    if (isTop && globalThis.FATitle) {
      const now = { ...names, url: location.href, activeEp: globalThis.FATitle.activeEpisode(document) };
      if (!firstNames) firstNames = now;
      else if (!firstNames.activeEp) firstNames.activeEp = now.activeEp; // lists often load late
      names = globalThis.FATitle.fresh(firstNames, now);
    }
    return {
      ...names,
      ogImage: meta('meta[property="og:image"]') || meta('meta[name="twitter:image"]'),
      url: location.href,
      favicon: icon ? icon.href : ""
    };
  }
  function scanMedia() {
    const out = [];
    for (const v of document.querySelectorAll("video, audio")) {
      let src = v.currentSrc || v.src || "";
      if (!src) { const s = v.querySelector("source[src]"); if (s) src = s.src; }
      if (!src || !/^https?:/i.test(src)) continue; // blob:/MSE streams are found on the network
      out.push({
        src,
        audio: v.tagName === "AUDIO",
        duration: isFinite(v.duration) ? Math.round(v.duration) : 0,
        width: v.videoWidth || 0, height: v.videoHeight || 0,
        poster: v.poster || "",
        vtitle: v.title || v.getAttribute("aria-label") || ""
      });
    }
    return out;
  }
  let lastSig = "";
  function report(force) {
    try {
      const vids = scanMedia();
      const sig = JSON.stringify(vids);
      if (!force && (sig === lastSig || (!vids.length && !lastSig))) return;
      lastSig = sig;
      chrome.runtime.sendMessage({ kind: "content-videos", ...pageInfo(), videos: vids }).catch(() => {});
    } catch { /* extension reloaded: stay quiet */ }
  }
  function sendPageInfo() {
    try { chrome.runtime.sendMessage({ kind: "page-info", ...pageInfo() }).catch(() => {}); } catch {}
  }
  let timer = null;
  const soon = () => { clearTimeout(timer); timer = setTimeout(() => report(false), 1000); };
  report(false);
  for (const ev of ["play", "loadedmetadata", "durationchange", "emptied"]) document.addEventListener(ev, soon, true);
  try {
    new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.type === "attributes") { soon(); return; }
        for (const n of m.addedNodes) {
          if (n.nodeType === 1 && (/^(VIDEO|AUDIO|SOURCE)$/.test(n.nodeName) || (n.querySelector && n.querySelector("video, audio")))) { soon(); return; }
        }
      }
    }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });
  } catch {}

  // ---------- page-context fetching for the engine ----------
  // Cookieless token CDNs answer ACAO:* and reject credentialed requests, so
  // try without credentials first; credentials only as a 401/403 fallback.
  // Firefox: a content script's plain fetch() runs as the extension;
  // content.fetch() runs as the page (its Referer and cookies), like Chrome's.
  /* global content */
  const pfetch = (typeof content !== "undefined" && content && typeof content.fetch === "function") ? content.fetch.bind(content) : fetch;
  async function pageFetch(u, opts) {
    let r;
    try { r = await pfetch(u, { credentials: "omit", ...opts }); }
    catch (e) {
      try { r = await pfetch(u, { credentials: "include", ...opts }); } catch { throw e; }
    }
    if (r.status === 401 || r.status === 403) {
      try { const r2 = await pfetch(u, { credentials: "include", ...opts }); if (r2.ok || r2.status !== r.status) return r2; } catch {}
    }
    return r;
  }
  function toB64(bytes) {
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }
  const blobs = new Map(); // blob: url -> Blob (kept briefly while the panel reads it)
  const via = location.hostname;

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || sender.id !== chrome.runtime.id) return;
    if (msg.kind === "fetch-seg-page" && /^https?:/i.test(msg.url || "")) {
      (async () => {
        try {
          const headers = msg.range ? { Range: `bytes=${msg.range.start}-${msg.range.end}` } : undefined;
          const r = await pageFetch(msg.url, headers ? { headers } : {});
          if (!r.ok) return sendResponse({ ok: false, status: r.status, via });
          const buf = new Uint8Array(await r.arrayBuffer());
          if (buf.length > 48_000_000) return sendResponse({ ok: false, error: "segment too big", via });
          sendResponse({ ok: true, b64: toB64(buf), status: r.status, via });
        } catch (e) { sendResponse({ ok: false, error: String(e), via }); }
      })();
      return true;
    }
    if (msg.kind === "fetch-text-page" && /^https?:/i.test(msg.url || "")) {
      (async () => {
        try {
          const r = await pageFetch(msg.url, {});
          if (!r.ok) return sendResponse({ ok: false, status: r.status, via });
          const text = await r.text();
          sendResponse({ ok: true, text: text.slice(0, 8_000_000), finalUrl: r.url, via });
        } catch (e) { sendResponse({ ok: false, error: String(e), via }); }
      })();
      return true;
    }
    if (msg.kind === "blob-read" && String(msg.url || "").startsWith("blob:")) {
      (async () => {
        try {
          let b = blobs.get(msg.url);
          if (!b) {
            try { b = await (await fetch(msg.url)).blob(); }
            catch { return sendResponse({ ok: false, error: "this stream lives in the player's memory (MediaSource) and cannot be read; use the network stream listed in the panel" }); }
            blobs.set(msg.url, b);
          }
          clearTimeout(b.faDrop);
          b.faDrop = setTimeout(() => blobs.delete(msg.url), 120000);
          const off = Math.max(0, msg.offset | 0), len = Math.min(16_000_000, Math.max(1, msg.length | 0));
          const chunk = new Uint8Array(await b.slice(off, off + len).arrayBuffer());
          sendResponse({ ok: true, size: b.size, type: b.type, b64: toB64(chunk) });
        } catch (e) { sendResponse({ ok: false, error: String(e) }); }
      })();
      return true;
    }
    if (msg.kind === "rescan") { lastSig = ""; report(true); if (isTop) sendPageInfo(); sendResponse({ ok: true }); return; }
    if (msg.kind === "page-info-request") { if (isTop) sendPageInfo(); sendResponse({ ok: true }); return; }
    if (msg.kind === "panel" && isTop) {
      try { sendResponse({ ok: panelCommand(msg.mode) }); } catch (e) { sendResponse({ ok: false, error: String(e) }); }
      return;
    }
  });

  // ---------- floating panel (top frame only) ----------
  // The panel iframe stays alive while hidden, so downloads keep running until
  // the page itself navigates away.
  let wrap = null, win = null, iframe = null, statusSpan = null;
  let hidden = true, minimized = false, readySeen = false, blocked = false, creating = false;
  const geom = { left: Math.max(8, window.innerWidth - 440), top: 72, width: 412, height: 600 };

  function panelCommand(mode) {
    if (blocked) { chrome.runtime.sendMessage({ kind: "panel-blocked" }).catch(() => {}); return true; }
    if (mode === "toggle" && wrap && !hidden) { hide(); return true; }
    show(mode === "toggle" ? "show" : mode);
    return true;
  }
  function applyGeom() {
    if (!win) return;
    const vw = window.innerWidth, vh = window.innerHeight;
    geom.width = Math.max(300, Math.min(vw - 16, geom.width));
    geom.height = Math.max(180, Math.min(vh - 16, geom.height));
    geom.left = Math.max(-geom.width + 120, Math.min(vw - 80, geom.left));
    geom.top = Math.max(0, Math.min(vh - 40, geom.top));
    Object.assign(win.style, { left: geom.left + "px", top: geom.top + "px", width: geom.width + "px", height: minimized ? "auto" : geom.height + "px" });
    if (iframe) iframe.style.display = minimized ? "none" : "block";
  }
  async function create(mode) {
    if (wrap || creating) return;
    creating = true;
    let token = "";
    try { const r = await chrome.runtime.sendMessage({ kind: "panel-token" }); token = (r && r.token) || ""; } catch {}
    creating = false;
    if (!token) return;
    wrap = document.createElement("div");
    const shadow = wrap.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      :host { all: initial; }
      .win { position: fixed; display: flex; flex-direction: column; background: #151a24; border: 1px solid #2c3650;
        border-radius: 12px; overflow: hidden; z-index: 2147483647; box-shadow: 0 20px 60px rgba(0,0,0,.55);
        font: 13px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif; color: #eef2fa; }
      .bar { display: flex; align-items: center; gap: 8px; padding: 6px 8px; background: #1a2233; border-bottom: 1px solid #2c3650; cursor: move; user-select: none; touch-action: none; }
      .t { font-weight: 700; white-space: nowrap; }
      .st { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #9aa7c2; font-size: 11px; }
      button { background: #242e44; border: 1px solid #2c3650; color: #fff; border-radius: 8px; min-width: 28px; height: 26px; cursor: pointer; font: inherit; }
      button:hover, button:focus-visible { background: #2e3a55; outline: 2px solid #4c8dff; outline-offset: 1px; }
      iframe { border: 0; width: 100%; flex: 1; min-height: 0; background: #151a24; }
      .grip { position: absolute; right: 0; bottom: 0; width: 18px; height: 18px; cursor: nwse-resize; touch-action: none;
        background: linear-gradient(135deg, transparent 50%, #2c3650 50%); }`;
    win = document.createElement("div");
    win.className = "win";
    win.setAttribute("role", "dialog");
    win.setAttribute("aria-label", "FetchAll");
    const bar = document.createElement("div");
    bar.className = "bar";
    const title = document.createElement("span");
    title.className = "t"; title.textContent = "FetchAll";
    statusSpan = document.createElement("span");
    statusSpan.className = "st"; statusSpan.setAttribute("aria-live", "polite");
    const minBtn = document.createElement("button");
    minBtn.textContent = "_"; minBtn.title = "Minimize"; minBtn.setAttribute("aria-label", "Minimize panel");
    minBtn.onclick = (e) => { e.stopPropagation(); minimized = !minimized; minBtn.setAttribute("aria-pressed", String(minimized)); applyGeom(); };
    const closeBtn = document.createElement("button");
    closeBtn.textContent = "✕"; closeBtn.title = "Hide (downloads keep running)"; closeBtn.setAttribute("aria-label", "Hide panel, downloads keep running");
    closeBtn.onclick = (e) => { e.stopPropagation(); hide(); };
    bar.append(title, statusSpan, minBtn, closeBtn);
    iframe = document.createElement("iframe");
    iframe.title = "FetchAll panel";
    iframe.setAttribute("allow", "clipboard-write");
    iframe.src = chrome.runtime.getURL("panel.html") + "#t=" + token + "&m=" + encodeURIComponent(mode || "show");
    const grip = document.createElement("div");
    grip.className = "grip";
    win.append(bar, iframe, grip);
    shadow.append(style, win);
    document.documentElement.appendChild(wrap);
    let drag = null, rs = null;
    bar.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button")) return;
      drag = { x: e.clientX - geom.left, y: e.clientY - geom.top };
      try { bar.setPointerCapture(e.pointerId); } catch {}
    });
    bar.addEventListener("pointermove", (e) => { if (drag) { geom.left = e.clientX - drag.x; geom.top = e.clientY - drag.y; applyGeom(); } });
    bar.addEventListener("pointerup", () => (drag = null));
    grip.addEventListener("pointerdown", (e) => { e.stopPropagation(); rs = { x: e.clientX, y: e.clientY, w: geom.width, h: geom.height }; try { grip.setPointerCapture(e.pointerId); } catch {} });
    grip.addEventListener("pointermove", (e) => { if (rs) { geom.width = rs.w + e.clientX - rs.x; geom.height = rs.h + e.clientY - rs.y; applyGeom(); } });
    grip.addEventListener("pointerup", () => (rs = null));
    window.addEventListener("resize", applyGeom);
    // Only our own iframe may talk to the wrapper.
    window.addEventListener("message", (e) => {
      if (!iframe || e.source !== iframe.contentWindow || e.origin !== EXT_ORIGIN) return;
      const d = e.data;
      if (!d || typeof d !== "object") return;
      if (d.__fetchall === "ready") readySeen = true;
      else if (d.__fetchall === "status" && statusSpan) statusSpan.textContent = String(d.text || "").slice(0, 160);
      else if (d.__fetchall === "hide") hide();
    });
    // A strict page CSP (frame-src) can block the extension iframe: fall back to a tab.
    const giveUp = () => {
      if (!readySeen && wrap) {
        blocked = true;
        wrap.remove(); wrap = win = iframe = null; hidden = true;
        chrome.runtime.sendMessage({ kind: "panel-blocked" }).catch(() => {});
      }
    };
    document.addEventListener("securitypolicyviolation", (e) => { if (String(e.blockedURI).startsWith(EXT_ORIGIN.split("//")[0])) setTimeout(giveUp, 300); });
    setTimeout(giveUp, 10000);
    applyGeom();
  }
  function show(mode) {
    if (!wrap) { hidden = false; create(mode); return; }
    hidden = false;
    wrap.style.display = "block";
    applyGeom();
  }
  function hide() {
    hidden = true;
    if (wrap) wrap.style.display = "none";
  }
})();
