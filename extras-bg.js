// FetchAll Files and More tools, background side: runs the page reader on
// request, batch file saving, image conversion, tab list, notes and projects.
// Shares the background's scope; classic script after lib/util.js.
/* global importScripts, chrome */
(function () {
  const FA = self.FA;
  if (typeof importScripts === "function" && !FA.formats) importScripts("lib/formats.js");
  const U = FA.util, F = FA.formats;

  // ---------- page reader ----------
  const PAGE_OPS = new Set(["meta", "article", "tables", "code", "equations", "ld", "selection", "autoscroll", "pick", "stopPick", "pickState", "unhide", "snapshot"]);
  async function inject(target, op, args) {
    await chrome.scripting.executeScript({ target, files: ["page/collect.js"] });
    return chrome.scripting.executeScript({ target, func: (o, a) => window.__faPage[o](...a), args: [op, args || []] });
  }
  const whyNot = (e) => "This page cannot be read (" + String((e && e.message) || e).slice(0, 100) + ")";
  async function pageOp(tabId, op, args) {
    if (!PAGE_OPS.has(op)) return { ok: false, error: "unknown page operation" };
    try {
      const [r] = await inject({ tabId }, op, args);
      return { ok: true, data: r && r.result };
    } catch (e) { return { ok: false, error: whyNot(e) }; }
  }

  async function scanFiles(tabId) {
    let res;
    try { res = await inject({ tabId, allFrames: true }, "files", []); }
    catch (e) { return { ok: false, error: whyNot(e) }; }
    res.sort((a, b) => a.frameId - b.frameId);
    const seen = new Set(), items = [];
    let title = "", license = "", licenseText = "", author = "", total = 0;
    for (const r of res) {
      if (!r || !r.result) continue;
      if (r.frameId === 0) ({ title, license, licenseText, author } = r.result);
      for (const it of r.result.items) {
        if (seen.has(it.url)) continue;
        seen.add(it.url);
        total++;
        let kind = U.kindOf(it.url, it.hint);
        // a wiki's "File:name.jpg" address is the page about the file, not the file
        if (!it.hint && /\/wiki\/[^/]+:[^/]*$/.test(U.pathOf(it.url))) kind = "link";
        if (it.paper) kind = "document";
        let name = "";
        if (it.url.startsWith("data:")) name = "image-" + total + "." + (extFromMime(it.url.slice(5).split(/[;,]/)[0]) || "bin");
        else { name = U.pathOf(it.url).split("/").pop() || ""; try { name = decodeURIComponent(name); } catch {} }
        if (it.paper && it.text) name = it.text + ".pdf";
        items.push({
          url: it.url, kind, name: (name || U.hostOf(it.url) || "file").slice(0, 150), w: it.w || 0, h: it.h || 0,
          alt: it.alt || "", text: it.text || "", frameUrl: r.result.frameUrl, download: !!it.download,
          selected: !!it.selected, full: !!it.full, smaller: !!it.smaller, paper: !!it.paper, thumb: it.thumb || ""
        });
      }
    }
    return { ok: true, title, license, licenseText, author, items: items.slice(0, 5000) };
  }

  // ---------- saving ----------
  async function settings() { return U.sanitizeSettings((await chrome.storage.local.get("settings")).settings); }
  // Firefox refuses data: downloads, Chrome's worker has no blob URLs.
  // -1: written into the chosen folder, so there is no browser download to watch
  async function downloadBlob(blob, filename) {
    if (FA.folder && (await FA.folder.save(filename, blob))) return -1;
    let url;
    if (typeof URL.createObjectURL === "function") url = URL.createObjectURL(blob);
    else url = "data:" + (blob.type || "application/octet-stream") + ";base64," + U.bytesToB64(new Uint8Array(await blob.arrayBuffer()));
    try { return await chrome.downloads.download({ url, filename, conflictAction: "uniquify", saveAs: false }); }
    finally { if (url.startsWith("blob:")) setTimeout(() => URL.revokeObjectURL(url), 60000); }
  }
  async function discard(id) {
    try { await chrome.downloads.cancel(id); } catch {}
    try { await chrome.downloads.removeFile(id); } catch {}
    try { await chrome.downloads.erase({ id }); } catch {}
  }
  // did the server answer this download with a web page?
  async function isWebPage(id) {
    for (let i = 0; i < 24; i++) {
      const [d] = await chrome.downloads.search({ id });
      if (!d) return false;
      if (d.mime) return /^(text\/html|application\/xhtml)/i.test(d.mime);
      await new Promise((r) => setTimeout(r, 250));
    }
    return false;
  }
  // chrome.downloads.download() can stay silent for good (seen for a file the page is
  // showing). After a while read the bytes ourselves and save those instead.
  async function saveUrl(url, filename) {
    if (FA.folder && (await FA.folder.state()).access === "granted") {
      const r = await fetch(url, { credentials: "omit", cache: "no-store" }).catch(() => null);
      if (r && r.ok && r.body) {
        // a link that looks like a file may open a web page: name it as one
        const page = /^(text\/html|application\/xhtml)/i.test(r.headers.get("content-type") || "") && !/\.html?$/i.test(filename);
        if (await FA.folder.save(page ? filename.replace(/\.[a-z0-9]{1,5}$/i, "") + ".html" : filename, r.body)) return -1;
      }
    }
    const original = chrome.downloads.download({ url, filename, conflictAction: "uniquify", saveAs: false });
    let timer;
    const first = await Promise.race([original, new Promise((r) => { timer = setTimeout(r, 15000, null); })]).finally(() => clearTimeout(timer));
    if (first !== null) return first;
    const r = await fetch(url, { credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(60000) });
    if (!r.ok || +r.headers.get("content-length") > 60_000_000) throw new Error("the browser has not started this download");
    const id = await downloadBlob(await r.blob(), filename);
    // the first request must not leave a second copy if it wakes up later
    original.then(discard, () => {});
    return id;
  }
  async function readImage(url) {
    const r = await fetch(url, { credentials: "omit" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    if (+r.headers.get("content-length") > 60_000_000) throw new Error("image too large to convert");
    return r.blob();
  }
  async function convertImage(url, format) {
    const bitmap = await createImageBitmap(await readImage(url));
    if (bitmap.width * bitmap.height > 100_000_000) throw new Error("image too large to convert");
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const g = canvas.getContext("2d");
    if (format === "jpg") { g.fillStyle = "#fff"; g.fillRect(0, 0, canvas.width, canvas.height); }
    g.drawImage(bitmap, 0, 0);
    return canvas.convertToBlob({ type: format === "jpg" ? "image/jpeg" : "image/png", quality: 0.92 });
  }
  // an address like /photo?id=1 has no extension: ask the server what it is
  const MIME_EXT = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/avif": "avif", "image/svg+xml": "svg", "application/pdf": "pdf", "application/zip": "zip", "video/mp4": "mp4", "audio/mpeg": "mp3", "text/html": "html", "text/plain": "txt" };
  async function extByAsking(url) {
    try {
      const r = await fetch(url, { method: "HEAD", credentials: "omit", signal: AbortSignal.timeout(5000) });
      return r.ok ? MIME_EXT[(r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase()] || "" : "";
    } catch { return ""; }
  }
  // o: {items:[{url,name,alt,text,frameUrl}], subfolder, number, convert, info, licence}
  async function saveFiles(o) {
    const s = await settings();
    const folder = [s.saveFolder, U.safeFolder(o.subfolder || "")].filter(Boolean).join("/");
    const list = (o.items || []).filter((it) => /^(https?:|data:image\/)/i.test(String(it.url || ""))).slice(0, 1000);
    const ids = [], errors = [], notes = [], used = new Set(), started = [];
    let i = 0;
    for (const it of list) {
      const url = String(it.url);
      if (U.leaksInward(url, it.frameUrl)) { errors.push(String(it.name || url).slice(0, 80) + ": refused, a public page pointed at a local network address"); continue; }
      const given = String(it.name || "");
      // "example.org" or "page.php" are not file types: only a known ending names one
      const real = (e) => (e && [].concat(U.VIDEO_EXT, U.AUDIO_EXT, U.IMAGE_EXT, U.DOC_EXT, U.ARCHIVE_EXT, ["vtt", "srt", "ics", "vcf", "html", "m3u8", "mpd"]).includes(e.toLowerCase()) ? e : "");
      let ext = real((given.match(/\.([a-z0-9]{1,5})$/i) || [])[1]) || real(U.pathExt(url));
      if (url.startsWith("data:")) ext = extFromMime(url.slice(5).split(/[;,]/)[0]) || "bin";
      else if (!ext) ext = (await extByAsking(url)) || U.pathExt(url) || (given.match(/\.([a-z0-9]{1,5})$/i) || [])[1] || "";
      // drop the old ending only when it is replaced, so "gutenberg.org" stays readable
      const ending = (given.match(/\.([a-z0-9]{1,5})$/i) || [])[1];
      let stem = U.safeName((ending && real(ending) ? given.slice(0, -ending.length - 1) : given.replace(/\.(php|aspx?|jsp|cgi)$/i, "")) || "file", 120);
      if (ext === "html" && o.items.length > 1) notes.length || notes.push("Some links are web pages: they were saved as .html files.");
      if (o.number) stem = F.numbered(i, list.length, stem);
      i++;
      // converting only ever changes WebP and AVIF in a batch
      const convert = (o.convert === "png" || o.convert === "jpg") && /^(webp|avif)$/i.test(ext) ? o.convert : "";
      if (convert) ext = convert;
      const name = F.uniqueName(stem + (ext ? "." + ext.toLowerCase() : ""), used);
      const path = folder ? folder + "/" + name : name;
      try {
        let id = null;
        if (convert) {
          try { id = await downloadBlob(await convertImage(url, convert), path); }
          catch (e) { notes.push(name + ": could not convert (" + String(e.message || e).slice(0, 60) + "), not saved"); continue; }
        } else if (url.startsWith("data:") && typeof URL.createObjectURL === "function") id = await downloadBlob(await (await fetch(url)).blob(), path);
        else id = await saveUrl(url, path);
        ids.push(id);
        if (id !== -1 && !convert && !url.startsWith("data:") && !/^html?$/i.test(ext)) started.push({ id, url, path, name, at: ids.length - 1 });
        if (o.info) {
          const info = { title: String(it.text || it.alt || stem).slice(0, 300), source: url.startsWith("data:") ? "(drawn in the page)" : url, page: String(it.frameUrl || "").slice(0, 2000), alt: String(it.alt || "").slice(0, 300), saved: new Date().toISOString(), licence: String(o.licence || "not declared by the page").slice(0, 300) };
          await downloadBlob(new Blob([JSON.stringify(info, null, 2)], { type: "application/json" }), path + ".json");
        }
      } catch (e) { errors.push(name + ": " + String(e.message || e).slice(0, 80)); }
    }
    // a link that looks like a file may open a web page (wiki "File:" pages, error pages):
    // do not leave HTML behind under a picture's or document's name
    let pages = 0;
    // look at all of them at once: one after another could take minutes for a large batch
    const answers = await Promise.all(started.map((f) => isWebPage(f.id).catch(() => false)));
    for (const [n, f] of started.entries()) {
      try {
        if (!answers[n]) continue;
        await discard(f.id);
        ids[f.at] = await saveUrl(f.url, f.path.replace(/\.[a-z0-9]{1,5}$/i, "") + ".html");
        pages++;
      } catch (e) { errors.push(f.name + ": " + String(e.message || e).slice(0, 80)); }
    }
    if (pages) notes.push(`${pages} link(s) opened a web page instead of the file named: saved as .html.`);
    return { ok: true, ids, errors, notes };
  }

  // ---------- tabs ----------
  async function windowTabs(tabId) {
    const here = await chrome.tabs.get(tabId);
    const all = await chrome.tabs.query({ windowId: here.windowId });
    return all.filter((t) => U.isHttp(t.url || "")).map((t) => ({ id: t.id, title: String(t.title || t.url).slice(0, 300), url: t.url, selected: !!t.highlighted, current: t.id === tabId }));
  }

  // ---------- stored lists: notes, projects, source log (single writer) ----------
  const STORE = { notes: ["fetchall_notes", 500], projects: ["fetchall_projects", 100], log: ["fetchall_log", 1000] };
  const text = (v, n) => String(v == null ? "" : v).slice(0, n);
  const http = (v) => (U.isHttp(v) ? text(v, 4000) : "");
  const id = (v) => (/^[\w-]{1,40}$/.test(v || "") ? v : U.newId("x"));
  const size = (v) => (Number.isFinite(+v) && +v > 0 ? +v : 0);
  const clean = {
    notes: (n) => (n && (n.quote || n.note) ? { id: id(n.id), url: http(n.url), title: text(n.title, 300), quote: text(n.quote, 5000), note: text(n.note, 2000), time: size(n.time) || Date.now() } : null),
    log: (e) => (e && e.filename ? { id: id(e.id), time: size(e.time) || Date.now(), url: http(e.url), title: text(e.title, 300), kind: text(e.kind, 40), filename: text(e.filename, 400), size: size(e.size), sha256: /^[0-9a-f]{64}$/.test(e.sha256 || "") ? e.sha256 : "" } : null),
    projects: (p) => {
      if (!p || !p.name) return null;
      let budget = 3_000_000; // saved article text kept with the project
      const items = (Array.isArray(p.items) ? p.items : []).slice(0, 300).map((it) => {
        let tree = Array.isArray(it.tree) ? it.tree : null;
        if (tree) { const n = JSON.stringify(tree).length; if (n > budget) tree = null; else budget -= n; }
        return { id: id(it.id), type: ["page", "note", "image", "file", "video"].includes(it.type) ? it.type : "page", title: text(it.title, 300), url: /^data:image\//i.test(it.url || "") ? text(it.url, 300000) : http(it.url), pageUrl: http(it.pageUrl), text: text(it.text, 5000), time: size(it.time) || Date.now(), meta: it.meta && typeof it.meta === "object" && JSON.stringify(it.meta).length < 5000 ? it.meta : null, tree };
      });
      return { id: id(p.id), name: text(p.name, 100), items, time: size(p.time) || Date.now() };
    }
  };
  let chain = Promise.resolve();
  function store(msg) {
    const def = STORE[msg.list];
    if (!def) return Promise.resolve({ ok: false, error: "unknown list" });
    const [key, cap] = def;
    const run = chain.then(async () => {
      let list = (await chrome.storage.local.get(key))[key];
      list = Array.isArray(list) ? list : [];
      if (msg.clear) list = [];
      if (msg.remove) list = list.filter((x) => x.id !== msg.remove);
      if (msg.put) {
        const rec = clean[msg.list](msg.put);
        if (!rec) return { ok: false, error: "nothing to store" };
        const at = list.findIndex((x) => x.id === rec.id);
        if (at >= 0) list[at] = rec; else list.unshift(rec);
      }
      // add items to a project without the panel holding the whole record
      if (msg.append && msg.list === "projects") {
        const at = list.findIndex((x) => x.id === msg.append.id);
        if (at < 0) return { ok: false, error: "project not found" };
        list[at] = clean.projects({ ...list[at], items: [...list[at].items, ...(msg.append.items || [])] });
      }
      await chrome.storage.local.set({ [key]: list.slice(0, cap) });
      return { ok: true };
    });
    chain = run.catch(() => {});
    return run.catch((e) => ({ ok: false, error: String(e.message || e) }));
  }

  // ---------- right-click ----------
  const intent = async (tabId, action, extra) => {
    await chrome.storage.session.set({ fa_intent: { tabId, action, ts: Date.now(), ...extra } });
    await sendPanel(tabId, "show");
  };
  const MENUS = [
    ["fa-x-png", "Save image as PNG", ["image"]],
    ["fa-x-jpg", "Save image as JPG", ["image"]],
    ["fa-x-sel-md", "Save selection as Markdown", ["selection"]],
    ["fa-x-sel-links", "Copy links in selection (FetchAll)", ["selection"]],
    ["fa-x-sel-note", "Add selection to FetchAll notes", ["selection"]],
    ["fa-x-html", "Save page as one HTML file", ["page"]]
  ];
  function setupMenus() {
    for (const [mid, title, contexts] of MENUS) chrome.contextMenus.create({ id: mid, title, contexts }, () => void chrome.runtime.lastError);
  }
  async function menu(info, tab) {
    const mid = info.menuItemId, tabId = tab.id;
    if (mid === "fa-x-png" || mid === "fa-x-jpg") {
      const format = mid.slice(-3);
      try {
        const s = await settings();
        const stem = U.safeName(U.nameFromUrl(info.srcUrl.startsWith("data:") ? "image" : info.srcUrl).replace(/\.[a-z0-9]{1,5}$/i, ""), 120);
        const safe = U.safeFolder(s.saveFolder), folder = safe ? safe + "/" : "";
        await downloadBlob(await convertImage(info.srcUrl, format), folder + stem + "." + format);
      } catch (e) { notify("FetchAll", "Could not convert this image (" + String(e.message || e).slice(0, 100) + "). Use Save image to keep the original."); }
    } else if (mid === "fa-x-sel-md") await intent(tabId, "save-selection");
    else if (mid === "fa-x-sel-links") await intent(tabId, "selection-links");
    else if (mid === "fa-x-sel-note") {
      await store({ list: "notes", put: { quote: info.selectionText, url: info.pageUrl, title: tab.title } });
      notify("FetchAll", "Added to notes (More, Research).");
    } else if (mid === "fa-x-html") await intent(tabId, "save-html");
  }
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (String(info.menuItemId).startsWith("fa-x-") && tab && tab.id >= 0) menu(info, tab).catch((e) => notify("FetchAll", String(e.message || e)));
  });

  // ---------- messages from a registered panel ----------
  async function handle(msg, tabId) {
    switch (msg.kind) {
      case "x-page": return pageOp(tabId, msg.op, msg.args);
      case "x-files": return scanFiles(tabId);
      case "x-save-files": return saveFiles(msg);
      case "x-tabs": return { ok: true, tabs: await windowTabs(tabId) };
      // another tab of the same window, only for the tabs the user ticked
      case "x-tab-op": {
        if (!(await windowTabs(tabId)).some((t) => t.id === msg.tab)) return { ok: false, error: "tab not found" };
        if (msg.op === "mhtml") return savePage(msg.tab);
        return pageOp(msg.tab, msg.op, msg.args);
      }
      case "x-open": {
        const url = String(msg.url || "");
        const ours = url === "reader.html";
        if (!ours && !/^https?:\/\//i.test(url)) return { ok: false, error: "bad address" };
        await chrome.tabs.create({ url: ours ? chrome.runtime.getURL(url) : url });
        return { ok: true };
      }
      case "x-store": return store(msg);
      case "x-tab": {
        const t = await chrome.tabs.get(tabId);
        return { ok: true, incognito: !!t.incognito, url: U.isHttp(t.url || "") ? t.url : "" };
      }
      default: return { ok: false, error: "unknown kind " + msg.kind };
    }
  }

  FA.extrasBg = { handle, setupMenus, saveFiles, scanFiles };
})();
