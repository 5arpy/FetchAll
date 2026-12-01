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
  let picked = null, marked = null; // the episode switched to, as far as the page shows
  function noteMarked() {
    const m = globalThis.FATitle && globalThis.FATitle.activeEpisode(document);
    if (m && m !== marked) { if (marked !== null) setPicked(m); marked = m; }
    return m || null;
  }
  // click: the videos already listed keep their names from this moment on.
  // frame: a player that lists its own episodes tells the page's side.
  function setPicked(n, click) {
    if (!n || (n === picked && !click)) return;
    picked = n;
    if (!click && isTop) return;
    try { chrome.runtime.sendMessage({ kind: "episode-picked", ep: n, click: !!click, at: Date.now() }).catch(() => {}); } catch {}
  }
  function pageInfo() {
    const icon = document.querySelector('link[rel~="icon"]');
    // Only headings on screen count (hidden dialog and carousel headings are not names).
    // One that shares a word with the tab title wins; otherwise the first.
    const words = (s) => String(s || "").toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || [];
    const inTitle = new Set(words(document.title));
    let h1 = "", first = "";
    for (const h of document.querySelectorAll("h1")) {
      const t = (h.textContent || "").trim().replace(/\s+/g, " ").slice(0, 200);
      if (t.length <= 3 || !h.getClientRects().length) continue;
      first = first || t;
      if (t.length > h1.length && words(t).some((w) => inTitle.has(w))) h1 = t;
    }
    h1 = h1 || first;
    let names = {
      title: document.title || location.hostname,
      ogTitle: meta('meta[property="og:title"]') || meta('meta[name="twitter:title"]'),
      h1
    };
    if (isTop && globalThis.FATitle) {
      const active = noteMarked();
      const now = { ...names, url: location.href, activeEp: active, picked };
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
  // video and audio elements, also inside open shadow roots
  function players() {
    const out = [];
    let looked = 0;
    const walk = (root, depth) => {
      for (const el of root.querySelectorAll("video, audio")) out.push(el);
      if (depth > 3) return;
      for (const el of root.querySelectorAll("*")) {
        if (++looked > 6000) return;
        if (el.shadowRoot && el !== wrap) walk(el.shadowRoot, depth + 1);
      }
    };
    walk(document, 0);
    return out;
  }
  const MEDIA_FILE = /\.(mp4|m4v|webm|mov|mp3|m4a|ogg|opus|m3u8|mpd)(\?|#|$)/i;
  // media files the page names about itself (sharing tags, structured data)
  function declared() {
    const found = new Map();
    const add = (u, audio) => {
      try { const x = new URL(u, location.href).href; if (/^https?:/.test(x) && MEDIA_FILE.test(x) && found.size < 8) found.set(x, !!audio); } catch {}
    };
    for (const m of document.querySelectorAll('meta[property^="og:video"], meta[property^="og:audio"], meta[name="twitter:player:stream"]')) add(m.content, /audio/.test(m.getAttribute("property") || ""));
    let n = 0;
    const walk = (o) => {
      if (!o || typeof o !== "object" || ++n > 400) return;
      if (typeof o.contentUrl === "string" && /Video|Audio/.test(String(o["@type"]))) add(o.contentUrl, /Audio/.test(String(o["@type"])));
      for (const v of Object.values(o)) if (v && typeof v === "object") walk(v);
    };
    for (const sc of document.querySelectorAll('script[type="application/ld+json"]')) { try { walk(JSON.parse(sc.textContent.slice(0, 200000))); } catch {} }
    return [...found].map(([src, audio]) => ({ src, audio, duration: 0, width: 0, height: 0, poster: "", vtitle: "" }));
  }
  function scanMedia() {
    const out = [];
    for (const v of players()) {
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
    for (const d of declared()) if (!out.some((o) => o.src === d.src)) out.push(d);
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
  // Safe mode leaves the page alone: only the network tells what is on it.
  let safeMode = false;
  const watchPage = () => {
  noteMarked();
  report(false);
  // which episode was clicked or chosen, and a title that changes on its own
  const choose = (ev) => {
    if (!ev.isTrusted || !globalThis.FATitle) return;
    const n = globalThis.FATitle.pickedEpisode(ev.target);
    if (!n) return;
    setPicked(n, true);
    if (isTop) { sendPageInfo(); setTimeout(sendPageInfo, 1500); }
  };
  document.addEventListener("click", choose, true);
  document.addEventListener("change", choose, true);
  if (!isTop) setInterval(noteMarked, 2000);
  else {
    const head = document.querySelector("title");
    if (head) new MutationObserver(() => sendPageInfo()).observe(head, { childList: true, characterData: true, subtree: true });
  }
  for (const ev of ["play", "loadedmetadata", "durationchange", "emptied"]) document.addEventListener(ev, soon, true);
  try {
    new MutationObserver((muts) => {
      for (const m of muts) {
        // lazy images and frames change src all the time; only players matter here
        if (m.type === "attributes") { if (/^(VIDEO|AUDIO|SOURCE)$/.test(m.target.nodeName)) { soon(); return; } continue; }
        for (const n of m.addedNodes) {
          if (n.nodeType === 1 && (/^(VIDEO|AUDIO|SOURCE)$/.test(n.nodeName) || (n.querySelector && n.querySelector("video, audio")))) { soon(); return; }
        }
      }
    }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });
  } catch {}
  };
  // always on a later tick: the scan uses names declared further down
  const watchLater = () => setTimeout(watchPage, 0);
  try {
    chrome.storage.local.get("settings").then((o) => {
      safeMode = !!(o.settings && o.settings.safeMode);
      theme = (o.settings && o.settings.theme) || "auto";
      if (!safeMode) watchPage();
    }, watchLater);
  } catch { watchLater(); }

  // ---------- what the panel may ask about the page's players ----------
  const visibleArea = (v) => { const r = v.getBoundingClientRect(); return r.width * r.height; };
  // the player a request is about: the one with this file, else the playing one, else the largest
  function mainPlayer(src) {
    const all = players();
    const size = (v) => visibleArea(v) + (v.paused ? 0 : 1e9);
    return (src && all.find((v) => v.currentSrc === src || v.src === src)) || all.sort((a, b) => size(b) - size(a))[0] || null;
  }
  let outlined = null, outlineTimer = null;
  function outline(v) {
    clearTimeout(outlineTimer);
    if (outlined) { outlined[0].style.outline = outlined[1]; outlined[0].style.outlineOffset = outlined[2]; outlined = null; }
    if (!v) return;
    outlined = [v, v.style.outline, v.style.outlineOffset];
    v.style.outline = "4px solid #1f9dff";
    v.style.outlineOffset = "-4px";
    outlineTimer = setTimeout(() => outline(null), 2500);
  }
  let clickWatch = false;
  function watchClicks() {
    if (clickWatch) return;
    clickWatch = true;
    document.addEventListener("click", (e) => {
      const v = e.composedPath().find((n) => n && (n.tagName === "VIDEO" || n.tagName === "AUDIO"));
      if (v && e.isTrusted) { try { chrome.runtime.sendMessage({ kind: "player-click", src: v.currentSrc || "" }).catch(() => {}); } catch {} }
    }, true);
  }
  const FEED = /(rss|atom)\+xml/i;
  function feeds() {
    const out = new Map();
    const add = (href, title) => {
      try { const u = new URL(href, location.href).href; if (/^https?:/.test(u) && !out.has(u) && out.size < 6) out.set(u, String(title || "").trim().slice(0, 120)); } catch {}
    };
    for (const l of document.querySelectorAll('link[rel~="alternate"][href]')) if (FEED.test(l.type)) add(l.getAttribute("href"), l.title);
    for (const a of document.querySelectorAll("a[href]")) if (/\.rss(\?|$)|\/(podcast|feed)[^?#]*\.xml(\?|$)/i.test(a.getAttribute("href"))) add(a.getAttribute("href"), a.textContent);
    return [...out].map(([url, title]) => ({ url, title }));
  }
  // mark saved quotes on the live page, without changing its content
  function highlight(quotes) {
    if (!window.Highlight || !CSS.highlights) return -1;
    CSS.highlights.delete("fetchall");
    const ranges = [];
    const nodes = [], walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let text = "";
    while (walker.nextNode() && text.length < 600000) {
      const n = walker.currentNode;
      if (n.parentElement && /^(SCRIPT|STYLE|NOSCRIPT)$/.test(n.parentElement.tagName)) continue;
      nodes.push([text.length, n]);
      text += n.data;
    }
    const flat = [], map = [];
    for (let i = 0; i < text.length; i++) {
      const space = /\s/.test(text[i]);
      if (space && flat[flat.length - 1] === " ") continue;
      flat.push(space ? " " : text[i].toLowerCase()); map.push(i);
    }
    const hay = flat.join("");
    const place = (i) => { let k = nodes.length - 1; while (k > 0 && nodes[k][0] > i) k--; return [nodes[k][1], i - nodes[k][0]]; };
    let found = 0;
    for (const q of quotes.slice(0, 200)) {
      const needle = String(q).toLowerCase().replace(/\s+/g, " ").trim();
      const at = needle ? hay.indexOf(needle) : -1;
      if (at < 0 || !nodes.length) continue;
      const r = new Range();
      r.setStart(...place(map[at]));
      const [n, o] = place(map[at + needle.length - 1]);
      r.setEnd(n, o + 1);
      ranges.push(r);
      found++;
    }
    CSS.highlights.set("fetchall", new Highlight(...ranges));
    if (!document.getElementById("fetchall-hl")) {
      const st = document.createElement("style");
      st.id = "fetchall-hl";
      st.textContent = "::highlight(fetchall){background:#ffe58a;color:#000}";
      document.documentElement.appendChild(st);
    }
    if (ranges[0]) ranges[0].startContainer.parentElement.scrollIntoView({ block: "center" });
    return found;
  }
  function playerCommand(msg) {
    const v = mainPlayer(msg.src);
    if (msg.op === "time") return { ok: !!v, time: v ? v.currentTime : 0, duration: v && isFinite(v.duration) ? v.duration : 0 };
    if (msg.op === "seek") { if (!v) return { ok: false }; v.currentTime = Math.max(0, +msg.time || 0); v.scrollIntoView({ block: "center" }); return { ok: true }; }
    if (msg.op === "outline") { watchClicks(); outline(msg.off ? null : v); if (v && !msg.off && msg.scroll) v.scrollIntoView({ block: "center" }); return { ok: !!v }; }
    if (msg.op === "watch") { watchClicks(); return { ok: true }; }
    if (msg.op === "frame") {
      const shot = players().filter((x) => x.tagName === "VIDEO" && x.readyState >= 2 && x.videoWidth).sort((a, b) => (b.currentSrc === msg.src) - (a.currentSrc === msg.src) || visibleArea(b) - visibleArea(a))[0];
      if (!shot) return { ok: false };
      try {
        const c = document.createElement("canvas");
        c.width = 264; c.height = Math.round(264 * shot.videoHeight / shot.videoWidth) || 148;
        c.getContext("2d").drawImage(shot, 0, 0, c.width, c.height);
        return { ok: true, data: c.toDataURL("image/jpeg", 0.7), src: shot.currentSrc };
      } catch { return { ok: false }; } // another site's video cannot be read
    }
    if (msg.op === "tracks") {
      const out = [];
      for (const t of players().flatMap((x) => [...x.querySelectorAll("track[src]")])) if (/^https?:/.test(t.src) && !out.some((o) => o.url === t.src)) out.push({ url: t.src, lang: t.srclang || t.label || "subs", name: t.label || t.srclang || "Page subtitles", kind: t.kind || "subtitles" });
      return { ok: true, tracks: out.slice(0, 40) };
    }
    if (msg.op === "selection") return { ok: true, text: String(getSelection() || "").slice(0, 400000) };
    if (msg.op === "feeds") return { ok: true, feeds: feeds() };
    if (msg.op === "highlight") return { ok: true, found: highlight(Array.isArray(msg.quotes) ? msg.quotes : []) };
    return { ok: false };
  }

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
    if (msg.kind === "fa-player") { try { sendResponse(playerCommand(msg)); } catch (e) { sendResponse({ ok: false, error: String(e) }); } return; }
    if (safeMode && /^(fetch-seg-page|fetch-text-page|blob-read)$/.test(msg.kind)) { sendResponse({ ok: false, error: "safe mode is on", via }); return; }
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
    if (msg.kind === "rescan") { lastSig = ""; if (!safeMode) report(true); if (isTop) sendPageInfo(); sendResponse({ ok: true }); return; }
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
  let hidden = true, minimized = false, readySeen = false, blocked = false, creating = false, docked = false, theme = "auto";
  // height is the most it grows to; until the person resizes it, it fits its content
  const geom = { left: Math.max(8, window.innerWidth - 356), top: 64, width: 340, height: 470, sized: false };
  let fitHeight = 0, barEl = null;
  const shown = { ...geom }; // geom fitted to this window
  // remembered between pages (size and place only)
  let geomSaved = null;
  function loadGeom() {
    try {
      chrome.storage.local.get("fetchall_geom2").then((o) => {
        const g = o && o.fetchall_geom2;
        if (!g) return;
        for (const k of ["left", "top", "width", "height"]) if (Number.isFinite(g[k])) geom[k] = g[k];
        geom.sized = !!g.sized;
        docked = !!g.docked;
        applyGeom();
      }).catch(() => {});
    } catch {}
  }
  function saveGeom() {
    clearTimeout(geomSaved);
    geomSaved = setTimeout(() => { try { chrome.storage.local.set({ fetchall_geom2: { ...geom, docked } }).catch(() => {}); } catch {} }, 300);
  }

  function panelCommand(mode) {
    if (blocked) { chrome.runtime.sendMessage({ kind: "panel-blocked" }).catch(() => {}); return true; }
    if (mode === "toggle" && wrap && !hidden) { hide(); return true; }
    show(mode === "toggle" ? "show" : mode);
    return true;
  }
  function applyGeom() {
    if (!win) return;
    const vw = window.innerWidth, vh = window.innerHeight;
    // fit what is shown to the window, but keep the size the person chose for when it grows back
    shown.width = Math.max(290, Math.min(vw - 16, geom.width));
    const want = !geom.sized && fitHeight ? Math.min(geom.height, fitHeight + ((barEl && barEl.offsetHeight) || 30) + 2) : geom.height;
    shown.height = Math.max(150, Math.min(vh - 16, want));
    shown.left = Math.max(-shown.width + 120, Math.min(vw - 80, geom.left));
    // on short windows the whole panel must stay on screen, or its bottom bar is unreachable
    shown.top = Math.max(0, Math.min(minimized ? vh - 40 : vh - shown.height - 8, geom.top));
    let box = { left: shown.left + "px", top: shown.top + "px", right: "auto", bottom: "auto", width: shown.width + "px", height: minimized ? "auto" : shown.height + "px" };
    // narrow screens get a sheet along the bottom; "docked" is a column on the right
    if (vw < 600) box = { left: "0", right: "0", top: "auto", bottom: "0", width: "auto", height: minimized ? "auto" : Math.round(vh * 0.8) + "px" };
    else if (docked) box = { left: "auto", right: "0", top: "0", bottom: "auto", width: shown.width + "px", height: minimized ? "auto" : vh + "px" };
    Object.assign(win.style, box);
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
    const LIGHT = ".win{background:#f6f7fb;border-color:#c9d1e0;color:#1a2030} .bar{background:#e9edf5;border-color:#c9d1e0} .st{color:#4b5568} button{background:#fff;border-color:#b9c2d4;color:#1a2030} button:hover,button:focus-visible{background:#dde6f5} iframe{background:#f6f7fb}";
    style.textContent = `
      :host { all: initial; }
      .win { position: fixed; display: flex; flex-direction: column; background: #151a24; border: 1px solid #2c3650;
        border-radius: 12px; overflow: hidden; z-index: 2147483647; box-shadow: 0 20px 60px rgba(0,0,0,.55);
        font: 13px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, Arial, sans-serif; color: #eef2fa; }
      .bar { display: flex; align-items: center; gap: 4px; padding: 3px 5px 3px 8px; background: #1a2233; border-bottom: 1px solid #2c3650; cursor: move; user-select: none; touch-action: none; }
      .t { font-weight: 700; font-size: 12px; white-space: nowrap; }
      .st { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #9aa7c2; font-size: 11px; }
      button { background: #242e44; border: 1px solid #2c3650; color: #fff; border-radius: 6px; min-width: 22px; height: 21px; cursor: pointer; font: 11px/1 system-ui, sans-serif; }
      button:hover, button:focus-visible { background: #2e3a55; outline: 2px solid #4c8dff; outline-offset: 1px; }
      iframe { border: 0; width: 100%; flex: 1; min-height: 0; background: #151a24; }
      .grip { position: absolute; right: 0; bottom: 0; width: 14px; height: 14px; cursor: nwse-resize; touch-action: none;
        background: linear-gradient(135deg, transparent 55%, #6b7a99 55%); }
      @media (pointer: coarse) { button { min-width: 44px; height: 40px; } .grip { width: 36px; height: 36px; } }
      ${theme === "light" ? LIGHT : theme === "auto" ? "@media (prefers-color-scheme: light) {" + LIGHT + "}" : ""}`;
    win = document.createElement("div");
    win.className = "win";
    win.setAttribute("role", "dialog");
    win.setAttribute("aria-label", "FetchAll");
    const bar = document.createElement("div");
    barEl = bar;
    bar.className = "bar";
    const title = document.createElement("span");
    title.className = "t"; title.textContent = "FetchAll";
    try { title.title = "FetchAll " + chrome.runtime.getManifest().version; } catch {}
    statusSpan = document.createElement("span");
    statusSpan.className = "st"; statusSpan.setAttribute("aria-live", "polite");
    const minBtn = document.createElement("button");
    minBtn.textContent = "_"; minBtn.title = "Minimize"; minBtn.setAttribute("aria-label", "Minimize panel");
    minBtn.onclick = (e) => {
      e.stopPropagation();
      minimized = !minimized;
      minBtn.textContent = minimized ? "▢" : "_";
      minBtn.title = minimized ? "Restore" : "Minimize";
      minBtn.setAttribute("aria-label", minimized ? "Restore panel" : "Minimize panel");
      applyGeom();
    };
    const dockBtn = document.createElement("button");
    dockBtn.textContent = "◨"; dockBtn.title = "Dock to the right side"; dockBtn.setAttribute("aria-label", "Dock to the right side");
    dockBtn.onclick = (e) => { e.stopPropagation(); docked = !docked; dockBtn.setAttribute("aria-pressed", String(docked)); applyGeom(); saveGeom(); };
    const closeBtn = document.createElement("button");
    closeBtn.textContent = "✕"; closeBtn.title = "Hide (downloads keep running)"; closeBtn.setAttribute("aria-label", "Hide panel, downloads keep running");
    closeBtn.onclick = (e) => { e.stopPropagation(); hide(); };
    bar.append(title, statusSpan, dockBtn, minBtn, closeBtn);
    iframe = document.createElement("iframe");
    iframe.title = "FetchAll panel";
    iframe.setAttribute("allow", "clipboard-write");
    iframe.src = chrome.runtime.getURL("panel.html") + "#t=" + token + "&m=" + encodeURIComponent(mode || "show") + "&o=" + encodeURIComponent(location.origin);
    const grip = document.createElement("div");
    grip.className = "grip";
    win.append(bar, iframe, grip);
    shadow.append(style, win);
    document.documentElement.appendChild(wrap);
    let drag = null, rs = null;
    bar.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button") || docked || window.innerWidth < 600) return;
      geom.left = shown.left; geom.top = shown.top;
      drag = { x: e.clientX - geom.left, y: e.clientY - geom.top };
      try { bar.setPointerCapture(e.pointerId); } catch {}
    });
    bar.addEventListener("pointermove", (e) => { if (drag) { geom.left = e.clientX - drag.x; geom.top = e.clientY - drag.y; applyGeom(); } });
    bar.addEventListener("pointerup", () => { if (drag) { geom.left = shown.left; geom.top = shown.top; saveGeom(); } drag = null; });
    grip.addEventListener("pointerdown", (e) => { e.stopPropagation(); geom.sized = true; geom.width = shown.width; geom.height = shown.height; rs = { x: e.clientX, y: e.clientY, w: geom.width, h: geom.height }; try { grip.setPointerCapture(e.pointerId); } catch {} });
    grip.addEventListener("pointermove", (e) => { if (rs) { geom.width = rs.w + e.clientX - rs.x; geom.height = rs.h + e.clientY - rs.y; applyGeom(); } });
    grip.addEventListener("pointerup", () => { if (rs) { geom.width = shown.width; geom.height = shown.height; saveGeom(); } rs = null; });
    window.addEventListener("resize", applyGeom);
    const holdPage = (e) => { e.preventDefault(); e.returnValue = ""; };
    // Only our own iframe may talk to the wrapper.
    window.addEventListener("message", (e) => {
      if (!iframe || e.source !== iframe.contentWindow || e.origin !== EXT_ORIGIN) return;
      const d = e.data;
      if (!d || typeof d !== "object") return;
      if (d.__fetchall === "ready") readySeen = true;
      else if (d.__fetchall === "fit") { fitHeight = Math.max(0, Math.min(2000, Number(d.height) || 0)); applyGeom(); }
      else if (d.__fetchall === "status" && statusSpan) {
        statusSpan.textContent = String(d.text || "").slice(0, 160);
        // leaving the page would stop these downloads: the browser asks first
        window.removeEventListener("beforeunload", holdPage);
        if (d.text) window.addEventListener("beforeunload", holdPage);
      }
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
    loadGeom();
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
