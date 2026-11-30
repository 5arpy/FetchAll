// Files view: all files, images and links of the current page.
(function () {
  const FA = window.FA, U = FA.util, F = FA.formats, C = FA.common;
  const P = () => FA.panel;
  const KINDS = ["image", "video", "audio", "document", "archive", "link"];
  const LABEL = { image: "Images", video: "Videos", audio: "Audio", document: "Documents", archive: "Archives", link: "Links" };
  let data = null, scanning = false, mode = "files";
  const kinds = new Set(); // empty = all
  const sel = new Set(); // selected URLs, kept across filters
  const info = new Map(); // url -> result of "Check"
  const opt = { text: "", minSize: 0, repeats: true, number: false, zip: false, convert: "", linkGroup: "all", onlySelected: false, format: "plain", clean: true, folder: "" };
  let actionsOpen = false, last = -1, shown = [], stop = null, os = "", arch = "x64", scrolling = false;

  (async () => {
    const ua = navigator.userAgent;
    os = /Android/.test(ua) ? "android" : /Windows/.test(ua) ? "windows" : /Mac OS/.test(ua) ? "mac" : /Linux/.test(ua) ? "linux" : "";
    if (/arm64|aarch64/i.test(ua)) arch = "arm64";
    try { const h = await navigator.userAgentData.getHighEntropyValues(["architecture"]); if (h.architecture === "arm") arch = "arm64"; } catch {}
  })();

  const pageUrl = C.pageUrl;
  async function scan() {
    if (scanning) return;
    scanning = true;
    C.status("Scanning the page…");
    await C.refreshTab();
    const r = await P().bg({ kind: "x-files" });
    scanning = false;
    data = r.ok ? r : { items: [] };
    for (const u of [...sel]) if (!data.items.some((f) => f.url === u)) sel.delete(u);
    if (P().view === "files") P().render();
    if (!r.ok) C.status(r.error);
  }
  const enter = () => { if (!data) scan(); };
  const pageChanged = () => { data = null; sel.clear(); info.clear(); if (stop) stop(); if (scrolling) { scrolling = false; C.page("autoscroll", false).catch(() => {}); } };

  function visible() {
    const text = opt.text.toLowerCase();
    const match = (f) => !text || (f.name + " " + f.url + " " + f.text + " " + f.alt).toLowerCase().includes(text);
    let items = (data ? data.items : []).filter(match);
    if (mode === "images") {
      items = items.filter((f) => f.kind === "image" && (!opt.minSize || (!f.w && !f.h) || Math.max(f.w, f.h) >= opt.minSize));
      if (opt.repeats) {
        // of the same picture keep the one marked largest
        const best = new Map();
        const rank = (f) => (f.full ? 3e9 : 0) + (f.smaller ? -1e9 : 0) + (f.w * f.h || 0);
        for (const f of items) { const k = F.repeatKey(f.url); const o = best.get(k); if (!o || rank(f) > rank(o)) best.set(k, f); }
        const thumbs = new Set(items.filter((f) => f.full && f.thumb).map((f) => f.thumb));
        items = items.filter((f) => best.get(F.repeatKey(f.url)) === f && !thumbs.has(f.url) && !f.smaller && !f.alike);
      }
    } else if (mode === "links") {
      items = items.filter((f) => /^https?:/i.test(f.url) && (f.text || f.kind === "link" || f.kind === "document" || f.kind === "archive"));
      if (opt.onlySelected) items = items.filter((f) => f.selected);
      if (opt.linkGroup !== "all") items = items.filter((f) => F.linkGroup(f.url, pageUrl()) === opt.linkGroup);
    } else if (kinds.size) items = items.filter((f) => kinds.has(f.kind));
    return items;
  }
  const chosen = () => shown.filter((f) => sel.has(f.url));

  // file name: a document is named by its link text when that says more
  function nameFor(f) {
    const ext = (f.name.match(/\.[a-z0-9]{1,5}$/i) || [""])[0];
    const t = (f.text || "").replace(/\s*[([](pdf|zip|docx?|xlsx?|pptx?|epub|mp3|mp4)[^)\]]*[)\]]\s*$/i, "").trim();
    const useText = ext && (f.kind === "document" || f.kind === "archive" || f.paper) && t.length >= 4 && !/^(download|here|link|pdf|file|view|open|click here)$/i.test(t) && !(f.kind === "archive" && /\d+\.\d+/.test(f.name));
    return useText ? t.replace(/\.[a-z0-9]{1,5}$/i, "") + ext : f.name;
  }

  // a plain link is judged by its path only: "example.com" is not a .com program
  const runsCode = (f) => F.isRisky(U.pathOf(f.url)) || (f.kind !== "link" && F.isRisky(f.name));
  async function askRisky(list) {
    const risky = list.filter((f) => runsCode(f) || /is really a program/.test((info.get(f.url) || {}).warn || ""));
    const wrong = list.filter((f) => (info.get(f.url) || {}).warn && !risky.includes(f));
    if (!risky.length && !wrong.length) return true;
    const parts = [];
    if (risky.length) parts.push(`${risky.length} of these can run code on your computer (programs, scripts or installers): ${risky.slice(0, 5).map((f) => f.name).join(", ")}. Only save them if you trust this site.`);
    if (wrong.length) parts.push(`Not what the name says: ${wrong.slice(0, 3).map((f) => f.name + " " + info.get(f.url).warn).join("; ")}.`);
    return C.confirmBar(P().barEl, parts.join(" "), "Save anyway");
  }

  async function download() {
    const list = chosen();
    if (!list.length) return C.status("Select some files first.");
    if (!(await askRisky(list))) return C.status("Nothing was saved.");
    const folder = opt.folder || C.host();
    if (opt.zip) return downloadZip(list, folder);
    const r = await P().bg({
      kind: "x-save-files", subfolder: folder, number: opt.number, convert: opt.convert, info: C.infoFiles,
      licence: [data.license, data.author].filter(Boolean).join(" · "), items: list.map((f) => ({ url: f.url, name: nameFor(f), alt: f.alt, text: f.text, frameUrl: f.frameUrl }))
    });
    if (!r.ok) return C.status(r.error);
    C.status(`Started ${r.ids.length} download(s)` + (r.errors.length ? `, ${r.errors.length} failed` : "") + (r.notes.length ? ". " + r.notes[0] : "") + ".");
  }

  async function downloadZip(list, folder) {
    const files = [], sums = [], failed = [], used = new Set();
    let total = 0, done = 0;
    await C.pool(list, 3, async (f, i) => {
      try {
        if (total > 700_000_000) throw new Error("ZIP size limit reached");
        const r = await C.fetchBytes(f.url, 500_000_000);
        let name = U.safeName(nameFor(f), 120);
        const warn = F.mismatch(name, r.data.subarray(0, 512));
        if (/web page/.test(warn)) throw new Error("a web page came back (sign-in or error page)");
        total += r.data.length;
        if (opt.number) name = F.numbered(i, list.length, name);
        name = F.uniqueName(name, used);
        files[i] = { name, data: r.data };
        sums[i] = `${await F.sha256(r.data)}  ${name}`;
      } catch (e) { failed.push(`${f.name}: ${e.message}`); }
      C.status(`Reading ${++done}/${list.length} for the ZIP…`);
    });
    const got = files.filter(Boolean);
    if (!got.length) return C.status("No file could be read. Files that need your sign-in only work without ZIP. " + (failed[0] || ""));
    got.push({ name: "SHA256SUMS.txt", data: sums.filter(Boolean).join("\n") + "\n" });
    if (failed.length) got.push({ name: "NOT-INCLUDED.txt", data: failed.join("\n") + "\n" });
    const title = opt.folder || (data.title ? U.cleanTitle(data.title) : C.host());
    await C.save(title, "zip", F.zipParts(got), "application/zip", { kind: "zip of files", title });
    C.status(`ZIP saved with ${got.length - 1 - (failed.length ? 1 : 0)} file(s)` + (failed.length ? `; ${failed.length} not included: ${failed[0]}` : "") + ".");
  }

  // size, type and first bytes of the selected files; one small request each
  async function check() {
    const list = chosen().filter((f) => /^https?:/i.test(f.url) && !U.leaksInward(f.url, f.frameUrl)).slice(0, 100);
    if (!list.length) return C.status("Select files to check first.");
    let done = 0, bad = 0;
    await C.pool(list, 3, async (f) => {
      try {
        const ctl = new AbortController();
        const r = await fetch(f.url, { credentials: "omit", headers: { Range: "bytes=0-1023" }, signal: ctl.signal });
        if (!r.ok) { info.set(f.url, { note: "HTTP " + r.status, warn: "" }); bad++; }
        else {
          const size = +((r.headers.get("content-range") || "").split("/")[1] || (r.status === 200 && r.headers.get("content-length")) || 0);
          const reader = r.body.getReader();
          const { value } = await reader.read();
          reader.cancel().catch(() => {});
          const warn = F.mismatch(f.name, (value || new Uint8Array()).subarray(0, 1024));
          if (warn) bad++;
          info.set(f.url, { note: [U.fmtSize(size), (r.headers.get("content-type") || "").split(";")[0]].filter(Boolean).join(" · "), warn });
        }
        ctl.abort();
      } catch (e) { info.set(f.url, { note: "could not read", warn: "" }); bad++; }
      C.status(`Checked ${++done}/${list.length}…`);
    });
    P().render();
    C.status(`Checked ${list.length}. ${bad ? bad + " need a look (marked)." : "Nothing odd."}`);
  }

  // The same picture under another address or size: compared by what it shows.
  async function hideLookAlikes() {
    const list = shown.filter((f) => f.kind === "image" && /^(https?:|data:image\/)/i.test(f.url) && !/\.svg($|\?)|^data:image\/svg/i.test(f.url) && !U.leaksInward(f.url, f.frameUrl)).slice(0, 200);
    if (list.length < 2) return C.status("There are not two pictures to compare.");
    const seen = [];
    let done = 0, unread = 0, total = 0;
    await C.pool(list, 4, async (f) => {
      try {
        if (total > 150_000_000) throw new Error("enough");
        const got = await C.fetchBytes(f.url, 15_000_000);
        total += got.data.length;
        const full = await createImageBitmap(new Blob([got.data], { type: got.type }));
        const canvas = new OffscreenCanvas(9, 8), g = canvas.getContext("2d");
        g.fillStyle = "#fff";
        g.fillRect(0, 0, 9, 8);
        g.drawImage(full, 0, 0, 9, 8);
        const px = g.getImageData(0, 0, 9, 8).data;
        const gray = Array.from({ length: 72 }, (_, i) => px[i * 4] * 0.299 + px[i * 4 + 1] * 0.587 + px[i * 4 + 2] * 0.114);
        seen.push({ key: f.url, bits: F.dHash(gray), ratio: full.width / full.height, area: full.width * full.height });
        full.close();
      } catch { unread++; }
      C.status(`Looking at pictures ${++done}/${list.length}…`);
    });
    const hide = new Set(F.lookAlikes(seen));
    for (const f of data ? data.items : []) if (hide.has(f.url)) { f.alike = true; sel.delete(f.url); }
    opt.repeats = true;
    P().render();
    C.status((hide.size ? `Hid ${hide.size} look-alike(s), keeping the largest of each.` : "No look-alikes found.") + (unread ? ` ${unread} picture(s) could not be read.` : "") + (hide.size ? " Untick Hide repeats to see them again." : ""));
  }

  async function checkLinks(button) {
    if (stop) return stop();
    const list = (chosen().length ? chosen() : shown).filter((f) => /^https?:/i.test(f.url) && !U.leaksInward(f.url, f.frameUrl)).slice(0, 200);
    let cancelled = false;
    stop = () => { cancelled = true; };
    button.textContent = "Stop checking";
    let bad = 0, done = 0;
    for (const f of list) {
      if (cancelled) break;
      let note = "";
      try {
        const url = f.url.split("#")[0];
        let r = await fetch(url, { method: "HEAD", credentials: "omit" });
        if (r.status === 405 || r.status === 501) { const ctl = new AbortController(); r = await fetch(url, { credentials: "omit", signal: ctl.signal }); ctl.abort(); }
        if (r.status === 429) { C.status("The site asks to slow down. Stopped."); info.set(f.url, { note: "HTTP 429", warn: "" }); break; }
        if (!r.ok) note = r.status === 401 || r.status === 403 ? `needs sign-in or refuses (${r.status})` : "broken: HTTP " + r.status;
      } catch { note = "no answer"; }
      info.set(f.url, { note: note || "ok", warn: /broken|no answer/.test(note) ? note : "" });
      if (note) bad++;
      C.status(`Checking links ${++done}/${list.length}, ${bad} with problems…`);
      await new Promise((r) => setTimeout(r, 700));
    }
    stop = null;
    P().render();
    C.status(`Checked ${done} link(s): ${bad} with problems.`);
  }

  const linkItems = (list) => list.filter((f) => /^https?:/i.test(f.url)).map((f) => ({ url: opt.clean ? F.stripTracking(f.url) : f.url, text: f.text || f.alt || f.name }));

  async function toggleScroll(button) {
    try {
      scrolling = !scrolling;
      await C.page("autoscroll", scrolling);
      button.textContent = scrolling ? "Stop scrolling" : "Load lazy images";
      if (scrolling) C.status("Scrolling the page. Press Stop when enough has loaded, or wait.");
      else scan();
    } catch (e) { C.status(e.message); }
  }

  // ---------- drawing ----------
  const checkbox = (text, key, title) => {
    const { el } = P();
    const box = el("input", { type: "checkbox" });
    box.checked = !!opt[key];
    box.onchange = () => { opt[key] = box.checked; drawList(); }; // the bar stays, so focus does too
    return el("label", { class: "x-check", title: title || "" }, [box, " " + text]);
  };
  const select = (label, key, options, title) => {
    const { el } = P();
    const s = el("select", { "aria-label": label, title: title || label }, options.map(([v, t]) => el("option", { value: String(v), text: t })));
    s.value = String(opt[key]);
    s.onchange = () => { opt[key] = typeof opt[key] === "number" ? +s.value : s.value; drawList(); };
    return s;
  };
  let filterBox = null, pasteArea = null;
  function filter() {
    if (!filterBox) {
      filterBox = P().el("input", { type: "search", placeholder: "Filter by name, text or domain", "aria-label": "Filter files" });
      filterBox.oninput = () => { opt.text = filterBox.value.trim(); drawList(); };
    }
    return filterBox;
  }
  const setAll = (value) => {
    for (const f of shown) if (value === null ? !sel.has(f.url) : value) sel.add(f.url); else sel.delete(f.url);
    drawList();
  };

  function render() {
    const { el, btn, barEl, copy } = P();
    const all = data ? data.items : [];
    barEl.append(el("div", { class: "x-seg", role: "group", "aria-label": "What to list" }, [["files", "All files"], ["images", "Images"], ["links", "Links"]].map(([m, t]) => {
      const b = btn(t, t, () => { mode = m; last = -1; P().render(); }, mode === m ? "on" : "");
      b.setAttribute("aria-pressed", String(mode === m));
      b.dataset.mode = m;
      return b;
    })), filter());

    if (mode === "files") {
      const counts = {};
      for (const f of all) counts[f.kind] = (counts[f.kind] || 0) + 1;
      // pictures and links already have their own view above: type chips only when there is more
      if (kinds.size || KINDS.some((k) => counts[k] && k !== "image" && k !== "link")) barEl.append(el("div", { class: "x-chips", role: "group", "aria-label": "File types" }, KINDS.filter((k) => counts[k]).map((k) => {
        const b = btn(`${LABEL[k]} (${counts[k]})`, "Show only " + LABEL[k].toLowerCase(), () => { kinds.has(k) ? kinds.delete(k) : kinds.add(k); P().render(); }, kinds.has(k) ? "on" : "");
        b.setAttribute("aria-pressed", String(kinds.has(k)));
        return b;
      })));
    } else if (mode === "images") {
      barEl.append(
        select("Smallest size", "minSize", [[0, "Any size"], [64, "64 px and up"], [200, "200 px and up"], [600, "600 px and up"], [1200, "1200 px and up"]]),
        select("Convert WebP and AVIF", "convert", [["", "Keep format"], ["png", "WebP/AVIF to PNG"], ["jpg", "WebP/AVIF to JPG"]]),
        checkbox("Hide repeats", "repeats", "Show one of each picture, the largest offered")
      );
    } else {
      const g = { internal: 0, external: 0, file: 0 };
      for (const f of all) if (/^https?:/i.test(f.url) && (f.text || ["link", "document", "archive"].includes(f.kind))) g[F.linkGroup(f.url, pageUrl())]++;
      barEl.append(
        select("Link group", "linkGroup", [["all", "All links"], ["internal", `This site (${g.internal})`], ["external", `Other sites (${g.external})`], ["file", `Files (${g.file})`]]),
        select("Copy format", "format", [["plain", "Plain list"], ["markdown", "Markdown"], ["csv", "CSV"]]),
        checkbox("Remove tracking parts", "clean"),
        checkbox("Only in my selection", "onlySelected", "Links inside the text you selected before scanning")
      );
    }

    barEl.append(
      btn("Select all", "Select every listed item", () => setAll(true)),
      btn("Invert", "Invert the selection", () => setAll(null)),
      btn("None", "Clear the selection", () => { sel.clear(); drawList(); })
    );
    const rest = el("details", { class: "x-actions" }, [el("summary", { text: "More actions" })]);
    rest.open = actionsOpen;
    rest.addEventListener("toggle", () => (actionsOpen = rest.open));
    if (mode === "images") {
      const scrollBtn = btn(scrolling ? "Stop scrolling" : "Load lazy images", "Scroll the page so that lazy images load", () => toggleScroll(scrollBtn));
      rest.append(scrollBtn, btn("Find look-alikes", "Fetch the listed pictures without your cookies and hide ones that show the same thing", () => hideLookAlikes()));
    }
    if (mode !== "links") {
      barEl.append(
        btn("Download selected", "Save the selected files", download, "dl"),
        checkbox("Number", "number", "Prefix names with 01, 02… in page order"),
        checkbox("As one ZIP", "zip", "Read the files without your cookies and pack them")
      );
      rest.append(
        (() => { const box = el("input", { type: "checkbox" }); box.checked = C.infoFiles; box.onchange = () => (C.infoFiles = box.checked); return el("label", { class: "x-check", title: "Write name.ext.json with title, source, date and licence" }, [box, " Info file"]); })()
      );
    }
    barEl.append(btn("Copy links", "Copy the selected (or all listed) links", (e) => {
      const list = chosen().length ? chosen() : shown;
      copy(e.target, F.formatLinks(linkItems(list), mode === "links" ? opt.format : "plain"));
    }));

    if (mode === "links") {
      const checker = btn(stop ? "Stop checking" : "Check for broken links", "Ask each address once, slowly", () => checkLinks(checker));
      barEl.append(
        btn("Copy open tabs", "Copy this window's tabs as a titled list", async (e) => {
          const r = await P().bg({ kind: "x-tabs" });
          if (!r.ok) return C.status(r.error);
          const picked = r.tabs.filter((t) => t.selected).length > 1 ? r.tabs.filter((t) => t.selected) : r.tabs;
          copy(e.target, F.formatLinks(picked.map((t) => ({ url: opt.clean ? F.stripTracking(t.url) : t.url, text: t.title })), opt.format === "csv" ? "csv" : "markdown"));
          C.status(`${picked.length} tab(s) copied.`);
        }),
        checker
      );
    } else {
      rest.append(
        btn("Check", "Read size, type and first bytes of the selected files", check),
        btn("Lecture set", "Pick every lecture file, numbered, in one folder", () => {
          mode = "files";
          sel.clear();
          for (const f of all) if (["document", "archive", "video", "audio"].includes(f.kind)) sel.add(f.url);
          kinds.clear(); for (const f of all) if (sel.has(f.url)) kinds.add(f.kind);
          opt.number = true; opt.folder = U.safeName(U.cleanTitle(data.title || C.host()), 80);
          P().render();
          C.status(`${sel.size} file(s) selected, numbered in page order, folder "${opt.folder}". Press Download selected.`);
        })
      );
    }
    rest.append(
      btn("To project", "Add the selected items to the current research project", () => {
        const list = chosen();
        if (!list.length) return C.status("Select items first.");
        FA.moreView.addToProject(list.map((f) => ({ type: f.kind === "image" ? "image" : f.kind === "video" ? "video" : "file", title: f.text || f.alt || f.name, url: f.url, pageUrl: pageUrl() })));
      }),
      btn("Save page", "Save this whole page as one .mhtml file", async (e) => {
        e.target.disabled = true; C.status("Saving the page…");
        const r = await P().bg({ kind: "save-page" });
        C.status(r.ok ? "Page saved: " + r.filename : "Not saved: " + r.error);
        e.target.disabled = false;
      }),
      btn("↻", "Scan again", () => { opt.folder = ""; scan(); })
    );
    barEl.append(rest);
    if (!chrome.pageCapture) [...barEl.querySelectorAll("button")].find((b) => b.textContent === "Save page").hidden = true;
    drawList();
  }

  function extras(wrap) {
    const { el, btn, copy } = P();
    if (mode === "images" && data && (data.license || data.author)) {
      const line = [`"${U.cleanTitle(data.title || C.host())}"`, data.author && "by " + data.author, pageUrl(), data.license && "licence: " + data.license + (data.licenseText ? " (" + data.licenseText + ")" : "")].filter(Boolean).join(", ");
      wrap.append(el("div", { class: "x-note" }, [el("span", { text: data.license ? "The page declares a licence. Credit line: " + line : "The page names an author but no licence. " + line }), btn("Copy credit", "Copy the credit line", (e) => copy(e.target, line), "mini")]));
    }
    if (mode === "files" && os) {
      const scored = (data ? data.items : []).filter((f) => ["archive", "link", "document"].includes(f.kind) && /\.(exe|msi|dmg|pkg|zip|7z|gz|xz|appimage|deb|rpm|apk|msix)$/i.test(f.name)).map((f) => [F.assetScore(f.name, os, arch), f]);
      const best = scored.filter((x) => x[0] > 0).sort((a, b) => b[0] - a[0])[0];
      if (best && scored.length > 2) wrap.append(el("div", { class: "x-note" }, [el("span", { text: `Probably the one for this computer (${os}, ${arch}): ${best[1].name}. Check it against the page.` }), btn("Select it", "Select this file only", () => { sel.clear(); sel.add(best[1].url); drawList(); }, "mini")]));
    }
    const paper = (data ? data.items : []).find((f) => f.paper);
    if (mode === "files" && paper) wrap.append(el("div", { class: "x-note" }, [el("span", { text: "This page links a paper PDF: " + paper.name }), btn("Select it", "Select the paper", () => { sel.clear(); sel.add(paper.url); drawList(); }, "mini")]));
  }

  function paintCount() {
    const n = chosen().length;
    C.status(`${shown.length} shown` + (n ? `, ${n} selected` : "") + (shown.length > 600 ? ". Only the first 600 are drawn: filter to see the rest." : "."));
  }
  function pick(i, ev) {
    const f = shown[i];
    const on = !sel.has(f.url);
    if (ev.shiftKey && last >= 0) {
      for (let k = Math.min(i, last); k <= Math.max(i, last); k++) on ? sel.add(shown[k].url) : sel.delete(shown[k].url);
    } else on ? sel.add(f.url) : sel.delete(f.url);
    last = i;
  }
  function syncBoxes(root) {
    for (const box of root.querySelectorAll("input[data-i]")) box.checked = sel.has(shown[+box.dataset.i].url);
    paintCount();
  }

  // drag a rectangle over the grid to select what it touches
  function rectangle(grid) {
    let start = null, box = null, before = null, moved = false;
    grid.addEventListener("pointerdown", (e) => { if (e.button === 0 && e.target.tagName !== "INPUT") { start = [e.clientX, e.clientY]; before = new Set(sel); moved = false; } });
    grid.addEventListener("pointermove", (e) => {
      if (!start || !(e.buttons & 1)) return;
      if (!moved && Math.hypot(e.clientX - start[0], e.clientY - start[1]) < 8) return;
      if (!moved) { moved = true; box = P().el("div", { class: "x-rect" }); document.body.append(box); grid.setPointerCapture(e.pointerId); }
      const l = Math.min(start[0], e.clientX), t = Math.min(start[1], e.clientY), r = Math.max(start[0], e.clientX), b = Math.max(start[1], e.clientY);
      Object.assign(box.style, { left: l + "px", top: t + "px", width: r - l + "px", height: b - t + "px" });
      sel.clear(); for (const u of before) sel.add(u);
      for (const n of grid.querySelectorAll(".file")) {
        const c = n.getBoundingClientRect();
        if (c.left < r && c.right > l && c.top < b && c.bottom > t) sel.add(shown[+n.querySelector("input").dataset.i].url);
      }
      syncBoxes(grid);
    });
    const end = () => { start = null; if (box) box.remove(); box = null; };
    grid.addEventListener("pointerup", end);
    grid.addEventListener("pointercancel", end);
    grid.addEventListener("dragstart", (e) => e.preventDefault());
    grid.addEventListener("click", (e) => { if (moved) { e.preventDefault(); e.stopPropagation(); moved = false; } }, true);
  }

  function drawList() {
    const { el, btn, listEl } = P();
    if (P().view !== "files") return;
    if (!data) return listEl.replaceChildren(el("div", { class: "empty", text: "Scanning…" }));
    shown = visible();
    const wrap = el("div", { class: "x-wrap" });
    extras(wrap);
    if (mode === "links") wrap.append(pasteBox());
    if (!shown.length) {
      wrap.append(el("div", { class: "empty", text: data.items.length ? "Nothing of this kind. Change the filters above." : "No files found on this page. Press ↻ after it has loaded." }));
    } else {
      const grid = el("div", { class: mode === "links" ? "x-links" : "files" });
      shown.slice(0, 600).forEach((f, i) => {
        const cb = el("input", { type: "checkbox", "data-i": String(i), "aria-label": "Select " + f.name });
        cb.checked = sel.has(f.url);
        cb.onclick = (e) => { e.stopPropagation(); pick(i, e); syncBoxes(grid); };
        const checked = info.get(f.url);
        const note = checked ? el("span", { class: checked.warn ? "x-warn" : "x-dim", text: checked.warn || checked.note }) : runsCode(f) && mode !== "links" ? el("span", { class: "x-warn", text: "can run code" }) : null;
        let node;
        if (mode === "links") {
          node = el("label", { class: "x-link", title: f.url }, [cb, el("span", { class: "x-ltext" }, [el("b", { text: f.text || f.name }), el("span", { class: "x-dim", text: f.url.slice(0, 200) }), note])]);
        } else {
          const pic = f.kind === "image" ? el("img", { src: f.url, alt: f.alt || "", loading: "lazy", referrerpolicy: "no-referrer", draggable: "false" }) : el("span", { class: "fkind", text: f.paper ? "paper" : f.kind });
          if (f.kind === "image" && !f.w) pic.addEventListener("load", () => { f.w = pic.naturalWidth; f.h = pic.naturalHeight; node.querySelector(".fname").textContent = `${f.name} (${f.w}×${f.h})`; });
          node = el("label", { class: "file", title: f.url + (f.alt ? "\n" + f.alt : "") }, [cb, pic, el("span", { class: "fname", text: (mode === "files" && f.text && f.kind !== "image" ? nameFor(f) : f.name) + (f.w ? ` (${f.w}×${f.h})` : "") }), note]);
        }
        node.addEventListener("click", (e) => { if (e.target === cb) return; e.preventDefault(); pick(i, e); syncBoxes(grid); });
        grid.append(node);
      });
      if (mode !== "links") rectangle(grid);
      wrap.append(grid);
    }
    listEl.replaceChildren(wrap);
    paintCount();
  }

  // many addresses at once into the download queue
  function pasteBox() {
    const { el, btn } = P();
    if (!pasteArea) {
      const area = el("textarea", { rows: "3", placeholder: "Paste addresses, one or many per line", "aria-label": "Addresses to queue" });
      pasteArea = el("details", { class: "x-box" }, [el("summary", { text: "Paste a list of addresses into the queue" }), area, btn("Add to queue", "Queue every address", async () => {
        const urls = F.parseUrlList(area.value);
        if (!urls.length) return C.status("No http(s) addresses found in the box.");
        const r = await P().bg({ kind: "queue-add", items: urls.map((u) => { const c = U.classify(u, ""); return { mediaUrl: u, url: u, type: c.type || "file", pageUrl: pageUrl(), filename: U.nameFromUrl(u) }; }) });
        if (!r.ok) return C.status(r.error);
        area.value = "";
        C.status(`${(r.added || []).length} added to the queue` + (r.dup && r.dup.length ? `, ${r.dup.length} already there` : "") + ".");
      }, "x-btn")]);
    }
    return pasteArea;
  }

  FA.filesView = { render, enter, scan, pageChanged, setMode: (m) => { mode = m; }, get items() { return data ? data.items : []; }, select: (urls) => { sel.clear(); urls.forEach((u) => sel.add(u)); drawList(); } };
})();
