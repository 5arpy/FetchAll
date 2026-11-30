// FetchAll panel UI (minimal, functional). All download logic is in
// lib/engine.js; all storage writes go through the background (single writer).
// PKG-1B redesigns this file; the contract it relies on is in
// coord/reports/PKG-1A-interface.md.
(function () {
  const U = FA.util;
  const $ = (id) => document.getElementById(id);
  const listEl = $("listEl"), statusEl = $("statusEl"), barEl = $("barEl");
  const bg = (msg) => chrome.runtime.sendMessage(msg).then((r) => r || {}, (e) => ({ ok: false, error: String(e && e.message || e) }));
  const el = (tag, props, kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === "text") n.textContent = v;
      else if (k === "on") for (const [ev, fn] of Object.entries(v)) n.addEventListener(ev, fn);
      else if (k in n && typeof v !== "string") n[k] = v;
      else n.setAttribute(k, v);
    }
    for (const c of [].concat(kids || [])) if (c) n.append(c);
    return n;
  };
  const btn = (text, title, fn, cls) => el("button", { type: "button", text, title: title || "", "aria-label": title || text, class: cls || "", on: { click: fn } });

  let TAB_ID = null, PANEL_ID = null, STANDALONE = false;
  let SETTINGS = U.sanitizeSettings({});
  let VIDEOS = [], PAGE = {}, QUEUE = [], HISTORY = [], PROGRESS = {}, FILES = null;
  let VIEW = "page", HIST_FILTER = "", FILE_FILTER = "all";
  const cards = new Map(); // video url -> {probe, sel, running, prog, error, jobId, res}
  let engine = null, previewHls = null;

  // ---------- boot ----------
  boot();
  async function boot() {
    const hash = new URLSearchParams(location.hash.slice(1));
    const token = hash.get("t");
    const mode = hash.get("m") || "show";
    // keep the token out of history / referrers
    try { history.replaceState(null, "", location.pathname + location.search); } catch {}
    let hello = token ? await bg({ kind: "panel-hello", token }) : { ok: false };
    if (!hello.ok) {
      const prev = sessionStorage.getItem("fa_panel");
      if (prev) hello = await bg({ kind: "panel-hello", resume: prev });
    }
    if (!hello.ok) {
      document.body.replaceChildren(el("p", { class: "status", text: hello.error || "Open FetchAll from its toolbar button." }));
      return;
    }
    TAB_ID = hello.tabId; PANEL_ID = hello.panelId; STANDALONE = hello.standalone;
    try { sessionStorage.setItem("fa_panel", PANEL_ID); } catch {}
    if (STANDALONE) {
      document.body.classList.add("standalone");
      try { const t = await chrome.tabs.get(TAB_ID); $("subEl").textContent = "For tab: " + (t.title || t.url || TAB_ID).slice(0, 80); } catch {}
    }
    const o = await chrome.storage.local.get(["settings", "fetchall_queue", "fetchall_history"]);
    SETTINGS = U.sanitizeSettings(o.settings);
    QUEUE = o.fetchall_queue || [];
    HISTORY = o.fetchall_history || [];
    try { PROGRESS = (await chrome.storage.session.get("fetchall_progress")).fetchall_progress || {}; } catch {}
    engine = FA.engine.create({ tabId: TAB_ID, panelId: PANEL_ID, settings: () => SETTINGS, page: () => PAGE });
    wire();
    fillSettings();
    if (mode === "files") VIEW = "files";
    await refreshVideos();
    render();
    runAutostart();
  }

  function wire() {
    for (const b of document.querySelectorAll("#tabsEl button")) b.onclick = () => setView(b.dataset.tab);
    $("tabsEl").addEventListener("keydown", (e) => {
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      const bs = [...document.querySelectorAll("#tabsEl button")];
      const i = bs.findIndex((b) => b.dataset.tab === VIEW);
      const n = bs[(i + (e.key === "ArrowRight" ? 1 : bs.length - 1)) % bs.length];
      setView(n.dataset.tab); n.focus();
    });
    $("dlAllBtn").onclick = downloadAll;
    $("rescanBtn").onclick = () => rescan(true); // look again without forgetting what was found; Clear does that
    $("clearBtn").onclick = async () => { await bg({ kind: "clear-videos" }); forgetIdleCards(); await refreshVideos(); render(); };
    $("settingsBtn").onclick = () => togglePane("settingsPane", "settingsBtn");
    $("settingsClose").onclick = () => togglePane("settingsPane", "settingsBtn", true);
    $("settingsReset").onclick = async () => { if (confirm("Reset all settings to defaults?")) { await saveSettings(U.sanitizeSettings({})); fillSettings(); } };
    $("helpBtn").onclick = () => togglePane("guidePane");
    $("guideClose").onclick = () => togglePane("guidePane", null, true);
    $("previewClose").onclick = closePreview;
    for (const id of ["optAutoHls", "optHideSmall", "optMinDur", "optTemplate", "optSaveFolder", "optBatchMode", "optBatchConc", "optQualityCap", "optClipMin", "optSaveSubs", "optSaveMeta"])
      $(id).onchange = () => saveSettings(readSettings());
    // live updates from every writer
    chrome.storage.onChanged.addListener((chg, area) => {
      if (area === "local") {
        if (chg.settings) { SETTINGS = U.sanitizeSettings(chg.settings.newValue); fillSettings(); }
        if (chg.fetchall_queue) QUEUE = chg.fetchall_queue.newValue || [];
        if (chg.fetchall_history) HISTORY = chg.fetchall_history.newValue || [];
        if (chg.fetchall_queue && QUEUE.some((i) => i.autostart === TAB_ID)) runAutostart();
        if (VIEW !== "page" && VIEW !== "files") render(); else paintCounts();
      } else if (area === "session") {
        if (chg.fetchall_progress) { PROGRESS = chg.fetchall_progress.newValue || {}; if (VIEW === "queue") paintQueueProgress(); }
        if (chg["tab:" + TAB_ID]) scheduleVideos();
      }
    });
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg && msg.kind === "panel-mode" && msg.tabId === TAB_ID && msg.mode === "files") setView("files");
    });
  }
  function togglePane(id, btnId, close) {
    const p = $(id);
    p.hidden = close ? true : !p.hidden;
    if (btnId) $(btnId).setAttribute("aria-expanded", String(!p.hidden));
    if (!p.hidden) p.querySelector("input,select,button").focus();
  }
  function setView(v) { VIEW = v; render(); if (v === "files" && !FILES) scanFiles(); }

  // ---------- settings ----------
  function fillSettings() {
    const s = SETTINGS;
    $("optAutoHls").checked = s.autoHls; $("optHideSmall").checked = s.hideSmall; $("optMinDur").value = s.minDur;
    $("optTemplate").value = s.template; $("optSaveFolder").value = s.saveFolder; $("optBatchMode").value = s.batchMode;
    $("optBatchConc").value = s.batchConc; $("optQualityCap").value = String(s.qualityCap); $("optClipMin").value = s.clipMin;
    $("optSaveSubs").checked = s.saveSubs; $("optSaveMeta").checked = s.saveMeta;
  }
  function readSettings() {
    return {
      autoHls: $("optAutoHls").checked, hideSmall: $("optHideSmall").checked, minDur: $("optMinDur").value,
      template: $("optTemplate").value, saveFolder: $("optSaveFolder").value, batchMode: $("optBatchMode").value,
      batchConc: $("optBatchConc").value, qualityCap: $("optQualityCap").value, clipMin: $("optClipMin").value,
      saveSubs: $("optSaveSubs").checked, saveMeta: $("optSaveMeta").checked
    };
  }
  async function saveSettings(s) {
    const r = await bg({ kind: "settings-set", settings: s });
    if (r.ok) SETTINGS = r.settings;
    render();
  }

  // ---------- videos ----------
  let vTimer = null;
  function scheduleVideos() { clearTimeout(vTimer); vTimer = setTimeout(async () => { const before = sig(); await refreshVideos(); if (sig() !== before && VIEW === "page") render(); }, 300); }
  const sig = () => VIDEOS.map((v) => v.url + v.duration + v.title + !!v.stale + (cards.get(v.url) && cards.get(v.url).probe ? "p" : "")).join("|");
  async function refreshVideos() {
    const r = await bg({ kind: "get-videos" });
    if (!r.ok) { if (r.code === "NO_PANEL") statusEl.textContent = "This panel lost its connection. Close it and press the toolbar button again."; return; }
    VIDEOS = r.videos || [];
    if (FILES && PAGE.mainUrl && r.page && r.page.mainUrl !== PAGE.mainUrl) FILES = null; // the page moved on: scan again
    PAGE = r.page || {};
    if (SETTINGS.autoHls) {
      for (const v of VIDEOS.filter((x) => x.type === "hls" || x.type === "dash").slice(0, 6)) {
        const c = card(v.url);
        if (c.probe || c.probing) continue;
        c.probing = true;
        engine.probe(v.url, PAGE.url, v.frameId, v.type).then((p) => { c.probe = p; c.probing = false; if (VIEW === "page") render(); });
      }
    }
  }
  function card(url) { let c = cards.get(url); if (!c) { c = {}; cards.set(url, c); } return c; }
  function videoTitle(v) { return U.stripMediaExt(card(v.url).name || v.title || PAGE.title || U.nameFromUrl(v.url)); }
  function jobFor(v, c) {
    const p = c.probe && c.probe.ok ? c.probe : null;
    const variant = p && p.kind === "master" ? (p.variants.find((x) => x.url === c.sel) || p.variants[FA.hls.pickVariantIndex(p.variants, SETTINGS.qualityCap)]) : null;
    return {
      jobId: c.jobId || U.newId("c"),
      type: v.type, mediaUrl: variant ? variant.url : v.url, masterUrl: variant ? v.url : "",
      pageUrl: v.pageUrl || PAGE.url || PAGE.mainUrl || "", filename: videoTitle(v), frameId: v.frameId,
      poster: v.poster || PAGE.image || "", qualityLabel: variant ? variant.label : p && p.kind === "dash" && c.sel ? c.sel + "p" : "", host: U.hostOf(PAGE.mainUrl || PAGE.url || v.url),
      duration: (p && p.duration) || v.duration || 0, height: variant ? variant.h : v.height
    };
  }

  // ---------- render ----------
  function render() {
    // lists are rebuilt on every change: give a focused text box its focus back
    const typing = document.activeElement && document.activeElement.matches("input[type=url],input[type=search]") ? document.activeElement : null;
    draw();
    if (typing && typing.isConnected && document.activeElement !== typing) typing.focus();
  }
  function draw() {
    for (const b of document.querySelectorAll("#tabsEl button")) {
      const on = b.dataset.tab === VIEW;
      b.classList.toggle("on", on); b.setAttribute("aria-selected", String(on)); b.tabIndex = on ? 0 : -1;
    }
    paintCounts();
    barEl.replaceChildren();
    barEl.hidden = VIEW === "page";
    $("dlAllBtn").hidden = VIEW !== "page";
    if (document.activeElement && document.activeElement.classList.contains("rename-input")) return;
    if (VIEW === "queue") return renderQueue();
    if (VIEW === "hist") return renderHistory();
    if (VIEW === "files") return renderFiles();
    renderPage();
  }
  function paintCounts() {
    const pending = QUEUE.filter((i) => i.status === "queued" || i.status === "downloading").length;
    $("qCountEl").textContent = pending ? `(${pending})` : "";
  }
  function thumb(poster, type, dur) {
    const t = el("div", { class: "thumb" });
    if (U.isHttp(poster)) t.append(el("img", { src: poster, alt: "", loading: "lazy", referrerpolicy: "no-referrer" }));
    else t.append(el("span", { class: "nothumb", text: type === "audio" ? "♪" : "▶", "aria-hidden": "true" }));
    t.append(el("span", { class: "badge-type " + type, text: String(type).toUpperCase() }));
    if (dur !== undefined) t.append(el("span", { class: "badge-dur", text: dur > 0 ? U.fmtDur(dur) : (dur === -1 ? "live" : "—") }));
    return t;
  }

  // What the list shows; Download all uses the same set. A running download stays listed even if the page dropped it.
  function visibleVideos() {
    const vis = VIDEOS.filter((v) => !(SETTINGS.hideSmall && v.duration > 0 && v.duration < SETTINGS.minDur));
    for (const [url, c] of cards) if (c.running && c.v && !vis.some((v) => v.url === url)) vis.push(c.v);
    return vis;
  }
  function forgetIdleCards() {
    for (const [url, c] of cards) if (!c.running) cards.delete(url);
  }
  function renderPage() {
    const vis = visibleVideos();
    statusEl.textContent = vis.length ? `${vis.length} item${vis.length > 1 ? "s" : ""} found on this page.` : "Nothing detected yet. Press Play on the page; this list updates by itself.";
    const nodes = [pasteBox()];
    for (const v of vis) nodes.push(videoCard(v));
    listEl.replaceChildren(...nodes);
    paintDownloadAll();
  }
  const picked = () => visibleVideos().filter((v) => card(v.url).picked);
  function paintDownloadAll() {
    const n = picked().length;
    $("dlAllBtn").textContent = n ? `Download selected (${n})` : "Download all";
  }
  let pasteNode = null; // kept across re-renders so a half-typed link is not lost
  function pasteBox() {
    if (pasteNode) return pasteNode;
    const inp = el("input", { type: "url", placeholder: "Paste a media link (.m3u8, .mp4, …)", "aria-label": "Media link", style: "flex:1" });
    const go = async (now) => {
      const url = inp.value.trim();
      if (!U.isHttp(url)) { statusEl.textContent = "Paste a full http(s) link first."; return; }
      const type = U.classify(url).type || (U.kindOf(url) === "link" ? "mp4" : "file");
      const r = await bg({ kind: "queue-add", items: [{ mediaUrl: url, type, pageUrl: PAGE.url || "", filename: U.nameFromUrl(url) }] });
      if (!r.added || !r.added.length) { statusEl.textContent = "That link is already in the queue."; return; }
      inp.value = "";
      setView("queue");
      if (now) runBatch({ ids: r.added });
    };
    inp.onkeydown = (e) => { if (e.key === "Enter") go(false); };
    return (pasteNode = el("div", { class: "qbar" }, [inp, btn("+ Queue", "Add the link to the queue", () => go(false)), btn("Download", "Download the link now", () => go(true), "dl")]));
  }
  function videoCard(v) {
    const c = card(v.url);
    const p = c.probe && c.probe.ok ? c.probe : null;
    const dur = p ? (p.live ? -1 : Math.round(p.duration)) : v.duration;
    const titleEl = el("div", { class: "card-title", text: videoTitle(v), title: videoTitle(v) });
    const metaBits = [];
    if (v.stale) metaBits.push("from an earlier page");
    if (v.width) metaBits.push(v.width + "×" + v.height);
    if (v.size) metaBits.push(U.fmtSize(v.size));
    if (p && p.heights && p.heights.length) metaBits.push("up to " + p.heights[0] + "p");
    if (p && p.audio.length) metaBits.push("separate audio");
    if (p && p.subs.length) metaBits.push(p.subs.length + " subtitle track(s)");
    if (p && p.encrypted) metaBits.push("encrypted: not downloadable");
    const main = el("div", { class: "card-main" }, [titleEl, el("span", { class: "host", text: U.hostOf(PAGE.mainUrl || v.url) }), el("span", { class: "meta", text: metaBits.join(" · ") })]);
    const row = el("div", { class: "row" });
    row.append(btn("✎", "Rename", () => rename(v, titleEl)));
    let sel = null;
    if (p && p.kind === "master" && p.variants.length > 1) {
      sel = el("select", { class: "qsel", "aria-label": "Quality" });
      for (const q of p.variants) {
        const est = U.estBytes(q.bw, p.duration);
        sel.append(el("option", { value: q.url, text: q.label + (est ? " · ~" + U.fmtSize(est) : "") }));
      }
      sel.value = c.sel || p.variants[FA.hls.pickVariantIndex(p.variants, SETTINGS.qualityCap)].url;
      c.sel = sel.value;
      sel.onchange = () => { c.sel = sel.value; };
      row.append(sel);
    }
    if (p && p.kind === "dash" && !p.encrypted && p.heights.length > 1) {
      const q = el("select", { class: "qsel", "aria-label": "Quality" }, p.heights.map((h) => el("option", { value: String(h), text: h + "p" })));
      q.value = c.sel || String(p.heights.find((h) => !SETTINGS.qualityCap || h <= SETTINGS.qualityCap) || p.heights[p.heights.length - 1]);
      c.sel = q.value;
      q.onchange = () => { c.sel = q.value; };
      row.append(q);
    }
    if (visibleVideos().length > 1) {
      const pick = el("input", { type: "checkbox", class: "pick", "aria-label": "Select " + videoTitle(v), title: "Select for “Download selected”" });
      pick.checked = !!c.picked;
      pick.onchange = () => { c.picked = pick.checked; paintDownloadAll(); };
      row.append(pick);
    }
    const dl = btn(c.running ? "Cancel" : "Download", c.running ? "Cancel this download" : "Download", () => (c.running ? engine.cancel(c.jobId) : startCard(v)), c.running ? "" : "dl");
    if (p && p.encrypted) { dl.disabled = true; dl.title = "Encrypted: not downloadable"; }
    row.append(dl, btn("▶", "Preview", () => openPreview(v), "icon-btn"));
    const sub = el("div", { class: "row" });
    sub.append(
      btn("+ Queue", "Add to queue", async (e) => {
        const jb = jobFor(v, c);
        const r = await bg({ kind: "queue-add", items: [{ ...jb, url: v.url }] });
        e.target.textContent = r.added && r.added.length ? "✓ queued" : "already queued";
      }, "mini"),
      btn("Copy link", "Copy the stream link", (e) => copy(e.target, jobFor(v, c).mediaUrl), "mini"),
      ...(p && p.encrypted ? [] : [btn("Copy ffmpeg", "Copy an ffmpeg command (safe to paste)", (e) => copy(e.target, engine.ffmpeg(jobFor(v, c))), "mini")])
    );
    if (p && p.subs.length) sub.append(btn("Subtitles", "Save subtitle tracks as .vtt", async (e) => {
      e.target.disabled = true;
      const n = await engine.downloadSubs(p.subs, videoTitle(v), PAGE.url);
      e.target.textContent = n ? `✓ ${n} saved` : "none readable, retry";
      e.target.disabled = !!n;
    }, "mini"));
    sub.append(btn("Remove", "Remove from list", async () => { await bg({ kind: "remove-video", id: v.id }); cards.delete(v.url); await refreshVideos(); render(); }, "mini"));
    const prog = el("div", { class: "prog" + (c.running ? " on" : ""), role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100" }, [el("i")]);
    const pct = el("div", { class: "pct on" });
    const errBox = el("div", { class: "err", hidden: true });
    main.append(row, sub, prog, pct, errBox);
    const node = el("article", { class: "card", "data-url": v.url, "aria-label": videoTitle(v) }, [thumb(v.poster || PAGE.image, v.type, dur), main]);
    c.paint = () => paintCard(c, prog, pct, errBox);
    c.paint();
    return node;
  }
  function paintCard(c, prog, pct, errBox) {
    const pr = c.prog || {};
    prog.classList.toggle("on", !!c.running);
    prog.firstChild.style.width = (pr.pct || 0) + "%";
    prog.setAttribute("aria-valuenow", String(pr.pct || 0));
    pct.textContent = c.running ? `${pr.pct || 0}% · ${pr.note || ""}${pr.bytes ? " · " + U.fmtSize(pr.bytes) : ""}` : (c.res ? `✓ Saved ${c.res.outName.split(/[\\/]/).pop()} (${U.fmtSize(c.res.size)})` + (c.res.notes.length ? " — " + c.res.notes.join(" ") : "") : "");
    if (c.error && !c.running) {
      const e = c.error;
      errBox.hidden = false;
      errBox.replaceChildren(el("b", { text: e.message }));
      if (e.ffmpeg) errBox.append(el("code", { text: e.ffmpeg }));
      const r = el("div", { class: "err-row" });
      if (e.partial && e.partial.done) r.append(btn(`Resume (${e.partial.done}/${e.partial.total})`, "Continue where it stopped", () => c.retry(), "mini"));
      else if (e.code !== "ENCRYPTED" && e.code !== "DASH") r.append(btn("Retry", "Try again", () => c.retry(), "mini"));
      if (e.ffmpeg) r.append(btn("Copy ffmpeg", "Copy the ffmpeg command", (ev) => copy(ev.target, e.ffmpeg), "mini"));
      r.append(btn("Rescan", "Clear and detect fresh links", rescan, "mini"));
      if (e.diag) r.append(btn("Copy diagnostics", "Copy technical details", (ev) => copy(ev.target, e.diag), "mini"));
      errBox.append(r);
    } else errBox.hidden = true;
  }
  async function startCard(v) {
    const c = card(v.url);
    if (c.running) return;
    const jb = jobFor(v, c);
    c.jobId = jb.jobId;
    c.v = v;
    c.running = true; c.error = null; c.res = null; c.prog = { pct: 0, note: "starting" };
    c.retry = () => startCard(v);
    render();
    try {
      c.res = await engine.downloadAndLog(jb, { onProgress: (p) => { c.prog = p; if (c.paint) c.paint(); } });
    } catch (e) { c.error = e.code === "CANCELLED" ? null : e; }
    c.running = false;
    if (VIEW === "page") render();
  }
  function rename(v, titleEl) {
    const c = card(v.url);
    const input = el("input", { class: "rename-input", value: videoTitle(v), "aria-label": "File name" });
    titleEl.replaceWith(input);
    input.focus(); input.select();
    let done = false;
    const commit = (keep) => { if (done) return; done = true; if (keep && input.value.trim()) c.name = U.safeName(input.value.trim()); input.blur(); render(); };
    input.onkeydown = (e) => { if (e.key === "Enter") commit(true); if (e.key === "Escape") commit(false); };
    input.onblur = () => commit(true);
  }
  async function downloadAll() {
    const all = visibleVideos(), current = all.filter((v) => !v.stale);
    const chosen = picked();
    const items = (chosen.length ? chosen : current.length ? current : all).map((v) => ({ ...jobFor(v, card(v.url)), url: v.url }));
    if (!items.length) return;
    for (const v of chosen) card(v.url).picked = false;
    const r = await bg({ kind: "queue-add", items });
    setView("queue");
    const ids = (r.added || []).concat(r.dup || []);
    if (ids.length) runBatch({ ids });
  }
  async function rescan(keep) {
    statusEl.textContent = (keep === true ? "Looking again…" : "Cleared.") + " Play the video a few seconds if something is missing.";
    if (keep !== true) forgetIdleCards();
    await bg({ kind: "rescan", keep: keep === true });
    setTimeout(async () => { await refreshVideos(); render(); }, 2500);
  }

  // ---------- queue ----------
  async function runBatch(opts) {
    const r = engine.runQueue({ ...opts, onEvent: (ev) => { if (ev.type !== "progress") render(); } });
    render();
    await r;
    render();
  }
  async function runAutostart() {
    if (engine.batch.running || !QUEUE.some((i) => i.autostart === TAB_ID)) return;
    setView("queue");
    runBatch({ autostartOnly: true });
  }
  function renderQueue() {
    const b = engine.batch;
    const pending = QUEUE.filter((i) => i.status === "queued" || i.status === "error").length;
    if (!b.running) barEl.append(btn(`Download all (${pending})`, "Download every queued and failed item", () => runBatch({ includeErrors: true }), "dl"));
    else barEl.append(
      btn(b.paused ? "Resume" : "Pause", "Pause between files", () => { engine.pauseQueue(); render(); }),
      btn("Cancel", "Stop running and remaining files", () => { engine.cancelQueue(); render(); })
    );
    const mode = el("select", { "aria-label": "Batch mode" }, [el("option", { value: "seq", text: "One at a time" }), el("option", { value: "par", text: "Parallel" })]);
    mode.value = SETTINGS.batchMode;
    mode.onchange = () => saveSettings({ ...SETTINGS, batchMode: mode.value });
    barEl.append(mode);
    if (QUEUE.some((i) => i.status === "done")) barEl.append(btn("Clear finished", "Remove finished items", () => bg({ kind: "queue-clear", which: "done" })));
    barEl.append(btn("Export", "Save queue and history as a JSON file", exportLib), btn("Import", "Load a FetchAll JSON file", importLib));
    if (QUEUE.some((i) => i.interrupted && i.status === "queued") && !b.running) barEl.append(el("span", { class: "qnote-inline", text: "Some downloads were interrupted (page left or browser closed). Download all resumes them." }));
    barEl.append(el("span", { class: "qnote-inline", text: "Saves to Downloads/" + (SETTINGS.saveFolder ? SETTINGS.saveFolder + "/" : "") }));
    statusEl.textContent = QUEUE.length ? `${QUEUE.length} in queue` : "";
    if (!QUEUE.length) return listEl.replaceChildren(el("div", { class: "empty", text: "Queue is empty. Use + Queue on any item, or paste a link on the Media tab." }));
    listEl.replaceChildren(...QUEUE.map(queueCard));
  }
  function queueCard(it) {
    const pr = PROGRESS[it.id];
    const mine = it.owner && it.owner.panelId === PANEL_ID;
    const status = it.status === "downloading" ? (mine ? "downloading" : "downloading in another tab") : it.status === "done" ? "✓ done" : it.status === "error" ? "✗ " + it.error : it.interrupted ? "queued (interrupted)" : "queued";
    const main = el("div", { class: "card-main" }, [
      el("div", { class: "card-title", text: it.filename, title: it.filename }),
      el("span", { class: "host", text: it.host }),
      el("span", { class: "meta", text: [it.qualityLabel, it.estSize ? "~" + U.fmtSize(it.estSize) : "", it.result && it.result.size ? U.fmtSize(it.result.size) : ""].filter(Boolean).join(" · ") })
    ]);
    const row = el("div", { class: "row" });
    if ((it.status === "queued" || it.status === "error") && !engine.batch.running) row.append(btn(it.status === "error" ? "Retry" : "Download", "Download this item now", () => runBatch({ ids: [it.id] }), "dl mini"));
    if (it.status === "downloading" && mine) row.append(btn("Cancel", "Cancel this item", () => engine.cancel("q:" + it.id), "mini"));
    if (it.status === "done" && Number.isInteger(it.downloadId)) row.append(btn("Show file", "Show in folder", () => chrome.downloads.show(it.downloadId), "mini"));
    if (it.status === "done") row.append(btn("Again", "Download again", () => bg({ kind: "queue-retry", ids: [it.id] }), "mini"));
    if (it.status !== "downloading") row.append(btn("Remove", "Remove from queue", () => bg({ kind: "queue-remove", ids: [it.id] }), "mini"));
    const prog = el("div", { class: "prog" + (it.status === "downloading" ? " on" : ""), role: "progressbar" }, [el("i", { style: `width:${pr ? (pr.total ? Math.round(pr.done / pr.total * 100) : 0) : it.status === "done" ? 100 : 0}%` })]);
    const pct = el("div", { class: "pct on", text: status + (pr && it.status === "downloading" ? " · " + pr.note : "") });
    main.append(row, prog, pct);
    if (it.result && it.result.notes && it.result.notes.length) main.append(el("div", { class: "qnote", text: it.result.notes.join(" ") }));
    return el("article", { class: "card", "data-id": it.id }, [thumb(it.poster, it.type, it.duration), main]);
  }
  function paintQueueProgress() {
    for (const it of QUEUE) {
      const pr = PROGRESS[it.id];
      const n = listEl.querySelector(`[data-id="${it.id}"]`);
      if (!n || !pr || it.status !== "downloading") continue;
      n.querySelector(".prog i").style.width = (pr.total ? Math.round(pr.done / pr.total * 100) : 0) + "%";
      n.querySelector(".pct").textContent = "downloading · " + pr.note;
    }
  }
  async function exportLib() {
    const r = await bg({ kind: "library-export" });
    if (!r.ok) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(r.data, null, 2)], { type: "application/json" }));
    chrome.downloads.download({ url, filename: U.savePath(SETTINGS.saveFolder, "fetchall-library-" + new Date().toISOString().slice(0, 10), "json"), saveAs: false, conflictAction: "uniquify" }).finally(() => setTimeout(() => URL.revokeObjectURL(url), 5000));
  }
  function importLib() {
    const f = el("input", { type: "file", accept: "application/json,.json" });
    f.onchange = async () => {
      try {
        const text = await f.files[0].text();
        if (text.length > 20_000_000) throw new Error("file too large");
        const r = await bg({ kind: "library-import", data: JSON.parse(text) });
        statusEl.textContent = r.ok ? `Imported ${r.queue} queue item(s) and ${r.history} history entr${r.history === 1 ? "y" : "ies"}.` : "Import failed: " + r.error;
      } catch (e) { statusEl.textContent = "Import failed: not a FetchAll library file."; }
    };
    f.click();
  }

  // ---------- history ----------
  let histSearch = null;
  function renderHistory() {
    const q = histSearch || (histSearch = el("input", { type: "search", placeholder: "Search history", "aria-label": "Search history", value: HIST_FILTER }));
    q.oninput = () => { HIST_FILTER = q.value.trim().toLowerCase(); renderHistoryList(); };
    barEl.append(q, btn("Clear history", "Delete all history entries", () => { if (confirm("Delete all history?")) bg({ kind: "history-clear" }); }));
    renderHistoryList();
  }
  function renderHistoryList() {
    const items = HISTORY.filter((h) => !HIST_FILTER || (h.filename + " " + h.host + " " + h.url).toLowerCase().includes(HIST_FILTER)).slice(0, 200);
    statusEl.textContent = !HISTORY.length ? "" : `${HISTORY.length} entries` + (items.length === 200 ? ", newest 200 shown: search to find older ones" : "");
    if (!items.length) return listEl.replaceChildren(el("div", { class: "empty", text: HISTORY.length ? "No matches." : "Finished downloads appear here." }));
    listEl.replaceChildren(...items.map((h) => {
      const row = el("div", { class: "row" });
      row.append(btn("Re-download", "Queue this again", async () => { const r = await bg({ kind: "history-requeue", id: h.id }); statusEl.textContent = r.ok ? "Queued again." : "Already queued."; }, "mini"));
      if (Number.isInteger(h.downloadId)) row.append(btn("Show file", "Show in folder", () => chrome.downloads.show(h.downloadId), "mini"));
      row.append(btn("Copy link", "Copy source link", (e) => copy(e.target, h.url), "mini"), btn("Remove", "Remove entry", () => bg({ kind: "history-remove", ids: [h.id] }), "mini"));
      const date = new Date(h.date);
      return el("article", { class: "card" }, [
        thumb("", h.type, undefined),
        el("div", { class: "card-main" }, [
          el("div", { class: "card-title", text: (h.status === "done" ? "✓ " : "✗ ") + h.filename.split(/[\\/]/).pop() }),
          el("span", { class: "host", text: h.host }),
          el("span", { class: "meta", text: [date.toLocaleString(), U.fmtSize(h.size), h.via, h.error].filter(Boolean).join(" · ") }),
          h.notes && h.notes.length ? el("div", { class: "qnote", text: h.notes.join(" ") }) : null,
          row
        ])
      ]);
    }));
  }

  // ---------- files (images, documents, links, whole page) ----------
  async function scanFiles() {
    statusEl.textContent = "Scanning the page…";
    const r = await bg({ kind: "scan-files" });
    FILES = r.ok ? r.items : [];
    if (VIEW === "files") render();
    if (!r.ok) statusEl.textContent = r.error;
  }
  function renderFiles() {
    const kinds = ["all", "image", "video", "audio", "document", "archive", "link"];
    const items = (FILES || []).filter((f) => FILE_FILTER === "all" || f.kind === FILE_FILTER);
    const counts = {};
    for (const f of FILES || []) counts[f.kind] = (counts[f.kind] || 0) + 1;
    const sel = el("select", { "aria-label": "Show" }, kinds.map((k) => el("option", { value: k, text: k === "all" ? `All (${(FILES || []).length})` : `${k[0].toUpperCase() + k.slice(1)}s (${counts[k] || 0})` })));
    sel.value = FILE_FILTER;
    sel.onchange = () => { FILE_FILTER = sel.value; render(); };
    const checked = () => [...listEl.querySelectorAll("input[type=checkbox]:checked")].map((x) => items[+x.dataset.i]).filter(Boolean);
    barEl.append(
      sel,
      btn("Select all", "Select every listed file", () => listEl.querySelectorAll("input[type=checkbox]").forEach((x) => (x.checked = true))),
      btn("Download selected", "Save the selected files", async () => {
        const list = checked();
        if (!list.length) { statusEl.textContent = "Select some files first."; return; }
        const host = U.hostOf(PAGE.mainUrl || PAGE.url || "") || "page";
        const r = await bg({ kind: "download-files", items: list, subfolder: host });
        statusEl.textContent = `Started ${r.ids ? r.ids.length : 0} download(s)` + (r.errors && r.errors.length ? `, ${r.errors.length} failed` : "") + ".";
      }, "dl"),
      btn("Copy links", "Copy the selected (or all listed) links", (e) => copy(e.target, (checked().length ? checked() : items).map((f) => f.url).join("\n"))),
      btn("Save page", "Save this whole page as one .mhtml file", async (e) => {
        e.target.disabled = true; statusEl.textContent = "Saving the page…";
        const r = await bg({ kind: "save-page" });
        statusEl.textContent = r.ok ? "Page saved: " + r.filename : "Not saved: " + r.error;
        e.target.disabled = false;
      }),
      btn("↻", "Scan again", scanFiles)
    );
    if (!FILES) { listEl.replaceChildren(el("div", { class: "empty", text: "Scanning…" })); return; }
    statusEl.textContent = items.length > 600 ? `600 of ${items.length} shown. Filter to see the rest; selecting all covers only what is shown.` : `${items.length} shown.`;
    if (!items.length) return listEl.replaceChildren(el("div", { class: "empty", text: "Nothing of this kind on the page." }));
    const grid = el("div", { class: "files" });
    items.slice(0, 600).forEach((f, i) => {
      const cb = el("input", { type: "checkbox", "data-i": String(i), "aria-label": "Select " + f.name });
      const pic = f.kind === "image" ? el("img", { src: f.url, alt: f.alt || "", loading: "lazy", referrerpolicy: "no-referrer" }) : el("span", { class: "fkind", text: f.kind });
      grid.append(el("label", { class: "file", title: f.url }, [cb, pic, el("span", { class: "fname", text: f.name + (f.w ? ` (${f.w}×${f.h})` : "") })]));
    });
    listEl.replaceChildren(grid);
  }

  // ---------- preview ----------
  function openPreview(v) {
    closePreview();
    const vid = $("previewVideo");
    $("previewWrap").hidden = false;
    const note = (t) => { $("previewNote").textContent = t; $("previewNote").hidden = !t; };
    note("");
    const url = (cards.get(v.url) || {}).sel || v.url;
    if (v.type === "hls" && window.Hls && window.Hls.isSupported()) {
      previewHls = new window.Hls({ maxBufferLength: 20 });
      previewHls.on(window.Hls.Events.ERROR, (e, d) => { if (d && d.fatal) note("The host blocks preview here; Download may still work."); });
      previewHls.loadSource(url);
      previewHls.attachMedia(vid);
    } else vid.src = url;
    vid.play().catch(() => {});
  }
  function closePreview() {
    if (previewHls) { try { previewHls.destroy(); } catch {} previewHls = null; }
    const vid = $("previewVideo");
    try { vid.pause(); } catch {}
    vid.removeAttribute("src"); vid.load();
    $("previewWrap").hidden = true;
  }

  // Leaving or reloading the page ends in-page downloads, so let the browser ask first.
  const busy = () => [...cards.values()].some((c) => c.running) || !!(engine && engine.batch.running);
  window.addEventListener("beforeunload", (e) => { if (busy()) { e.preventDefault(); e.returnValue = ""; } });

  async function copy(target, text) {
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; }
    catch {
      const ta = el("textarea", { style: "position:fixed;opacity:0" });
      ta.value = text; document.body.append(ta); ta.select();
      try { ok = document.execCommand("copy"); } catch {}
      ta.remove();
    }
    if (target) { const old = target.textContent; target.textContent = ok ? "✓ copied" : "copy failed"; setTimeout(() => (target.textContent = old), 1300); }
  }

  // test hook (used by tests/e2e only; harmless in production)
  window.__fa = { get engine() { return engine; }, get tabId() { return TAB_ID; }, refreshVideos, get videos() { return VIDEOS; } };
})();
