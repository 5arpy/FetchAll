// More view: tools that are not about downloading media - save the page,
// text and data, research, checking files, about and privacy.
(function () {
  const FA = window.FA, U = FA.util, F = FA.formats, C = FA.common;
  const P = () => FA.panel;
  const el = (...a) => P().el(...a);
  const btn = (text, title, fn, cls) => P().btn(text, title, async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    try { await C.refreshTab(); await fn(e, b); } catch (err) { C.status(String((err && err.message) || err)); }
    b.disabled = false;
  }, cls || "x-btn");
  const row = (...kids) => el("div", { class: "row" }, kids);
  const hint = (text) => el("div", { class: "hint", text });
  const select = (label, options) => el("select", { "aria-label": label, title: label }, options.map(([v, t]) => el("option", { value: v, text: t })));
  const copyBtn = (label, make) => btn(label, label, async (e, b) => { const text = await make(); if (text) await P().copy(b, text); }, "mini");
  const saveNote = (name) => C.status("Saved " + name);
  const stored = async (key) => (await chrome.storage.local.get(key))[key] || [];
  const store = async (msg) => { const r = await P().bg({ kind: "x-store", ...msg }); if (!r.ok) throw new Error(r.error); };
  const pageUrl = C.pageUrl;

  // ---------- save this page ----------
  const WHAT = [["article", "Main article"], ["selection", "My selection"], ["picked", "Part I point at"], ["page", "Whole page"]];
  const FORMATS = [["single", "One HTML file, as it looks"], ["reader", "Clean reading copy (HTML)"], ["md", "Markdown"], ["txt", "Plain text"], ["pdf", "PDF (print window)"], ["epub", "EPUB book"], ["mhtml", "MHTML (Chrome)"], ["warc", "WARC archive"], ["wacz", "WACZ archive (replayable)"]];

  async function noteLines(url) {
    return (await stored("fetchall_notes")).filter((n) => n.url.split("#")[0] === String(url).split("#")[0]);
  }
  // Save what an article read ({meta, tree}) as one of the reading formats.
  async function saveArticle(got, format, folder) {
    const meta = { ...got.meta, saved: new Date().toISOString() };
    const stem = C.stemFor(meta.title, meta.url);
    const about = { url: meta.url, title: meta.title, kind: format, folder, licence: meta.license };
    const notes = await noteLines(meta.pageUrl || meta.url);
    const tree = notes.length ? F.applyHighlights(got.tree, notes.map((n) => n.quote)) : got.tree;
    if (format === "md") return C.save(stem, "md", F.markdownDoc(meta, tree) + (notes.length ? "\n## Your highlights and notes\n\n" + notes.map((n) => `- ${n.quote ? "> " + F.oneLine(n.quote) : ""} ${n.note}`).join("\n") + "\n" : ""), "text/markdown;charset=utf-8", about);
    if (format === "txt") return C.save(stem, "txt", `${meta.title}\n${meta.url}\n\n${F.toText(tree)}`, "text/plain;charset=utf-8", about);
    if (format === "epub") {
      C.status("Reading pictures for the book…");
      return C.save(stem, "epub", F.epubParts(meta.title, [{ meta, tree }], await C.images([tree])), "application/epub+zip", about);
    }
    C.status("Reading pictures…");
    const embedded = C.embed(tree, await C.images([tree]));
    return C.save(stem, "html", F.readerHtml(meta, embedded, { notes }), "text/html;charset=utf-8", { ...about, kind: "reading copy" });
  }
  async function openReader(got) {
    const meta = { ...got.meta, saved: new Date().toISOString() };
    const notes = await noteLines(meta.pageUrl || meta.url);
    await chrome.storage.session.set({ fa_reader: { meta, tree: F.applyHighlights(got.tree, notes.map((n) => n.quote)), notes } });
    const r = await P().bg({ kind: "x-open", url: "reader.html" });
    if (!r.ok) throw new Error(r.error);
    C.status("Opened a clean copy in a new tab. Use its Print button and choose Save as PDF.");
  }
  async function savePageAs(what, format) {
    if (format === "mhtml") {
      const r = await P().bg({ kind: "save-page" });
      if (!r.ok) throw new Error("Not saved: " + r.error);
      return saveNote(r.filename);
    }
    if (format === "single" || format === "warc" || format === "wacz") {
      C.status("Reading the page…");
      const snap = await C.page("snapshot", "faRes" + U.newId("n") + "_");
      const meta = snap.meta;
      const stem = C.stemFor(meta.title, meta.url);
      if (format === "single") {
        const out = await C.selfContained(snap, (i, n) => C.status(`Reading the page's files ${i}/${n}…`));
        const name = await C.save(stem, "html", out.html, "text/html;charset=utf-8", { url: meta.pageUrl, title: meta.title, kind: "page (single HTML)", licence: meta.license });
        return C.status("Saved " + name + (out.missed ? `. ${out.missed} file(s) could not be read and are left out.` : ""));
      }
      return saveWarc(snap, stem, format === "wacz");
    }
    const got = await C.page("article", what);
    if (format === "pdf") return openReader(got);
    return saveNote(await saveArticle(got, format));
  }
  // The page and its files, requested again now, as response records.
  async function saveWarc(snap, stem, wacz) {
    const urls = [snap.meta.pageUrl.split("#")[0], ...snap.sheets.map((s) => s.href).filter(Boolean), ...snap.resources].slice(0, 400);
    const records = new Array(urls.length);
    let total = 0, done = 0;
    await C.pool(urls, 4, async (url, i) => {
      if (total < 300_000_000) {
        try {
          const r = await C.fetchBytes(url, 50_000_000);
          total += r.data.length;
          records[i] = { url, status: r.status, headers: r.headers, body: r.data, date: Date.now() };
        } catch {}
      }
      C.status(`Requesting ${++done}/${urls.length} for the archive…`);
    });
    const ok = records.filter(Boolean);
    if (!ok.length) throw new Error("Nothing could be requested again.");
    const about = { url: snap.meta.pageUrl, title: snap.meta.title, kind: wacz ? "WACZ" : "WARC" };
    const name = wacz
      ? await C.save(stem, "wacz", F.zipParts(await F.waczFiles(ok, { url: ok[0].url, title: snap.meta.title })), "application/octet-stream", about)
      : await C.save(stem, "warc", F.warcParts(ok), "application/warc", about);
    C.status(`Saved ${name}: ${ok.length} of ${urls.length} responses, requested again without your cookies.`);
  }

  async function waitPick(mode) {
    await C.page("pick", mode);
    C.status("Now click on the page. Esc finishes.");
    let shown = -1; // write only on a change, so other tools' messages stay readable
    for (;;) {
      await new Promise((r) => setTimeout(r, 500));
      const s = await C.page("pickState");
      if (!s.picking) return s;
      if (mode === "hide" && s.hidden !== shown) C.status(`${(shown = s.hidden)} thing(s) hidden. Click more, or press Esc.`);
    }
  }

  function saveSection() {
    const what = select("What to save", WHAT), format = select("Format", FORMATS);
    if (!chrome.pageCapture) format.querySelector('[value="mhtml"]').remove();
    format.value = "single"; what.value = "page";
    const sync = () => {
      const whole = ["single", "mhtml", "warc", "wacz"].includes(format.value);
      if (whole) what.value = "page";
      what.disabled = whole;
    };
    format.onchange = () => { sync(); if (!what.disabled && what.value === "page") what.value = "article"; };
    sync();
    const tabsBox = el("div", { class: "x-list", hidden: true });
    return [
      row(format, what, btn("Save", "Save in the chosen format", async () => {
        if (what.value === "picked" && !what.disabled && !(await C.page("pickState")).picked) {
          const s = await waitPick("part");
          if (!s.picked) return C.status("Nothing was picked.");
        }
        await savePageAs(what.value, format.value);
      }, "x-btn dl x-save")),
      row(
        btn("Point at a part", "Choose the part of the page to save", async () => {
          const s = await waitPick("part");
          if (!s.picked) return C.status("Nothing was picked.");
          if (["single", "mhtml", "warc", "wacz"].includes(format.value)) { format.value = "reader"; sync(); }
          what.value = "picked";
          C.status("Part chosen. Pick a format and press Save.");
        }, "mini"),
        btn("Hide clutter", "Click things away before saving", async () => { const s = await waitPick("hide"); C.status(`${s.hidden} thing(s) hidden. Save now, or undo.`); }, "mini"),
        btn("Undo hiding", "Show the hidden things again", async () => { await C.page("unhide"); C.status("Everything is shown again."); }, "mini")
      ),
      row(
        btn("Save several tabs", "Choose tabs of this window to save", async () => {
          const r = await P().bg({ kind: "x-tabs" });
          if (!r.ok) throw new Error(r.error);
          const multi = r.tabs.filter((t) => t.selected).length > 1;
          const boxes = r.tabs.map((t) => { const c = el("input", { type: "checkbox" }); c.checked = multi ? t.selected : t.current; return [c, t]; });
          const fmt = select("Format for the tabs", [["reader", "Reading copies (HTML)"], ["md", "Markdown"], ["epub-one", "One EPUB book"], ...(chrome.pageCapture ? [["mhtml", "MHTML"]] : [])]);
          tabsBox.hidden = false;
          tabsBox.replaceChildren(...boxes.map(([c, t]) => el("label", { class: "x-check", title: t.url }, [c, " " + t.title.slice(0, 90)])), row(fmt, btn("Save ticked tabs", "Save them", () => saveTabs(boxes.filter(([c]) => c.checked).map(([, t]) => t), fmt.value))));
        }, "mini"),
        btn("Look up in web archive", "Open the public web archive for this address", () => archive("https://web.archive.org/web/2/"), "mini"),
        btn("Send to web archive", "Ask the public web archive to keep a copy", async () => {
          const url = archivable();
          if (await C.confirmBar(tabsBox.parentElement, "This sends the address to web.archive.org, which keeps a public copy: " + url, "Send")) await archive("https://web.archive.org/save/");
        }, "mini")
      ),
      tabsBox,
      hint("Saved copies carry no scripts and load nothing from the network. Pay and sign-up screens are not saved around. Highlights and notes for this page are included in reading copies.")
    ];
  }
  // what may be told to the public web archive: no access tokens, nothing local
  const archivable = () => {
    if (U.isPrivate(pageUrl())) throw new Error("This page is on this computer or local network: its address is not sent anywhere.");
    return U.stripTokens(F.stripTracking(pageUrl()));
  };
  async function archive(prefix) {
    if (!U.isHttp(pageUrl())) throw new Error("This page has no web address.");
    const r = await P().bg({ kind: "x-open", url: prefix + archivable() });
    if (!r.ok) throw new Error(r.error);
  }
  async function saveTabs(tabs, format) {
    if (!tabs.length) return C.status("Tick at least one tab.");
    const chapters = [], failed = [];
    let saved = 0;
    for (let i = 0; i < tabs.length; i++) {
      C.status(`Tab ${i + 1} of ${tabs.length}…`);
      const r = await P().bg(format === "mhtml" ? { kind: "x-tab-op", tab: tabs[i].id, op: "mhtml" } : { kind: "x-tab-op", tab: tabs[i].id, op: "article", args: ["article"] });
      const problem = !r.ok ? r.error : r.data && r.data.error;
      if (problem) { failed.push(`${tabs[i].title.slice(0, 40)}: ${problem}`); continue; }
      if (format === "epub-one") chapters.push(r.data);
      else if (format !== "mhtml") await saveArticle(r.data, format, "tabs " + C.today());
      saved++;
    }
    if (chapters.length) await C.save(`${chapters.length} pages ${C.today()}`, "epub", F.epubParts("Saved pages " + C.today(), chapters, await C.images(chapters.map((c) => c.tree))), "application/epub+zip", { kind: "EPUB" });
    C.status(`${saved} of ${tabs.length} tab(s) saved` + (failed.length ? ". Not saved: " + failed[0] : "."));
  }

  // ---------- text, tables, data ----------
  function dataSection() {
    const out = el("div", { class: "x-list" });
    const head = (t) => el("b", { text: t });
    const item = (label, ...actions) => el("div", { class: "x-item" }, [el("span", { text: label }), row(...actions)]);
    const show = (nodes, none) => { out.replaceChildren(...nodes); if (!nodes.length) out.append(hint(none)); };
    const saveAs = (label, name, ext, make, type) => btn(label, label, async () => saveNote(await C.save(name, ext, make(), type, { kind: ext })), "mini");
    const zipAll = (label, files) => btn(label, label, async () => saveNote(await C.save(C.stemFor((await C.page("meta")).title, pageUrl()) + " " + label.replace(/^All | as ZIP$/g, ""), "zip", F.zipParts(files), "application/zip", { kind: "zip" })), "mini");
    const csv = (rows) => "﻿" + F.toCsv(rows);

    return [
      row(
        btn("Tables", "Find the tables on this page", async () => {
          const tables = await C.page("tables");
          const name = (t, i) => U.safeName(t.caption || `table ${i + 1}`, 60);
          show([
            ...(tables.length > 1 ? [row(zipAll("All tables as ZIP", tables.map((t, i) => ({ name: `${i + 1} ${name(t, i)}.csv`, data: csv(t.rows) }))), copyBtn("Copy all as Markdown", () => tables.map((t) => F.mdTable(t.rows)).join("\n")))] : []),
            ...tables.map((t, i) => item(`${t.caption || "Table " + (i + 1)} (${t.rows.length} × ${t.rows[0].length}): ${t.rows[0].filter(Boolean).slice(0, 4).join(", ").slice(0, 80)}`, saveAs("Save CSV", name(t, i), "csv", () => csv(t.rows), "text/csv;charset=utf-8"), copyBtn("Copy Markdown", () => F.mdTable(t.rows))))
          ], "No data tables found.");
        }, "x-btn x-tables"),
        btn("List from a card", "Click one item of a repeating list to get all as CSV", async () => {
          const s = await waitPick("card");
          if (!s.cards || s.cards.rows.length < 2) return C.status("No repeating list found there.");
          show([item(`${s.cards.count} items, ${s.cards.rows[0].length} columns`, saveAs("Save CSV", "list", "csv", () => csv(s.cards.rows), "text/csv;charset=utf-8"), copyBtn("Copy Markdown", () => F.mdTable(s.cards.rows)))], "");
          C.status("List read.");
        }),
        btn("Code blocks", "Find code on this page", async () => {
          const blocks = await C.page("code");
          const ext = (l) => ({ javascript: "js", typescript: "ts", python: "py", ruby: "rb", shell: "sh.txt", bash: "sh.txt", powershell: "ps1.txt", markdown: "md", rust: "rs", csharp: "cs", "c++": "cpp", yaml: "yml" })[l] || (/^(js|ts|py|json|html|css|c|cpp|java|go|rs|php|sql|xml|yml|yaml|md|toml|ini)$/.test(l) ? l : "txt");
          // saved as text: a script from a web page should not run on a double click
          const fileExt = (l) => (F.isRisky("a." + ext(l)) || ext(l) === "html" ? ext(l) + ".txt" : ext(l));
          show([
            ...(blocks.length > 1 ? [row(zipAll("All code as ZIP", blocks.map((b, i) => ({ name: `code ${i + 1}.${fileExt(b.lang)}`, data: b.text }))))] : []),
            ...blocks.map((b, i) => item(`${b.lang || "code"}: ${b.text.trim().split("\n")[0].slice(0, 70)}`, saveAs("Save", `code ${i + 1}`, fileExt(b.lang), () => b.text), copyBtn("Copy", () => b.text)))
          ], "No code blocks found.");
        }),
        btn("Equations", "Find equations on this page", async () => {
          const eqs = await C.page("equations");
          show(eqs.map((e) => item((e.tex || "MathML equation").slice(0, 100), ...(e.tex ? [copyBtn("Copy TeX", () => e.tex)] : []), ...(e.mathml ? [copyBtn("Copy MathML", () => e.mathml)] : []))), "No equations found.");
        }),
        btn("Events and recipes", "Read the data the page declares about itself", async () => {
          const ld = await C.page("ld");
          const items = F.ldItems(ld.blocks), events = F.events(items), recipes = F.recipes(items);
          const nodes = [];
          if (events.length) nodes.push(head(`${events.length} event(s)`), ...events.slice(0, 5).map((e) => hint(`${e.name} - ${e.startDate}`)), row(saveAs("Save calendar file", "events", "ics", () => F.toIcs(events, ld.meta.url), "text/calendar;charset=utf-8")));
          for (const r of recipes.slice(0, 5)) nodes.push(item("Recipe: " + (r.name || ""), saveAs("Save recipe", U.safeName(String(r.name || "recipe"), 80), "md", () => F.recipeText(r, ld.meta.url), "text/markdown;charset=utf-8"), copyBtn("Copy", () => F.recipeText(r, ld.meta.url))));
          if (items.length) nodes.push(item(`Declared data: ${[...new Set(items.map((i) => String(i["@type"])))].slice(0, 8).join(", ")}`, saveAs("Save JSON", "page data", "json", () => JSON.stringify(items, null, 2), "application/json")));
          show(nodes, "This page declares no structured data.");
        }, "x-btn x-ld")
      ),
      row(copyBtn("Copy as clean text", async () => {
        const sel = await C.page("selection");
        return F.toText((await C.page("article", sel.text ? "selection" : "article")).tree);
      }), copyBtn("Copy as Markdown", async () => {
        const sel = await C.page("selection");
        return F.toMarkdown((await C.page("article", sel.text ? "selection" : "article")).tree);
      }), hint("Uses your selection, or the main article.")),
      out
    ];
  }

  // ---------- research ----------
  let currentProject = "";
  const projects = () => stored("fetchall_projects");
  async function ensureProject() {
    const list = await projects();
    let p = list.find((x) => x.id === currentProject) || list[0];
    if (!p) {
      p = { id: U.newId("j"), name: "My project", items: [] };
      await store({ list: "projects", put: p });
    }
    currentProject = p.id;
    return p;
  }
  async function addToProject(items) {
    const p = await ensureProject();
    await store({ list: "projects", append: { id: p.id, items } });
    C.status(`${items.length} item(s) added to "${p.name}" (More, Research).`);
    paintResearch();
  }
  async function addSelectionNote(noteText) {
    const s = await C.page("selection");
    if (!s.text && !noteText) throw new Error("Select some text on the page, or type a note.");
    await store({ list: "notes", put: { quote: s.text, note: noteText, url: s.meta.pageUrl, title: s.meta.title } });
    return s;
  }

  async function exportProject(p) {
    C.status("Packing the project…");
    const files = [], rows = [], used = new Set(["index.html"]);
    const link = (href, text) => `<a href="${F.esc(href)}">${F.esc(text)}</a>`;
    let missed = 0;
    for (const it of p.items) {
      let local = "";
      if (it.type === "page" && it.tree) {
        local = F.uniqueName("pages/" + U.safeName(it.title || "page", 80) + ".html", used);
        files.push({ name: local, data: F.readerHtml(it.meta || { title: it.title, url: it.url }, C.embed(it.tree, await C.images([it.tree]))) });
      } else if ((it.type === "image" || it.type === "file") && it.url) {
        try {
          const r = await C.fetchBytes(it.url, 100_000_000);
          if (r.type === "text/html" && it.type === "file") throw new Error("web page");
          let base = it.url.startsWith("data:") ? "image." + (r.type.split("/")[1] || "bin").replace("svg+xml", "svg") : U.pathOf(it.url).split("/").pop() || "file";
          try { base = decodeURIComponent(base); } catch {}
          local = F.uniqueName("files/" + U.safeName(base, 100), used);
          files.push({ name: local, data: r.data });
        } catch { missed++; }
      }
      const source = U.isHttp(it.pageUrl || it.url) ? it.pageUrl || it.url : "";
      rows.push(`<li><b>${F.esc(it.type)}</b>: ${local ? link(local.split("/").map(encodeURIComponent).join("/"), it.title || local) : U.isHttp(it.url) ? link(it.url, it.title || it.url) : F.esc(it.title)}${it.text ? `<blockquote>${F.esc(it.text)}</blockquote>` : ""}<br><small>${new Date(it.time).toISOString().slice(0, 10)}${source ? " · " + link(source, "source") : ""}</small></li>`);
    }
    const notes = await stored("fetchall_notes");
    const mine = notes.filter((n) => p.items.some((it) => (it.pageUrl || it.url).split("#")[0] === n.url.split("#")[0]));
    const index = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${F.SAVED_CSP}"><title>${F.esc(p.name)}</title><style>${F.READER_CSS}li{margin-bottom:1em}</style></head><body><h1>${F.esc(p.name)}</h1><ul>${rows.join("\n")}</ul>${mine.length ? `<h2>Highlights and notes</h2><ul>${mine.map((n) => `<li>${n.quote ? `<blockquote>${F.esc(n.quote)}</blockquote>` : ""}${F.esc(n.note)}<br><small>${link(F.textFragment(n.url, n.quote), n.title || n.url)}</small></li>`).join("")}</ul>` : ""}</body></html>`;
    files.unshift({ name: "index.html", data: index });
    const name = await C.save(U.safeName(p.name), "zip", F.zipParts(files), "application/zip", { kind: "project", title: p.name });
    C.status(`Saved ${name}` + (missed ? `. ${missed} file(s) could not be read; their links are kept.` : "."));
  }

  let paintResearch = () => {};
  function researchSection() {
    const style = select("Citation style", [["apa", "APA"], ["mla", "MLA"], ["chicago", "Chicago"], ["bibtex", "BibTeX"], ["ris", "RIS"]]);
    const citation = async () => {
      const m = await C.page("meta");
      return { m, text: F.cite(style.value, { ...m, url: F.stripTracking(m.url), accessed: C.today() }) };
    };
    const citeOut = el("div", { class: "x-out" });
    const note = el("input", { type: "text", placeholder: "Your note (optional)", "aria-label": "Note" });
    const notesBox = el("div", { class: "x-list" }), projectBox = el("div", { class: "x-list" }), logBox = el("div", { class: "x-list" });
    const pick = el("select", { "aria-label": "Project" });
    const name = el("input", { type: "text", placeholder: "New project name", "aria-label": "New project name" });
    pick.onchange = () => { currentProject = pick.value; paintResearch(); };

    paintResearch = async () => {
      const notes = await stored("fetchall_notes"), list = await projects(), log = await stored("fetchall_log");
      notesBox.replaceChildren(...notes.slice(0, 30).map((n) => el("div", { class: "x-item" }, [
        el("span", { text: (n.quote ? `“${n.quote.slice(0, 160)}” ` : "") + n.note }),
        el("span", { class: "x-dim", text: n.title }),
        row(copyBtn("Copy with link", () => `${n.quote ? `"${n.quote}" ` : ""}${n.note ? n.note + " " : ""}${F.textFragment(n.url, n.quote)}`), btn("Delete", "Delete this note", async () => { await store({ list: "notes", remove: n.id }); paintResearch(); }, "mini"))
      ])));
      if (notes.length) notesBox.prepend(row(btn("Save all notes", "Save notes as Markdown", async () => saveNote(await C.save("notes " + C.today(), "md", notes.map((n) => `${n.quote ? "> " + n.quote.replace(/\n/g, "\n> ") + "\n\n" : ""}${n.note ? n.note + "\n\n" : ""}[${n.title || n.url}](${F.textFragment(n.url, n.quote)}) · ${new Date(n.time).toISOString().slice(0, 10)}\n`).join("\n---\n\n"), "text/markdown;charset=utf-8", { kind: "notes" })), "mini"), hint(`${notes.length} note(s)`)));
      const p = list.find((x) => x.id === currentProject) || list[0];
      currentProject = p ? p.id : "";
      pick.replaceChildren(...list.map((x) => el("option", { value: x.id, text: `${x.name} (${x.items.length})` })));
      pick.value = currentProject;
      pick.hidden = !list.length;
      projectBox.replaceChildren(...(p ? p.items.slice(0, 50).map((it) => el("div", { class: "x-item x-line" }, [el("span", { text: `${it.type}: ${it.title || it.url || it.text}`.slice(0, 110), title: it.url }), btn("×", "Remove from project", async () => {
        // from the list as it is now, not as it was when this was painted
        const now = (await stored("fetchall_projects")).find((x) => x.id === p.id) || p;
        await store({ list: "projects", put: { ...now, items: now.items.filter((x) => x.id !== it.id) } });
        paintResearch();
      }, "mini")])) : [hint("No project yet. Add a page, a note or selected files.")]));
      logBox.replaceChildren(...(log.length ? [row(hint(`${log.length} save(s) recorded: what, where from, when, SHA-256.`), btn("Save log as CSV", "Export the source log", async () => {
        const history = await stored("fetchall_history");
        // a spreadsheet gets passed around: addresses lose their access tokens
        const from = (u) => U.stripTokens(F.stripTracking(u || ""));
        const rows = [["when", "what", "file", "source", "title", "bytes", "sha256"], ...log.map((e) => [new Date(e.time).toISOString(), e.kind, e.filename, from(e.url), e.title, e.size || "", e.sha256]), ...history.filter((h) => h.status === "done").map((h) => [new Date(h.date).toISOString(), h.type, h.filename, from(h.url), "", h.size || "", h.sha256 || ""])];
        saveNote(await C.save("source log " + C.today(), "csv", "﻿" + F.toCsv(rows), "text/csv;charset=utf-8", { kind: "log" }));
      }, "mini"), btn("Clear log", "Forget the source log", async () => { await store({ list: "log", clear: true }); paintResearch(); }, "mini"))] : [hint("Files saved by these tools are listed here, with source and SHA-256.")]));
    };
    paintResearch();

    return [
      el("b", { text: "Cite this page" }),
      row(style, btn("Copy citation", "Copy a citation of this page", async (e, b) => { const c = await citation(); citeOut.textContent = c.text; await P().copy(b, c.text); }, "x-btn x-cite"), btn("Save .bib / .ris", "RIS when RIS is selected, otherwise BibTeX", async () => {
        const s = style.value === "ris" ? "ris" : "bibtex";
        const m = await C.page("meta");
        saveNote(await C.save(C.stemFor(m.title, m.url), s === "ris" ? "ris" : "bib", F.cite(s, { ...m, accessed: C.today() }), "text/plain;charset=utf-8", { kind: "citation", url: m.url }));
      }, "mini")),
      citeOut,
      el("b", { text: "Quotes, highlights and notes" }),
      note,
      row(
        btn("Add selection as note", "Keep the selected text", async () => { await addSelectionNote(note.value.trim()); note.value = ""; C.status("Note kept."); await paintResearch(); }, "x-btn x-note-add"),
        btn("Mark them on this page", "Highlight the quotes you kept from this page", async () => {
          const bare = (u) => F.stripTracking(String(u || "")).replace(/#.*$/, "");
          const here = bare(P().page.mainUrl || P().tabUrl);
          const quotes = (await stored("fetchall_notes")).filter((n) => n.quote && bare(n.url) === here).map((n) => n.quote);
          if (!quotes.length) return C.status("No kept quotes from this page.");
          let r = null;
          try { r = await chrome.tabs.sendMessage(P().tabId, { kind: "fa-player", op: "highlight", quotes }, { frameId: 0 }); } catch {}
          C.status(r && r.ok ? `Marked ${r.found} of ${quotes.length} quote(s) on the page.` : "Reload the page, then try again.");
        }, "x-btn x-note-mark"),
        copyBtn("Copy quote with link", async () => {
          const s = await C.page("selection");
          if (!s.text) throw new Error("Select some text on the page first.");
          return `"${s.text}" - ${s.meta.title}, ${F.textFragment(F.stripTracking(s.meta.url), s.text)} (${C.today()})`;
        })
      ),
      notesBox,
      el("b", { text: "Project" }),
      row(pick, name, btn("New", "Create a project", async () => {
        const p = { id: U.newId("j"), name: name.value.trim() || "Project " + C.today(), items: [] };
        await store({ list: "projects", put: p });
        currentProject = p.id; name.value = ""; await paintResearch();
      }, "mini")),
      row(
        btn("Add this page", "Keep a reading copy of this page in the project", async () => {
          const m = await C.page("meta");
          let got = null;
          try { got = await C.page("article", "article"); } catch (e) { C.status(e.message); }
          await addToProject([{ type: "page", title: m.title, url: m.pageUrl, meta: got ? { ...got.meta, authors: undefined, saved: new Date().toISOString() } : null, tree: got ? got.tree : null }]);
        }, "x-btn x-add-page"),
        btn("Add selection", "Keep the selected text in the project", async () => {
          const s = await C.page("selection");
          if (!s.text) throw new Error("Select some text on the page first.");
          await addToProject([{ type: "note", title: s.meta.title, text: s.text, url: F.textFragment(s.meta.pageUrl, s.text), pageUrl: s.meta.pageUrl }]);
        }, "mini"),
        btn("Add videos", "List this page's videos in the project (they are not downloaded)", async () => {
          const items = P().videos.map((v) => ({ type: "video", title: v.title || P().page.title || U.nameFromUrl(v.url), url: v.url, pageUrl: v.pageUrl || pageUrl() }));
          if (!items.length) throw new Error("No videos are listed on this page.");
          await addToProject(items);
        }, "mini"),
        btn("Export ZIP", "Save the project with an index page", async () => { const p = (await projects()).find((x) => x.id === currentProject); if (!p || !p.items.length) throw new Error("The project is empty."); await exportProject(p); }, "x-btn x-export"),
        btn("Delete project", "Delete this project", async () => {
          if (!currentProject || !(await C.confirmBar(projectBox.parentElement, "Delete this project and its saved text?", "Delete"))) return;
          await store({ list: "projects", remove: currentProject }); currentProject = ""; await paintResearch();
        }, "mini")
      ),
      projectBox,
      el("b", { text: "Source log" }),
      logBox
    ];
  }

  // ---------- check files ----------
  const readFile = (input, max) => { const f = input.files[0]; if (!f) throw new Error("Choose a file first."); if (max && f.size > max) throw new Error(`That file is too large to compare (${U.fmtSize(f.size)}; the limit is ${U.fmtSize(max)}).`); return f; };
  function checkSection() {
    const file = el("input", { type: "file", "aria-label": "File to hash" }), expect = el("input", { type: "text", placeholder: "Paste the expected SHA-256 (optional)", "aria-label": "Expected SHA-256" });
    const out = el("div", { class: "x-out" });
    const a = el("input", { type: "file", "aria-label": "Older save", accept: ".html,.htm,.md,.txt" }), b = el("input", { type: "file", "aria-label": "Newer save", accept: ".html,.htm,.md,.txt" });
    const diff = el("pre", { class: "x-diff", hidden: true });
    return [
      el("b", { text: "SHA-256 of a file" }),
      file, expect,
      row(btn("Calculate", "Calculate the SHA-256", async () => {
        const f = readFile(file);
        const sha = await F.sha256Blob(f, (pct) => C.status(`Reading ${pct}%…`));
        const data = new Uint8Array(await f.slice(0, 1024).arrayBuffer());
        C.status("");
        const want = (expect.value.match(/[0-9a-f]{64}/i) || [""])[0].toLowerCase();
        const warn = F.mismatch(f.name, data.subarray(0, 1024));
        out.textContent = sha + (want ? (want === sha ? "  - matches" : "  - DOES NOT MATCH") : expect.value.trim() ? "  - the pasted text holds no SHA-256" : "") + (warn ? `. Note: this file ${warn}.` : "") + (F.isRisky(f.name) ? " It is a program or script." : "");
      }, "x-btn x-hash")),
      out,
      el("b", { text: "Compare two saves" }),
      hint("Older, then newer (HTML, Markdown or text)."),
      a, b,
      row(btn("Compare", "Show what changed", async () => {
        const sides = [F.saveLines(await readFile(a, 20_000_000).text()), F.saveLines(await readFile(b, 20_000_000).text())];
        const cut = sides.some((s) => s.length > F.SAVE_LINES);
        const lines = F.diffLines(...sides.map((s) => s.slice(0, F.SAVE_LINES)));
        const changed = lines.filter((l) => l[0] !== " ");
        const only = cut ? ` Only the first ${F.SAVE_LINES} lines were compared.` : "";
        diff.hidden = false;
        diff.replaceChildren(...(changed.length ? changed.slice(0, 800).map(([m, t]) => el("div", { class: m === "+" ? "x-add" : "x-del", text: m + " " + t })) : [el("div", { text: cut ? "No difference in the part compared." + only : "No difference in the text." })]));
        C.status(`${changed.filter((l) => l[0] === "+").length} line(s) added, ${changed.filter((l) => l[0] === "-").length} removed.${changed.length > 800 ? " The first 800 changes are shown." : ""}${only}`);
      }, "x-btn x-compare")),
      diff
    ];
  }

  // ---------- about, privacy, settings file ----------
  function aboutSection() {
    const report = el("textarea", { rows: "4", "aria-label": "Report text", placeholder: "What went wrong, and on which kind of page? Nothing is sent: you copy the text." });
    const erase = el("div", {});
    const updateOut = el("div", { class: "x-out" });
    // pieces kept so that an interrupted download can continue
    const partsBox = el("div", { class: "x-out x-parts" });
    const paintParts = async () => {
      const bytes = await FA.store.used();
      if (!bytes) return partsBox.replaceChildren();
      partsBox.replaceChildren(el("span", { text: `Unfinished downloads hold ${U.fmtSize(bytes)}. They continue where they stopped, and are dropped after three days. ` }), btn("Remove them", "Delete the pieces of unfinished downloads", async () => {
        const busy = await FA.store.wipe();
        await paintParts();
        C.status(busy ? `Removed, except ${busy} still being downloaded.` : "Removed.");
      }, "mini"));
    };
    paintParts();
    const m = chrome.runtime.getManifest();
    return [
      el("b", { text: "What FetchAll will not do" }),
      el("ul", {}, ["No DRM or encrypted streams.", "No way around paywalls, sign-ins, bot checks or rate limits.", "No site-specific unlocking.", "No telemetry, accounts, ads or remote code.", "Nothing is sent anywhere except the requests needed for what you asked for."].map((t) => el("li", { text: t }))),
      el("b", { text: "Permissions, in plain words" }),
      el("ul", {}, [["webRequest, webNavigation", "notice media as the page loads it"], ["declarativeNetRequestWithHostAccess", "send the page address with the downloads you start"], ["downloads", "save files"], ["storage", "keep your settings, queue, history and notes on this computer"], ["scripting, access to sites", "read the page when you use a tool"], ["clipboardWrite", "the Copy buttons"], ["notifications, contextMenus", "right-click entries and their messages"], ["pageCapture", "Save as MHTML"], ["alarms", "check followed podcast feeds, and for new versions if you switched that on"], ["downloads.open", "open a file from History"]].map(([p, why]) => el("li", { text: `${p}: ${why}` }))),
      el("b", { text: "New versions" }),
      hint(`This is version ${m.version}. The check asks github.com and nothing else; nothing is installed by itself.`),
      row(btn("Check for a new version", "Ask github.com which version is the latest", async () => {
        updateOut.replaceChildren(el("span", { text: "Asking github.com…" }));
        const u = await P().bg({ kind: "update-check" });
        if (!u.ok) return updateOut.replaceChildren(el("span", { text: "Could not check: " + u.error }));
        updateOut.replaceChildren(el("span", { text: u.newer ? `Version ${u.latest} is out.` : u.latest ? "You have the latest version." : "No release has been published yet." }));
        if (u.newer) updateOut.append(btn("Open the download page", "Open the releases page on github.com", () => chrome.tabs.create({ url: "https://github.com/5arpy/FetchAll/releases/latest" }), "mini"));
      }, "mini")),
      updateOut,
      el("b", { text: "Report a broken page" }),
      report,
      row(copyBtn("Copy report", () => `FetchAll ${m.version}\nBrowser: ${navigator.userAgent}\nPage (edit before sharing): ${F.stripTracking(pageUrl()).split("?")[0]}\n\n${report.value}`)),
      el("b", { text: "Your data" }),
      partsBox,
      row(
        btn("Export settings", "Save the settings as a file", async () => saveNote(await C.save("fetchall-settings", "json", JSON.stringify({ app: "FetchAll", settings: P().settings }, null, 2), "application/json", { kind: "settings" })), "mini"),
        btn("Import settings", "Load settings from a file", () => {
          const f = el("input", { type: "file", accept: ".json,application/json" });
          f.onchange = async () => {
            try {
              const data = JSON.parse(await f.files[0].text());
              if (data.app !== "FetchAll" || !data.settings) throw new Error();
              const now = P().settings, next = U.sanitizeSettings(data.settings);
              const differs = Object.keys(next).filter((k) => String(next[k]) !== String(now[k]));
              if (!differs.length) return C.status("These settings are the same as yours.");
              if (!(await C.confirmBar(erase, `Importing changes ${differs.length} setting(s): ${differs.join(", ")}.`, "Import"))) return;
              const r = await P().bg({ kind: "settings-set", settings: data.settings });
              C.status(r.ok ? "Settings imported." : r.error);
            } catch { C.status("Not a FetchAll settings file."); }
          };
          f.click();
        }, "mini"),
        btn("Erase everything", "Delete settings, queue, history, notes, projects and the log", async () => {
          if (!(await C.confirmBar(erase, "Erase settings, queue, history, notes, projects and the source log? Downloaded files stay.", "Erase"))) return;
          await P().bg({ kind: "queue-clear", which: "all" });
          await P().bg({ kind: "history-clear" });
          for (const list of ["notes", "projects", "log"]) await store({ list, clear: true });
          await chrome.storage.local.remove(["settings", "fetchall_geom", "fetchall_sitequality", "fetchall_feeds"]);
          try { await chrome.storage.session.remove("fa_netlog"); } catch {}
          await FA.store.wipe(); // unfinished pieces on disk
          currentProject = ""; paintResearch();
          C.status("Erased.");
        }, "mini")
      ),
      erase,
      hint(`FetchAll ${m.version}. Bundled libraries and their licences are listed in vendor/THIRD-PARTY-NOTICES.txt.`)
    ];
  }

  // ---------- the view ----------
  const SECTIONS = [["save", "Save this page", saveSection], ["data", "Text, tables and data", dataSection], ["research", "Research: cite, notes, projects", researchSection], ["check", "Check and compare files", checkSection], ["podcasts", "Podcasts and feeds", () => FA.media.podcastSection()], ["about", "About and privacy", () => aboutSection().concat(FA.about.aboutExtras())]];
  let root = null;
  function build() {
    root = el("div", { class: "x-more" }, SECTIONS.map(([key, title, fill], i) => {
      const d = el("details", { class: "x-box", "data-sec": key }, [el("summary", { text: title }), ...fill()]);
      if (!i) d.open = true;
      return d;
    }));
  }
  function render() {
    C.status("Tools for the page itself. Videos and audio are saved from the Videos tab.");
    if (!root) build();
    if (root.parentNode !== P().listEl) P().listEl.replaceChildren(root);
  }
  const open = (key) => { if (!root) build(); for (const d of root.querySelectorAll("details")) if (d.dataset.sec === key) d.open = true; };

  // right-click entries arrive here once the panel is up
  async function runIntent() {
    const o = await chrome.storage.session.get("fa_intent");
    const it = o.fa_intent;
    if (!it || it.tabId !== P().tabId || Date.now() - it.ts > 30000) return;
    await chrome.storage.session.remove("fa_intent");
    P().setView("more");
    try {
      if (it.action === "save-selection") await savePageAs("selection", "md");
      else if (it.action === "save-html") await savePageAs("page", "single");
      else if (it.action === "selection-links") {
        FA.filesView.setMode("links");
        P().setView("files");
        await FA.filesView.scan();
        const links = FA.filesView.items.filter((f) => f.selected && /^https?:/i.test(f.url));
        if (!links.length) return C.status("No links in the selection.");
        FA.filesView.select(links.map((f) => f.url));
        C.status(`${links.length} link(s) from your selection are selected. Press Copy links.`);
      }
    } catch (e) { C.status(String(e.message || e)); }
  }
  function init() {
    chrome.storage.onChanged.addListener((chg, area) => {
      if (area === "session" && chg.fa_intent && chg.fa_intent.newValue) runIntent();
      if (area === "local" && (chg.fetchall_notes || chg.fetchall_projects || chg.fetchall_log) && root) paintResearch();
    });
    runIntent();
  }

  FA.moreView = { render, init, open, addToProject };
})();
