// FetchAll panel: boot, shared helpers, settings and the Videos view.
// Queue and History are in panel-views.js, per-video tools in panel-media.js.
// All download logic is in lib/engine.js; all storage writes go through the
// background (single writer).
(function () {
  const U = FA.util, W = FA.words;
  const $ = (id) => document.getElementById(id);
  const listEl = $("listEl"), statusEl = $("statusEl"), barEl = $("barEl"), askEl = $("askEl");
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
  // a button on one item: screen readers hear which item it belongs to
  const act = (text, title, name, fn, cls) => {
    const b = btn(text, title, fn, cls);
    b.setAttribute("aria-label", text.replace(/^[^\p{L}\p{N}]+/u, "") + (text.length < 3 ? title : "") + ": " + name);
    b.dataset.act = title || text;
    return b;
  };

  let TAB_ID = null, PANEL_ID = null, STANDALONE = false, PRIVATE = false;
  let SETTINGS = U.sanitizeSettings({});
  let VIDEOS = [], PAGE = {}, QUEUE = [], HISTORY = [], PROGRESS = {}, SITE_Q = {}, OFF = "", FOLDED = 0, TAB_URL = "", FOLDER = "";
  let VIEW = "page", showAll = false;
  const filter = { text: "", type: "", length: 0 };
  const cards = new Map(); // video url -> {probe, sel, running, prog, error, jobId, res}
  let engine = null;

  // ---------- messages to the user ----------
  let sayTimer = null;
  // tone: "" | "warn" | "error" | "good"; transient messages fall back to the view's own line
  function say(text, tone, keep) {
    clearTimeout(sayTimer);
    statusEl.textContent = text || "";
    statusEl.className = "status" + (tone ? " " + tone : "");
    if (text && !keep) sayTimer = setTimeout(() => { statusEl.className = "status"; if (VIEW === "page") statusEl.textContent = summary(); }, 7000);
  }
  function undoBar(message, undo) {
    const done = () => { clearTimeout(timer); box.remove(); };
    const box = el("div", { class: "toast", role: "status" }, [el("span", { text: message }), btn("Undo", "Undo", async () => { done(); await undo(); })]);
    const timer = setTimeout(done, 6000);
    askEl.querySelectorAll(".toast").forEach((n) => n.remove());
    askEl.append(box);
  }
  // a question inside the panel (browser dialogs from a framed panel are unreliable)
  function ask(message, choices, extra) {
    askEl.querySelectorAll(".ask").forEach((n) => n.remove());
    return new Promise((resolve) => {
      const done = (v) => { box.remove(); resolve(v); };
      const box = el("div", { class: "ask", role: "alertdialog", "aria-label": "Please confirm" }, [
        el("span", { text: message }),
        extra || null,
        el("div", { class: "row" }, choices.map(([text, value], i) => btn(text, text, () => done(value), i ? "" : "dl")).concat(btn("Cancel", "Cancel", () => done(null), "ask-no")))
      ]);
      box.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); done(null); } });
      askEl.append(box);
      box.querySelector(".ask-no").focus();
    });
  }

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
      document.body.replaceChildren(
        el("p", { class: "status", text: hello.error || "This panel has expired. Close it and press the FetchAll toolbar button again." }),
        el("p", { class: "status" }, [btn("Reload this panel", "Reload this panel", () => location.reload(), "wide")])
      );
      return;
    }
    TAB_ID = hello.tabId; PANEL_ID = hello.panelId; STANDALONE = hello.standalone;
    try { PRIVATE = !!(await chrome.tabs.get(TAB_ID)).incognito; } catch {}
    try { sessionStorage.setItem("fa_panel", PANEL_ID); } catch {}
    // inside the page's frame the title bar already names the panel: one row of tabs is enough
    if (!STANDALONE) {
      document.body.classList.add("framed");
      for (const [id, name] of [["settingsBtn", "Settings"], ["helpBtn", "Help"]]) { $(id).title = name; $(id).setAttribute("aria-label", name); }
    } else {
      document.body.classList.add("standalone");
      try { const t = await chrome.tabs.get(TAB_ID); $("subEl").textContent = "For tab: " + (t.title || t.url || TAB_ID).slice(0, 80); } catch {}
    }
    const o = await chrome.storage.local.get(["settings", "fetchall_queue", "fetchall_history", "fetchall_sitequality"]);
    SETTINGS = U.sanitizeSettings(o.settings);
    QUEUE = o.fetchall_queue || [];
    HISTORY = o.fetchall_history || [];
    SITE_Q = o.fetchall_sitequality || {};
    try { PROGRESS = (await chrome.storage.session.get("fetchall_progress")).fetchall_progress || {}; } catch {}
    engine = FA.engine.create({ tabId: TAB_ID, panelId: PANEL_ID, settings: () => SETTINGS, page: () => PAGE });
    // what the other panel files use
    FA.panel = {
      bg, el, btn, act, copy, say, ask, undoBar, thumb, listEl, barEl, statusEl, askEl, setView, render, jobFor, card, videoTitle, startCard, cards, runBatch, saveSettings, openPlayer,
      tabId: TAB_ID, panelId: PANEL_ID, standalone: STANDALONE,
      get view() { return VIEW; }, get settings() { return SETTINGS; }, get page() { return PAGE; }, get videos() { return VIDEOS; },
      get engine() { return engine; }, get queue() { return QUEUE; }, get history() { return HISTORY; }, get progress() { return PROGRESS; }, get tabUrl() { return TAB_URL; }, get folder() { return FOLDER; }
    };
    applyLook();
    wire();
    fillSettings();
    if (mode === "files" || mode === "queue" || mode === "hist") VIEW = mode;
    if (mode === "run") VIEW = "queue";
    await refreshVideos();
    render();
    if (VIEW === "files") FA.filesView.enter();
    FA.moreView.init();
    FA.media.init();
    if (mode === "run") {
      const ids = (await chrome.storage.session.get("fa_run")).fa_run;
      await chrome.storage.session.remove("fa_run");
      if (Array.isArray(ids) && ids.length) runBatch({ ids });
    }
    runAutostart();
    setInterval(activity, 1500);
  }

  function applyLook() {
    const root = document.documentElement;
    root.dataset.theme = SETTINGS.theme;
    document.body.classList.toggle("big-text", SETTINGS.textSize >= 130);
    document.body.style.zoom = SETTINGS.textSize === 100 ? "" : String(SETTINGS.textSize / 100);
  }

  function wire() {
    const tabButtons = () => [...document.querySelectorAll("#tabsEl button")];
    for (const b of tabButtons()) b.onclick = () => setView(b.dataset.tab);
    $("tabsEl").addEventListener("keydown", (e) => {
      const bs = tabButtons(), i = bs.findIndex((b) => b.dataset.tab === VIEW);
      const to = e.key === "ArrowRight" ? (i + 1) % bs.length : e.key === "ArrowLeft" ? (i + bs.length - 1) % bs.length : e.key === "Home" ? 0 : e.key === "End" ? bs.length - 1 : -1;
      if (to < 0) return;
      e.preventDefault();
      setView(bs[to].dataset.tab); bs[to].focus();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (!$("settingsPane").hidden) togglePane("settingsPane", "settingsBtn", true);
      else if (!$("guidePane").hidden) togglePane("guidePane", "helpBtn", true);
      else FA.media.closeSlot();
    });
    $("dlAllBtn").onclick = downloadAll;
    $("rescanBtn").onclick = () => rescan(true); // look again without forgetting what was found; Clear does that
    $("clearBtn").onclick = async () => {
      const idle = visibleVideos().filter((v) => !card(v.url).running).length;
      if (idle && !(await ask(`Clear ${idle} item${idle > 1 ? "s" : ""} from this list? Downloads in progress are kept.`, [["Clear", true]]))) return;
      await bg({ kind: "clear-videos" }); forgetIdleCards(); await refreshVideos(); render();
      say("Cleared. Play the video again to bring items back.");
    };
    $("settingsBtn").onclick = () => togglePane("settingsPane", "settingsBtn");
    $("folderBtn").onclick = $("folderBarOther").onclick = () => bg({ kind: "folder-open" });
    $("folderBarGo").onclick = () => bg({ kind: !FA.folder.canPick() && navigator.brave ? "save-setting-open" : "folder-open" });
    $("folderBarNo").onclick = async () => { await chrome.storage.local.set({ fetchall_folder_later: true }); paintFolder(); };
    window.addEventListener("focus", () => paintFolder());
    paintFolder();
    $("settingsClose").onclick = () => togglePane("settingsPane", "settingsBtn", true);
    $("settingsReset").onclick = async () => { if (await ask("Reset all settings to their defaults? This includes the save folder, name template, folder rules and the sites you switched off or on.", [["Reset", true]])) { await saveSettings(U.sanitizeSettings({})); fillSettings(); say("Settings reset.", "good"); } };
    $("siteSwitch").onclick = () => switchSite(!OFF);
    $("helpBtn").onclick = () => togglePane("guidePane", "helpBtn");
    $("guideClose").onclick = () => togglePane("guidePane", "helpBtn", true);
    for (const node of document.querySelectorAll("#settingsPane [id^=opt]")) node.onchange = async () => {
      const next = readSettings();
      await saveSettings(next);
      // a typed C:\... path becomes a folder inside Downloads: say so
      const typed = String(next.saveFolder || "").trim().replace(/\/+$/, ""), used = U.sanitizeSettings(next).saveFolder;
      if (node.id === "optSaveFolder" && typed && typed !== used) say(`Files can only go inside your Downloads folder. Using: Downloads/${used}`, "warn");
    };
    $("optTemplate").oninput = previewName;
    // live updates from every writer
    chrome.storage.onChanged.addListener((chg, area) => {
      if (area === "local") {
        if (chg.fetchall_folder) paintFolder();
        // the quality shown on a card follows the setting, so draw the cards again
        if (chg.settings) { SETTINGS = U.sanitizeSettings(chg.settings.newValue); applyLook(); fillSettings(); }
        if (chg.fetchall_queue) QUEUE = chg.fetchall_queue.newValue || [];
        if (chg.fetchall_history) HISTORY = chg.fetchall_history.newValue || [];
        if (chg.fetchall_sitequality) SITE_Q = chg.fetchall_sitequality.newValue || {};
        if (chg.fetchall_queue && QUEUE.some((i) => i.autostart === TAB_ID)) runAutostart();
        // another panel may have changed the settings: ask again what is listed here
        if (chg.settings) refreshVideos().then(render);
        else if (VIEW === "queue" || VIEW === "hist") render();
        else paintCounts();
      } else if (area === "session") {
        if (chg.fetchall_progress) { PROGRESS = chg.fetchall_progress.newValue || {}; if (VIEW === "queue") FA.views.paintQueue(); }
        if (chg["tab:" + TAB_ID]) scheduleVideos();
      }
    });
    chrome.runtime.onMessage.addListener((msg, sender) => {
      if (msg && msg.kind === "panel-mode" && msg.tabId === TAB_ID && ["files", "queue"].includes(msg.mode)) setView(msg.mode);
      if (msg && msg.kind === "player-click" && sender.tab && sender.tab.id === TAB_ID) selectFromPlayer(msg.src);
    });
  }
  function togglePane(id, btnId, close) {
    for (const other of ["settingsPane", "guidePane"]) if (other !== id && !$(other).hidden) togglePane(other, other === "settingsPane" ? "settingsBtn" : "helpBtn", true);
    const p = $(id);
    const was = !p.hidden;
    p.hidden = close ? true : !p.hidden;
    $(btnId).setAttribute("aria-expanded", String(!p.hidden));
    // settings and help replace the list instead of pushing it out of sight
    document.body.classList.toggle("pane-open", !p.hidden);
    if (!p.hidden) { if (id === "settingsPane") fillSettings(); scrollTo(0, 0); p.querySelector("summary,input,select,button").focus({ preventScroll: true }); }
    else if (was && p.contains(document.activeElement)) $(btnId).focus();
  }
  function setView(v) {
    for (const [id, b] of [["settingsPane", "settingsBtn"], ["guidePane", "helpBtn"]]) if (!$(id).hidden) togglePane(id, b, true);
    VIEW = v;
    // an open question is answered "cancel"; an Undo stays its few seconds
    askEl.querySelectorAll(".ask .ask-no").forEach((b) => b.click());
    askEl.querySelectorAll(":scope > :not(.toast)").forEach((n) => n.remove());
    render(); if (v === "files") FA.filesView.enter(); }

  // ---------- settings ----------
  const NUMERIC = ["optMinDur", "optBatchConc", "optClipMin", "optSpeedLimit", "optQualityCap", "optTextSize"];
  const key = (id) => id.charAt(3).toLowerCase() + id.slice(4);
  // what a file would be called with the template as typed
  function previewName() {
    const title = PAGE.title || "Episode 7";
    $("templatePreview").textContent = "Example: " + U.applyTemplate($("optTemplate").value, { ...W.episodeOf(title), title, host: U.hostOf(PAGE.mainUrl || "") || "example.com", date: new Date().toISOString().slice(0, 10), time: new Date().toTimeString().slice(0, 5).replace(":", "-"), quality: "720p" }) + ".mp4";
  }
  // which folder files go into; one banner until a folder is chosen or put off
  async function paintFolder() {
    const F = FA.folder, can = F.canPick();
    const s = await F.state();
    FOLDER = s.access === "none" ? "" : s.name;
    const brave = !!navigator.brave;
    $("folderBtn").textContent = !can ? "Stop the \"Save as\" window…" : s.handle ? "Change the save folder…" : "Choose a folder to save into…";
    $("folderState").textContent = !can ? (brave ? "Brave asks where to save until you switch that off." : "If your browser asks where to save, only its own settings can stop it.")
      : !s.handle ? "Files written into a chosen folder never open a \"Save as\" window."
      : s.access === "granted" ? `Saving into the folder "${s.name}". The browser does not ask.` : `The folder "${s.name}" needs one click to allow saving again.`;
    const later = (await chrome.storage.local.get("fetchall_folder_later")).fetchall_folder_later;
    const need = s.handle && can ? s.access !== "granted" : !later;
    $("folderBar").hidden = !need;
    if (!need) return;
    const allow = can && !!s.handle;
    $("folderBarText").textContent = allow ? `Allow saving into "${s.name}" again.`
      : can ? "Does your browser ask \"Save as\" for every file? Choose a folder once and it will not."
      : brave ? "To stop Brave asking where to save every file, switch off \"Ask where to save each file\"."
      : "If your browser asks where to save every file, switch that off in its download settings.";
    $("folderBarGo").textContent = allow ? "Allow" : can ? "Choose folder" : brave ? "Open that setting" : "How";
    $("folderBarOther").hidden = can || !brave;
    $("folderBarNo").hidden = allow;
    $("folderBarNo").textContent = can ? "Not now" : "Done";
  }

  function fillSettings() {
    for (const node of document.querySelectorAll("#settingsPane [id^=opt]")) {
      const value = SETTINGS[key(node.id)];
      if (node.type === "checkbox") node.checked = !!value;
      else if (document.activeElement !== node) node.value = String(value);
    }
    $("optBatchConc").disabled = SETTINGS.batchMode !== "par";
    const host = U.hostOf(PAGE.mainUrl || TAB_URL || "");
    $("siteSwitch").hidden = !host;
    $("siteSwitch").textContent = (OFF && OFF !== "click" ? "Switch FetchAll on for " : "Switch FetchAll off for ") + host.replace(/:\d+$/, "");
    previewName();
  }
  function readSettings() {
    const out = { ...SETTINGS };
    for (const node of document.querySelectorAll("#settingsPane [id^=opt]")) out[key(node.id)] = node.type === "checkbox" ? node.checked : NUMERIC.includes(node.id) ? Number(node.value) : node.value;
    return out;
  }
  async function saveSettings(s) {
    const r = await bg({ kind: "settings-set", settings: s });
    if (!r.ok) return say("Settings were not saved: " + r.error, "error");
    SETTINGS = r.settings;
    applyLook();
    fillSettings();
    await refreshVideos();
    render();
    if (!$("settingsPane").hidden) say("Saved.", "good");
  }
  async function switchSite(off) {
    const host = U.hostOf(PAGE.mainUrl || TAB_URL || "").replace(/:\d+$/, "");
    if (!host) return;
    const without = (text) => W.hostList(text).filter((h) => h !== host);
    const offList = without(SETTINGS.offSites), onList = without(SETTINGS.onSites);
    if (off && OFF !== "you" && OFF !== "sensitive") offList.push(host); else onList.push(host);
    await saveSettings({ ...SETTINGS, offSites: offList.join("\n"), onSites: onList.join("\n") });
    await bg({ kind: "rescan", keep: true });
    say(OFF ? `FetchAll is now off for ${host}.` : `FetchAll is on for ${host}. Press Play, or reload the page.`, "good");
  }

  // ---------- videos ----------
  let vTimer = null;
  function scheduleVideos() { clearTimeout(vTimer); vTimer = setTimeout(async () => { const before = sig(); await refreshVideos(); if (sig() !== before && VIEW === "page") render(); }, 300); }
  const sig = () => OFF + VIDEOS.map((v) => v.url + v.duration + v.title + !!v.stale + (cards.get(v.url) && cards.get(v.url).probe ? "p" : "")).join("|");
  async function refreshVideos() {
    const r = await bg({ kind: "get-videos" });
    if (!r.ok) { if (r.code === "NO_PANEL") say("This panel lost its connection. Close it and press the toolbar button again.", "error", true); return; }
    VIDEOS = r.videos || [];
    OFF = r.off || ""; FOLDED = r.hidden || 0;
    if (PAGE.mainUrl && r.page && r.page.mainUrl !== PAGE.mainUrl) { FA.filesView.pageChanged(); FA.media.pageChanged(); } // the page moved on: scan again
    PAGE = r.page || {};
    const t = await bg({ kind: "x-tab" });
    if (t.ok) TAB_URL = t.url;
    if (SETTINGS.autoHls) probeNext();
  }
  // Read every playlist once (so renditions fold under their master), three at a time,
  // oldest first: a player asks for the master before anything else.
  let probing = 0, probed = 0;
  function probeNext() {
    const todo = VIDEOS.filter((x) => (x.type === "hls" || x.type === "dash") && !card(x.url).probe && !card(x.url).probing).sort((a, b) => a.firstSeen - b.firstSeen);
    while (probing < 3 && probed < 60 && todo.length) {
      const v = todo.shift(), c = card(v.url);
      c.probing = true; probing++; probed++;
      engine.probe(v.url, v.pageUrl || PAGE.url, v.frameId, v.type).then(async (p) => {
        await refreshVideos(); // the list is folded before the card shows what was read
        c.probe = p; c.probing = false; probing--;
        probeNext();
        c.weighing = !!(p && p.ok);
        if (VIEW === "page") render();
        // the real sizes arrive a moment later
        try { await engine.weigh(p, v.pageUrl || PAGE.url, v.frameId); }
        finally { c.weighing = false; if (VIEW === "page") render(); }
      });
    }
  }
  function card(url) { let c = cards.get(url); if (!c) { c = {}; cards.set(url, c); } return c; }
  function videoTitle(v) {
    const c = card(v.url);
    if (c.name) return U.stripMediaExt(c.name);
    const base = U.stripMediaExt(v.title || PAGE.title || U.nameFromUrl(v.url));
    // several files with the page's one name: add each file's own name when it says something
    if (v.type !== "hls" && v.type !== "dash" && VIDEOS.filter((x) => x.type !== "hls" && x.type !== "dash" && x.title === v.title).length > 1) {
      const own = U.nameFromUrl(v.url);
      if (!U.isJunkTitle(own) && !/^[0-9a-f-]{16,}$/i.test(own) && own.length <= 80 && !base.toLowerCase().includes(own.toLowerCase())) return U.safeName(base + " - " + own);
    }
    return base;
  }
  const siteHost = () => U.hostOf(PAGE.mainUrl || PAGE.url || TAB_URL || "");
  // the quality used when nothing is picked on the card: this site's last choice, else the setting
  const wantedHeight = () => (SETTINGS.siteQuality && SITE_Q[siteHost()]) || SETTINGS.qualityCap;
  function rememberQuality(h) {
    if (PRIVATE || !SETTINGS.siteQuality || !siteHost() || !(h > 0)) return;
    const next = { ...SITE_Q, [siteHost()]: h };
    for (const k of Object.keys(next).slice(0, Math.max(0, Object.keys(next).length - 200))) delete next[k];
    chrome.storage.local.set({ fetchall_sitequality: next });
  }
  // measured size, else one worked out from a declared average; never from a peak
  const sizeFor = (p, q) => q.bytes || (q.avg ? U.estBytes(q.bw, p.duration) : 0);
  const variantOf = (p, c) => (p && p.kind === "master" ? p.variants.find((x) => x.url === c.sel) || p.variants[FA.hls.pickVariantIndex(p.variants, wantedHeight())] : null);
  const dashHeight = (p, c) => c.sel || String(p.heights.find((h) => !wantedHeight() || h <= wantedHeight()) || p.heights[p.heights.length - 1]);
  function jobFor(v, c) {
    const p = c.probe && c.probe.ok ? c.probe : null;
    const variant = variantOf(p, c);
    const name = videoTitle(v);
    const job = {
      jobId: c.jobId || U.newId("c"),
      type: v.type, mediaUrl: variant ? variant.url : v.url, masterUrl: variant ? v.url : "",
      bandwidth: variant ? variant.bw : 0, sepAudio: !!(variant && !variant.audioOnly && FA.hls.pickAudio(p, variant)),
      audioName: (variant || (p && p.kind === "dash")) && c.audio ? c.audio : "",
      allAudio: !!(variant && c.allAudio),
      pageUrl: v.pageUrl || v.frameUrl || PAGE.url || PAGE.mainUrl || "", filename: name, frameId: v.frameId,
      poster: v.poster || PAGE.image || "", qualityLabel: variant ? variant.label : p && p.kind === "dash" && p.heights.length ? dashHeight(p, c) + "p" : "", host: U.hostOf(PAGE.mainUrl || PAGE.url || v.url),
      chaptersUrl: (FA.media && FA.media.chapterUrl(v)) || "",
      duration: (p && p.duration) || v.duration || 0, height: variant ? variant.h : v.height
    };
    // an audio file gets the page's title and picture when "info beside the file" is on
    if (v.type === "audio" && SETTINGS.saveMeta) job.tags = { title: name, album: PAGE.title || "", artist: siteHost(), cover: v.poster || PAGE.image || "" };
    return job;
  }

  // ---------- render ----------
  // Lists are rebuilt on every change: remember where the keyboard is and put it back.
  const FOCUSABLE = "button,input,select,textarea,summary,a[href]";
  function focusMark() {
    const a = document.activeElement;
    if (!a || !(listEl.contains(a) || barEl.contains(a))) return null;
    const item = a.closest("[data-key]");
    const scope = item || (barEl.contains(a) ? barEl : listEl);
    return {
      node: a, bar: barEl.contains(a), key: item && item.dataset.key,
      at: item ? [...listEl.querySelectorAll("[data-key]")].indexOf(item) : -1,
      act: a.dataset.act || a.getAttribute("aria-label") || a.textContent,
      i: [...scope.querySelectorAll(FOCUSABLE)].indexOf(a)
    };
  }
  function focusBack(m) {
    if (!m || (m.node.isConnected && document.activeElement === m.node)) return;
    if (m.node.isConnected) return m.node.focus({ preventScroll: true });
    let scope = m.bar ? barEl : listEl;
    if (m.key !== null && m.key !== undefined) {
      const items = [...listEl.querySelectorAll("[data-key]")];
      scope = items.find((n) => n.dataset.key === m.key) || items[Math.min(m.at, items.length - 1)] || listEl;
    }
    const all = [...scope.querySelectorAll(FOCUSABLE)].filter((n) => !n.disabled && n.getClientRects().length);
    const same = all.find((n) => (n.dataset.act || n.getAttribute("aria-label") || n.textContent) === m.act);
    const next = same || all[Math.max(0, Math.min(m.i, all.length - 1))];
    if (next) next.focus({ preventScroll: true });
  }
  function render() {
    const mark = focusMark();
    draw();
    focusBack(mark);
  }
  function draw() {
    for (const b of document.querySelectorAll("#tabsEl button")) {
      const on = b.dataset.tab === VIEW;
      b.classList.toggle("on", on); b.setAttribute("aria-selected", String(on)); b.tabIndex = on ? 0 : -1;
    }
    paintCounts();
    barEl.replaceChildren();
    barEl.hidden = VIEW === "page" || VIEW === "more";
    for (const id of ["dlAllBtn", "rescanBtn", "clearBtn"]) $(id).hidden = VIEW !== "page";
    if (document.activeElement && document.activeElement.classList.contains("rename-input")) return;
    if (VIEW === "queue") return FA.views.renderQueue();
    if (VIEW === "hist") return FA.views.renderHistory();
    if (VIEW === "files") return FA.filesView.render();
    if (VIEW === "more") return FA.moreView.render();
    renderPage();
  }
  function paintCounts() {
    const pending = QUEUE.filter((i) => i.status === "queued" || i.status === "downloading").length;
    $("qCountEl").textContent = pending ? `(${pending})` : "";
  }
  function thumb(poster, type, dur) {
    const t = el("div", { class: "thumb" });
    if (U.isHttp(poster) || /^data:image\/jpeg/.test(poster || "")) t.append(el("img", { src: poster, alt: "", loading: "lazy", referrerpolicy: "no-referrer" }));
    else t.append(el("span", { class: "nothumb", text: type === "audio" ? "♪" : "▶", "aria-hidden": "true" }));
    const kind = type === "audio" ? "Audio" : type === "hls" || type === "dash" ? "Stream" : type === "file" ? "File" : "Video";
    t.append(el("span", { class: "badge-type " + type, text: kind, title: String(type).toUpperCase() }));
    if (dur !== undefined && dur !== 0) t.append(el("span", { class: "badge-dur", text: dur > 0 ? U.fmtDur(dur) : "live" }));
    return t;
  }

  // What the list shows; Download all uses the same set. A running download stays listed even if the page dropped it.
  // A stream seen right after another one may be a piece of it: it waits until the
  // earlier one has been read (a few seconds at most).
  const HOLD_MS = 6000;
  let holdTimer = null;
  function held(v) {
    if (!SETTINGS.autoHls || (v.type !== "hls" && v.type !== "dash")) return false;
    const wait = VIDEOS.some((o) => o !== v && (o.type === "hls" || o.type === "dash") && o.frameId === v.frameId && !card(o.url).probe && o.firstSeen <= v.firstSeen && v.firstSeen - o.firstSeen < HOLD_MS && Date.now() - o.firstSeen < HOLD_MS
      && (o.firstSeen < v.firstSeen || o.url < v.url));
    if (wait && !holdTimer) holdTimer = setTimeout(() => { holdTimer = null; if (VIEW === "page") render(); }, HOLD_MS);
    return wait;
  }
  function visibleVideos() {
    const vis = VIDEOS.filter((v) => !(SETTINGS.hideSmall && v.duration > 0 && v.duration < SETTINGS.minDur) && !held(v));
    for (const [url, c] of cards) if (c.running && c.v && !vis.some((v) => v.url === url)) vis.push(c.v);
    return vis;
  }
  function forgetIdleCards() {
    for (const [url, c] of cards) if (!c.running) cards.delete(url);
    FA.media.closeSlot();
  }
  const durationOf = (v) => { const p = card(v.url).probe; return p && p.ok ? Math.round(p.duration) : v.duration; };
  // probably an advert or a hover preview: folded, never dropped
  const folded = (v) => SETTINGS.foldAds && !card(v.url).running && W.looksLikeAd({ url: v.url, duration: durationOf(v) });
  const score = (v) => (v.isMaster ? 4e9 : v.type === "hls" || v.type === "dash" ? 3e9 : 0) + Math.min(1e8, (durationOf(v) || 0) * 1000) + (v.height || 0);
  function mainVideo(list) {
    const real = list.filter((v) => !v.stale && !folded(v) && v.type !== "audio");
    return real.sort((a, b) => score(b) - score(a))[0] || null;
  }
  function summary() {
    const n = visibleVideos().length;
    return n ? `${n} item${n > 1 ? "s" : ""} found on this page.` : "Nothing detected yet.";
  }
  const heading = (text) => el("h2", { class: "group", text });
  function renderPage() {
    const vis = visibleVideos();
    if (!statusEl.className || statusEl.className === "status") statusEl.textContent = summary();
    const nodes = [pasteBox()];
    const banner = FA.media.banner();
    if (banner) nodes.push(banner);
    const main = mainVideo(vis);
    const matches = (v) => (!filter.text || (videoTitle(v) + " " + v.url).toLowerCase().includes(filter.text)) &&
      (!filter.type || (filter.type === "stream" ? v.type === "hls" || v.type === "dash" : filter.type === "audio" ? v.type === "audio" : v.type !== "audio" && v.type !== "hls" && v.type !== "dash")) &&
      (!filter.length || durationOf(v) >= filter.length);
    if (vis.length > 3 || filter.text || filter.type || filter.length) nodes.push(filterBox());
    const shown = vis.filter(matches);
    if (SETTINGS.simple && !showAll && main && vis.length > 1) {
      nodes.push(videoCard(main, true, vis.length));
      for (const v of vis) if (v !== main && card(v.url).running) nodes.push(videoCard(v, false, vis.length));
      nodes.push(btn(`Show the other ${vis.length - 1}`, "Show everything found on this page", () => { showAll = true; render(); }, "wide"));
    } else {
      const here = shown.filter((v) => !v.stale && !folded(v)).sort((a, b) => (b === main) - (a === main));
      const old = shown.filter((v) => v.stale && !folded(v));
      const ads = shown.filter(folded);
      for (const v of here) nodes.push(videoCard(v, v === main && vis.length > 1, vis.length));
      if (old.length) { nodes.push(heading(`From the page you were on before (${old.length})`)); for (const v of old) nodes.push(videoCard(v, false, vis.length)); }
      if (ads.length) {
        if (!here.length && !old.length) for (const v of ads) nodes.push(videoCard(v, false, vis.length));
        else {
          const box = el("details", { class: "fold" }, [el("summary", { text: `Probably adverts or previews (${ads.length})` }), ...ads.map((v) => videoCard(v, false, vis.length))]);
          box.open = foldOpen || ads.some((v) => card(v.url).picked);
          box.ontoggle = () => { foldOpen = box.open; };
          nodes.push(box);
        }
      }
      if (vis.length && !shown.length) nodes.push(el("div", { class: "empty", text: "Nothing matches the filter." }));
    }
    if (!vis.length) nodes.push(emptyState());
    listEl.replaceChildren(...nodes);
    paintDownloadAll();
    FA.media.afterRender(vis, main);
  }
  let foldOpen = false;

  // why the list is empty, and what to do about it
  function emptyState() {
    const host = siteHost().replace(/:\d+$/, "");
    const box = el("div", { class: "empty-card" });
    const para = (t) => box.append(el("p", { text: t }));
    if (OFF === "you" || OFF === "sensitive") {
      para(OFF === "you" ? `You switched FetchAll off for ${host}.` : `FetchAll is off for ${host} because the address looks like banking, payment or health.`);
      box.append(btn("Switch on for this site", "Switch on for this site", () => switchSite(false), "dl wide"));
      return box;
    }
    if (!TAB_URL) { para("FetchAll cannot read this kind of page (a browser page, the extension store or a local viewer). Open a web page with a video."); return box; }
    box.append(el("b", { text: "No video yet. Usually one of these:" }));
    box.append(el("ul", {}, [
      SETTINGS.clickToScan ? "Nothing is recorded before you first open the panel on a tab: reload the page now." : "",
      "It has not played: press Play on the page for a few seconds.",
      "The page was already open when FetchAll was installed or switched on: reload it.",
      "The video is protected (DRM, as on paid film and music sites): it is never downloaded.",
      SETTINGS.safeMode ? "Safe mode is on, so only network requests are watched." : "",
      FOLDED ? `${FOLDED} stream piece(s) are folded away because their stream is not listed: press Rescan.` : ""
    ].filter(Boolean).map((t) => el("li", { text: t }))));
    box.append(el("div", { class: "row" }, [
      btn("Reload the page", "Reload the page", async () => { try { await chrome.tabs.reload(TAB_ID); } catch (e) { say("Could not reload: " + e.message, "error"); } }),
      btn("Open help", "Open help", () => togglePane("guidePane", "helpBtn"))
    ]));
    return box;
  }
  let filterNode = null;
  function filterBox() {
    if (filterNode) return filterNode;
    const q = el("input", { type: "search", placeholder: "Filter this list", "aria-label": "Filter videos" });
    const type = el("select", { "aria-label": "Type" }, [["", "All types"], ["stream", "Streams"], ["file", "Video files"], ["audio", "Audio"]].map(([value, text]) => el("option", { value, text })));
    const length = el("select", { "aria-label": "Length" }, [["0", "Any length"], ["60", "Over 1 min"], ["600", "Over 10 min"]].map(([value, text]) => el("option", { value, text })));
    q.oninput = () => { filter.text = q.value.trim().toLowerCase(); render(); };
    type.onchange = () => { filter.type = type.value; render(); };
    length.onchange = () => { filter.length = +length.value; render(); };
    return (filterNode = el("div", { class: "qbar flat" }, [q, type, length]));
  }
  const picked = () => visibleVideos().filter((v) => card(v.url).picked);
  function paintDownloadAll() {
    const n = picked().length;
    $("dlAllBtn").textContent = n ? `Download selected (${n})` : "Download all";
    $("dlAllBtn").disabled = !visibleVideos().length;
    // with one video the card's own button says it all
    $("dlAllBtn").classList.toggle("lone", !n && visibleVideos().length < 2);
  }
  let pasteNode = null; // kept across re-renders so a half-typed link is not lost
  function pasteBox() {
    if (pasteNode) return pasteNode;
    const inp = el("input", { type: "url", placeholder: "https://… (.m3u8, .mp4, …)", "aria-label": "Media link", style: "flex:1" });
    const go = async (now) => {
      const url = inp.value.trim();
      if (!U.isHttp(url)) return say("Paste a full http(s) link first.", "warn");
      const ext = (U.pathOf(url).split("/").pop().match(/\.([a-z0-9]{1,8})$/i) || [])[1] || "";
      if (W.PROGRAM_EXT.test(ext) && !(await ask(`This link leads to a program or script (.${ext.toLowerCase()}). It can run code on your computer. Only save it if you trust the site.`, [["Save anyway", true]]))) return;
      const type = U.classify(url).type || (U.kindOf(url) === "link" ? "mp4" : "file");
      // a link the user typed is theirs: a local address is not "the page reaching inward"
      const from = U.isPrivate(url) ? "" : PAGE.url || "";
      const r = await bg({ kind: "queue-add", items: [{ mediaUrl: url, type, pageUrl: from, filename: U.nameFromUrl(url) }] });
      if (!r.added || !r.added.length) return say("That link is already in the queue.", "warn");
      inp.value = "";
      setView("queue");
      if (now) runBatch({ ids: r.added });
    };
    inp.onkeydown = (e) => { if (e.key === "Enter") go(false); };
    const box = el("details", { class: "paste" }, [el("summary", { text: "Paste a link" }), el("div", { class: "qbar flat" }, [inp, btn("+ Queue", "Add the link to the queue", () => go(false)), btn("Download", "Download the link now", () => go(true), "dl")])]);
    box.ontoggle = () => { if (box.open) inp.focus(); };
    return (pasteNode = box);
  }
  const codecName = (s) => (/hvc|hev/i.test(s) ? "HEVC" : /av01/i.test(s) ? "AV1" : /vp0?9/i.test(s) ? "VP9" : /avc/i.test(s) ? "H.264" : "");
  // saved before? compared without access tokens, which change on every visit
  let doneCache = null, doneFor = null;
  function savedBefore(v) {
    if (doneFor !== HISTORY) { doneFor = HISTORY; doneCache = new Set(); for (const h of HISTORY) if (h.status === "done") for (const u of [h.url, h.masterUrl]) if (u) doneCache.add(U.stripTokens(u)); }
    return doneCache.has(U.stripTokens(v.url));
  }
  function videoCard(v, isMain, total) {
    const c = card(v.url);
    const p = c.probe && c.probe.ok ? c.probe : null;
    const dur = p ? (p.live ? -1 : Math.round(p.duration)) : v.duration;
    const name = videoTitle(v);
    const variant = variantOf(p, c);
    const titleEl = el("div", { class: "card-title", text: name, title: name });
    titleEl.onclick = () => titleEl.classList.toggle("open");
    const facts = [
      U.hostOf(PAGE.mainUrl || v.url),
      variant && variant.h ? "" : v.width ? v.width + "×" + v.height : "",
      v.size && v.type !== "hls" && v.type !== "dash" ? U.fmtSize(v.size) : "",
      p && p.ok && p.variants.length === 1 && p.variants[0].bytes ? "~" + U.fmtSize(p.variants[0].bytes) : "",
      // the expected size of a stream is shown beside each quality
      p && p.subs.length ? p.subs.length + " subtitle track(s)" : "",
      c.probing ? "checking qualities…" : c.weighing ? "measuring size…" : ""
    ].filter(Boolean);
    const badges = [
      isMain ? ["main", "Main video"] : null,
      savedBefore(v) ? ["good", "Saved before"] : null,
      p && p.encrypted ? ["bad", "Protected (DRM): cannot be saved"] : null,
      p && p.live ? ["warn", "Live broadcast"] : null,
      SETTINGS.clipMin && (v.type === "hls" || v.type === "dash") ? ["warn", `Clip: first ${SETTINGS.clipMin} min only`] : null,
      v.stale ? ["warn", "From an earlier page"] : null,
      c.range ? ["warn", `Part ${W.shortTime(c.range.from)} to ${c.range.to ? W.shortTime(c.range.to) : "end"}`] : null
    ].filter(Boolean);
    const main = el("div", { class: "card-main" }, [
      titleEl,
      el("div", { class: "meta", text: facts.join(" · ") }),
      badges.length ? el("div", { class: "badges" }, badges.map(([tone, text]) => el("span", { class: "badge " + tone, text }))) : null
    ]);

    const choose = el("div", { class: "row choose" });
    const labelled = (text, node) => el("label", { class: "field" }, [el("span", { text }), node]);
    if (p && p.kind === "master" && p.variants.length > 1) {
      const sel = el("select", { class: "qsel", "aria-label": "Quality of " + name });
      for (const q of p.variants) {
        const est = sizeFor(p, q);
        // two entries of the same height differ in bitrate or codec: say which is which
        const twin = p.variants.some((o) => o !== q && o.label === q.label);
        const detail = twin ? " " + [q.bw ? Math.round(q.bw / 1000) + " kbps" : "", codecName(q.codecs)].filter(Boolean).join(" ") : "";
        sel.append(el("option", { value: q.url, text: q.label + detail + (est ? " · ~" + U.fmtSize(est) : "") }));
      }
      // c.sel holds only what the user picked; otherwise the setting decides, also later
      sel.value = variant.url;
      sel.onchange = () => { c.sel = sel.value; const q = p.variants.find((x) => x.url === c.sel); rememberQuality(q && q.h); render(); };
      choose.append(labelled("Quality", sel));
    }
    if (p && p.kind === "dash" && !p.encrypted && p.heights.length > 1) {
      const q = el("select", { class: "qsel", "aria-label": "Quality of " + name }, p.heights.map((h) => el("option", { value: String(h), text: h + "p" })));
      q.value = dashHeight(p, c);
      q.onchange = () => { c.sel = q.value; rememberQuality(+q.value); };
      choose.append(labelled("Quality", q));
    }
    // several sound tracks (languages, commentary, description): let the user pick
    // DASH names its tracks by language only
    const sounds = p && p.kind === "dash" && !p.encrypted ? (p.audio || []).map((a) => ({ name: a.lang, lang: a.lang })) : p && p.kind === "master" ? p.audio : [];
    const tracks = sounds.filter((a, i) => a.name && sounds.findIndex((b) => b.name === a.name) === i);
    if (tracks.length > 1) {
      const at = el("select", { class: "qsel", "aria-label": "Sound track of " + name, title: "Sound track" }, [el("option", { value: "", text: "Default sound" })].concat(tracks.map((a) => el("option", { value: a.name, text: a.name + (a.lang && a.lang !== a.name ? " (" + a.lang + ")" : "") + (a.described ? " — audio description" : "") }))));
      at.value = c.audio || "";
      at.onchange = () => { c.audio = at.value; };
      choose.append(labelled("Sound", at));
    }

    const row = el("div", { class: "row" });
    const live = !!(p && p.live && p.kind !== "dash");
    if (c.running && c.recording) {
      row.append(act("Stop and save", "Stop recording and save", name, () => { engine.finish(c.jobId); say("Finishing the recording…"); }, "dl primary"), act("Discard", "Cancel without saving", name, () => engine.cancel(c.jobId)));
    } else if (c.running) row.append(act("Cancel", "Cancel this download", name, () => engine.cancel(c.jobId), "primary"));
    else {
      const dl = act(live ? "Record" : c.range ? "Download part" : "Download", live ? "Record this live broadcast until you press Stop" : "Download", name, () => startCard(v, live ? { record: true } : c.range || undefined), "dl primary");
      if (p && p.encrypted) { dl.disabled = true; dl.title = "Protected: not downloadable"; }
      row.append(dl);
    }
    const queued = QUEUE.find((i) => i.mediaUrl === jobFor(v, c).mediaUrl && i.status !== "done");
    const q = act(queued ? "In queue" : "+ Queue", "Add to queue", name, async () => {
      if (QUEUE.some((i) => i.mediaUrl === jobFor(v, c).mediaUrl && i.status !== "done")) return setView("queue");
      const r = await bg({ kind: "queue-add", items: [{ ...jobFor(v, c), url: v.url, ...(c.range || {}) }] });
      q.textContent = r.added && r.added.length ? "✓ queued" : "already queued";
      say(r.added && r.added.length ? "Added to the queue." : "Already in the queue.", "good");
    });
    if (!(p && p.encrypted) && !live) row.append(q);
    row.append(act("▶", "Preview", name, () => openPreview(v), "icon-btn"));
    const picture = thumb(v.poster || c.shot || PAGE.image, v.type, dur);
    if (total > 1) {
      const pick = el("input", { type: "checkbox", class: "pick", "aria-label": "Select " + name });
      pick.checked = !!c.picked;
      pick.onchange = () => { c.picked = pick.checked; paintDownloadAll(); };
      // the tick sits on the picture, so it does not take a line of the card
      picture.append(el("label", { class: "picklabel onthumb", title: "Select for “Download selected”" }, [pick, el("span", { text: "Select" })]));
    }

    const extra = el("div", { class: "row" });
    const separate = p && !p.encrypted && ((p.kind === "master" && p.audio.length) || (p.kind === "dash" && p.audio.length));
    const stream = v.type === "hls" || v.type === "dash";
    extra.append(act("Rename", "Rename", name, () => rename(v, titleEl), "mini"));
    if (FA.media.hasSubs(v)) extra.append(act("Subtitles…", "Save subtitles or read the transcript", name, () => FA.media.subtitles(v), "mini"));
    if (separate) extra.append(act("Sound only", "Save only the sound track", name, () => startCard(v, { audioOnly: true }), "mini"));
    if (stream && !live && !(p && p.encrypted)) extra.append(act("Save a part…", "Save only a time range", name, () => FA.media.part(v), "mini"));
    if (tracks.length > 1) {
      const all = el("input", { type: "checkbox" });
      all.checked = !!c.allAudio;
      all.onchange = () => { c.allAudio = all.checked; };
      extra.append(el("label", { class: "picklabel" }, [all, el("span", { text: "Keep all sound tracks" })]));
    }
    extra.append(
      act("About this item", "What this is and why it is listed", name, () => FA.media.details(v), "mini"),
      act("Copy link", "Copy the stream link", name, (e) => copy(e.target, jobFor(v, c).mediaUrl), "mini"),
      ...((p && p.encrypted) || U.leaksInward(v.url, v.pageUrl || PAGE.mainUrl) ? [] : [act("Copy ffmpeg command", "Copy a command for the ffmpeg program (safe to paste)", name, (e) => copy(e.target, engine.ffmpeg(jobFor(v, c))), "mini")]),
      act("Remove", "Remove from list", name, async () => { await bg({ kind: "remove-video", id: v.id }); cards.delete(v.url); await refreshVideos(); render(); say("Removed. It returns if the page loads it again."); }, "mini")
    );
    const menu = el("details", { class: "extra" }, [el("summary", { text: "More options", "aria-label": "More options for " + name }), extra]);
    menu.open = !!c.menuOpen;
    menu.ontoggle = () => { c.menuOpen = menu.open; };
    const prog = el("div", { class: "prog" + (c.running ? " on" : ""), role: "progressbar", "aria-label": "Progress of " + name, "aria-valuemin": "0", "aria-valuemax": "100" }, [el("i")]);
    const pct = el("div", { class: "pct on" });
    const errBox = el("div", { class: "err", hidden: true });
    const acts = el("div", { class: "card-acts" }, [choose.childNodes.length ? choose : null, row, menu, prog, pct, errBox].filter(Boolean));
    const node = el("article", { class: "card" + (v.stale ? " old" : "") + (isMain ? " is-main" : ""), "data-url": v.url, "data-key": v.url, "aria-label": name }, [picture, main, acts]);
    const slot = FA.media.slot(v);
    if (slot) node.append(slot);
    node.addEventListener("mouseenter", () => FA.media.outline(v, false));
    node.addEventListener("mouseleave", () => FA.media.outline(v, true));
    c.paint = () => paintCard(v, c, prog, pct, errBox);
    c.paint();
    return node;
  }
  function paintCard(v, c, prog, pct, errBox) {
    const pr = c.prog || {};
    prog.classList.toggle("on", !!c.running);
    prog.firstChild.style.width = (pr.pct || 0) + "%";
    prog.setAttribute("aria-valuenow", String(pr.pct || 0));
    const r = c.res;
    pct.className = "pct on" + (!c.running && r ? (r.partial ? " warn" : " good") : "");
    // once some of it is here, what is left to come is a better guide than any estimate
    const whole = !c.recording && pr.bytes && pr.pct >= 5 && pr.pct < 98 ? " of about " + U.fmtSize((pr.bytes * 100) / pr.pct) : "";
    pct.textContent = c.running ? `${c.recording ? "" : (pr.pct || 0) + "% · "}${pr.note || ""}${pr.bytes ? " · " + U.fmtSize(pr.bytes) + whole : ""}`
      : r ? `${r.skipped ? "Not downloaded again" : r.partial ? "◐ Saved, partial" : "✓ Saved"}: ${r.outName.split(/[\\/]/).pop()} (${U.fmtSize(r.size)})${r.checked ? ". " + r.checked : ""}${r.notes.length ? " — " + r.notes.join(" ") : ""}` : "";
    if (c.error && !c.running) {
      const e = c.error;
      const plain = W.explain(e.code, e.message);
      errBox.hidden = false;
      errBox.replaceChildren(el("b", { text: plain.title }), el("span", { text: plain.tryThis }));
      const row = el("div", { class: "err-row" });
      if (e.partial && e.partial.done) row.append(btn(`Resume (${e.partial.done}/${e.partial.total})`, "Continue where it stopped", () => c.retry(), "mini"));
      else if (e.code !== "ENCRYPTED" && e.code !== "DASH") row.append(btn("Retry", "Try again", () => c.retry(), "mini"));
      const p = c.probe && c.probe.ok ? c.probe : null;
      if (e.code === "DISK" && p && p.kind === "master") {
        const at = p.variants.indexOf(variantOf(p, c));
        const smaller = p.variants.slice(at + 1).find((x) => !x.audioOnly);
        if (smaller) row.append(btn(`Try ${smaller.label} instead`, "Download a smaller quality", () => { c.sel = smaller.url; startCard(v); }, "mini"));
      }
      row.append(btn("Rescan", "Clear and detect fresh links", rescan, "mini"));
      if (e.ffmpeg) row.append(btn("Copy ffmpeg command", "Copy the ffmpeg command", (ev) => copy(ev.target, e.ffmpeg), "mini"));
      if (e.diag) row.append(btn("Copy diagnostics", "Copy technical details", (ev) => copy(ev.target, e.diag), "mini"));
      errBox.append(row, el("details", {}, [el("summary", { text: "Details" }), el("code", { text: plain.detail + (e.ffmpeg ? "\n\n" + e.ffmpeg : "") })]));
    } else errBox.hidden = true;
  }
  async function startCard(v, override) {
    const c = card(v.url);
    if (c.running) return;
    const jb = { ...jobFor(v, c), ...override };
    // with "its own tab" on, a single download leaves the page behind too
    // (plain downloads only: a recording, a part or sound only stay with this page)
    if (SETTINGS.ownTab && !STANDALONE && !override && !jb.record) {
      const r = await bg({ kind: "queue-add", items: [{ ...jb, url: v.url }] });
      const ids = (r.added || []).concat(r.dup || []);
      if (ids.length) {
        await chrome.storage.session.set({ fa_run: ids });
        await bg({ kind: "open-tab", mode: "run" });
        return say("Downloading in its own tab. You can leave this page.", "good");
      }
    }
    c.jobId = jb.jobId;
    c.v = v;
    c.running = true; c.recording = !!jb.record; c.error = null; c.res = null; c.prog = { pct: 0, note: "starting" };
    c.retry = () => startCard(v, override);
    render();
    say((c.recording ? "Recording " : "Downloading ") + jb.filename + ". Keep this page open.");
    try {
      c.res = await engine.downloadAndLog(jb, { onProgress: (p) => { c.prog = p; if (c.paint) c.paint(); } });
      say((c.res.partial ? "Saved a partial file: " : "Saved ") + c.res.outName.split(/[\\/]/).pop(), c.res.partial ? "warn" : "good");
    } catch (e) {
      c.error = e.code === "CANCELLED" ? null : e;
      say(c.error ? W.explain(e.code, e.message).title : "Cancelled.", c.error ? "error" : "");
    }
    c.running = false; c.recording = false;
    if (VIEW === "page") render();
  }
  function rename(v, titleEl) {
    const c = card(v.url);
    const input = el("input", { class: "rename-input", value: videoTitle(v), "aria-label": "File name" });
    titleEl.replaceWith(input);
    input.focus(); input.select();
    let done = false;
    const commit = (keep) => { if (done) return; done = true; if (keep && input.value.trim()) c.name = U.safeName(input.value.trim()); input.blur(); render(); };
    input.onkeydown = (e) => { if (e.key === "Enter") commit(true); if (e.key === "Escape") { e.preventDefault(); commit(false); } };
    input.onblur = () => commit(true);
  }
  function selectFromPlayer(src) {
    const v = visibleVideos().find((x) => x.url === src) || mainVideo(visibleVideos());
    if (!v) return;
    if (VIEW !== "page") setView("page");
    const node = [...listEl.querySelectorAll(".card")].find((n) => n.dataset.key === v.url);
    if (!node) return;
    node.scrollIntoView({ block: "center" });
    node.classList.add("flash");
    setTimeout(() => node.classList.remove("flash"), 1500);
  }
  async function downloadAll() {
    const all = visibleVideos(), current = all.filter((v) => !v.stale && !folded(v));
    const chosen = picked();
    let list = (chosen.length ? chosen : current.length ? current : all).filter((v) => { const p = card(v.url).probe; return !(p && p.ok && (p.encrypted || p.live)); });
    if (!list.length) return say("Nothing here can be downloaded.", "warn");
    const opts = { number: false, playlist: false };
    if (list.length > 1) {
      const each = list.map((v) => { const p = card(v.url).probe, q = variantOf(p && p.ok ? p : null, card(v.url)); return q ? sizeFor(p, q) : v.size || 0; });
      const bytes = each.every(Boolean) ? each.reduce((n, b) => n + b, 0) : 0; // a total with holes would mislead
      const left = chosen.length ? 0 : all.length - list.length;
      const box = (key, text) => { const i = el("input", { type: "checkbox" }); i.onchange = () => { opts[key] = i.checked; }; return el("label", { class: "picklabel" }, [i, el("span", { text })]); };
      const choice = await ask(`Download ${list.length} items${bytes ? " (" + W.sizeRange(bytes, U.fmtSize) + ")" : ""}?${left ? ` ${left} older or advert item(s) are left out.` : ""}`,
        [["Start", "go"]].concat(left ? [["Include all " + all.length, "all"]] : []), el("div", { class: "row" }, [box("number", "Number the files"), box("playlist", "Also save a playlist")]));
      if (!choice) return;
      if (choice === "all") list = all;
    }
    const items = list.map((v, i) => {
      const job = { ...jobFor(v, card(v.url)), url: v.url };
      if (opts.number) job.filename = String(i + 1).padStart(2, "0") + " - " + job.filename;
      return job;
    });
    for (const v of chosen) card(v.url).picked = false;
    if (opts.playlist) FA.media.savePlaylist(items);
    const r = await bg({ kind: "queue-add", items });
    const ids = (r.added || []).concat(r.dup || []);
    if (!ids.length) return say("Nothing was added to the queue.", "warn");
    if (SETTINGS.ownTab && !STANDALONE) {
      await chrome.storage.session.set({ fa_run: ids });
      await bg({ kind: "open-tab", mode: "run" });
      return say("Downloading in its own tab. You can leave this page.", "good");
    }
    setView("queue");
    runBatch({ ids });
  }
  async function rescan(keep) {
    say((keep === true ? "Looking again…" : "Cleared.") + " Play the video a few seconds if something is missing.", "", true);
    if (keep !== true) forgetIdleCards();
    await bg({ kind: "rescan", keep: keep === true });
    setTimeout(async () => {
      await refreshVideos(); render();
      const n = visibleVideos().length;
      say(n ? `Found ${n} item${n > 1 ? "s" : ""}.` : "Nothing found yet. Press Play and try again.", n ? "good" : "warn");
    }, 2500);
  }

  // ---------- queue ----------
  async function runBatch(opts) {
    const r = engine.runQueue({ ...opts, onEvent: (ev) => { if (ev.type !== "progress") render(); else if (VIEW === "queue") FA.views.paintBatch(); } });
    render();
    await r;
    render();
  }
  async function runAutostart() {
    if (engine.batch.running || !QUEUE.some((i) => i.autostart === TAB_ID)) return;
    setView("queue");
    runBatch({ autostartOnly: true });
  }
  // the toolbar badge shows how far the downloads are
  let wasBusy = false;
  function activity() {
    const running = [...cards.values()].filter((c) => c.running);
    const b = engine.batch;
    let pct = null;
    if (b.running) pct = b.total ? ((b.done + b.failed + [...b.now.values()].reduce((n, x) => n + x / 100, 0)) / b.total) * 100 : 0;
    else if (running.length) pct = running.reduce((n, c) => n + ((c.prog && c.prog.pct) || 0), 0) / running.length;
    if (pct === null && !wasBusy) return;
    wasBusy = pct !== null;
    bg({ kind: "activity", pct });
  }

  // ---------- preview ----------
  function openPlayer(v) { openPreview(v); }
  function openPreview(v) { FA.media.preview(v); }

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
    if (VIEW !== "files" && VIEW !== "more") say(ok ? "Copied." : "Copy failed.", ok ? "good" : "error");
    if (target) { const old = target.textContent; target.textContent = ok ? "✓ copied" : "copy failed"; setTimeout(() => (target.textContent = old), 1300); }
  }

  // test hook (used by tests/e2e only; harmless in production)
  window.__fa = { get engine() { return engine; }, get tabId() { return TAB_ID; }, refreshVideos, get videos() { return VIDEOS; } };
})();
