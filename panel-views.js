// Queue and History views.
(function () {
  const FA = window.FA, U = FA.util, W = FA.words, F = FA.formats;
  const P = () => FA.panel;
  const el = (...a) => P().el(...a);
  const btn = (...a) => P().btn(...a);
  const act = (...a) => P().act(...a);
  const bg = (m) => P().bg(m);
  const say = (...a) => P().say(...a);
  const engine = () => P().engine;
  const fileName = (s) => String(s || "").split(/[\\/]/).pop();

  // ---------- queue ----------
  let later = null; // {at, timer}
  function startAll() {
    const ids = P().queue.filter((i) => (i.status === "queued" || i.status === "error") && !i.hold).map((i) => i.id);
    if (!ids.length) return say("Nothing is waiting.", "warn");
    P().runBatch({ ids });
  }
  function startLater(value) {
    if (later) clearTimeout(later.timer);
    later = null;
    const m = /^(\d{1,2}):(\d{2})$/.exec(value || "");
    if (m) {
      const at = new Date();
      at.setHours(+m[1], +m[2], 0, 0);
      if (at <= new Date()) at.setDate(at.getDate() + 1);
      later = { at, timer: setTimeout(() => { later = null; startAll(); P().render(); }, at - Date.now()) };
    }
    P().render();
  }
  // "3 of 10 done · 2.1 MB/s · about 6 min left"
  function batchLine() {
    const b = engine().batch;
    const finished = b.done + b.failed;
    const part = [...b.now.values()].reduce((n, x) => n + x / 100, 0);
    const frac = b.total ? Math.min(1, (finished + part) / b.total) : 0;
    const secs = (Date.now() - b.started) / 1000;
    const speed = secs > 2 && b.bytes ? b.bytes / secs : 0;
    const left = frac > 0.03 && secs > 4 ? (secs / frac) * (1 - frac) : 0;
    const eta = left ? (left > 90 ? `about ${Math.round(left / 60)} min left` : `about ${Math.max(5, Math.round(left / 5) * 5)} s left`) : "";
    return { pct: Math.round(frac * 100), text: [`${b.paused ? "Pausing after the current file" : "Running"}: ${finished} of ${b.total} done`, b.failed ? `${b.failed} failed` : "", speed ? U.fmtSize(speed) + "/s" : "", eta].filter(Boolean).join(" · ") };
  }
  function paintBatch() {
    const box = document.getElementById("batchBox");
    if (!box || !engine().batch.running) return;
    const { pct, text } = batchLine();
    box.querySelector("span").textContent = text;
    box.querySelector(".prog").setAttribute("aria-valuenow", String(pct));
    box.querySelector(".prog i").style.width = pct + "%";
  }
  function renderQueue() {
    const { barEl, listEl, queue } = P();
    const b = engine().batch;
    const waiting = queue.filter((i) => i.status === "queued" && !i.hold).length;
    const failed = queue.filter((i) => i.status === "error").length;
    const held = queue.filter((i) => i.hold && i.status !== "done").length;
    if (!b.running) {
      const start = btn(`Download all (${waiting + failed})`, "Download everything waiting or failed", startAll, "dl");
      start.disabled = !(waiting + failed);
      start.hidden = !(waiting + failed);
      barEl.append(start);
    } else {
      barEl.append(
        btn(b.paused ? "Resume" : "Pause", "Pauses after the current file", () => { engine().pauseQueue(); P().render(); }),
        btn("Stop all", "Stop the running and remaining files", async () => { if (await P().ask("Stop all remaining downloads? Finished files are kept.", [["Stop all", true]])) { engine().cancelQueue(); P().render(); } })
      );
    }
    const toName = queue.filter(renamable);
    if (toName.length > 1) barEl.append(btn("Name them together", "One name for all waiting items, numbered", () => { naming = naming ? null : {}; P().render(); }));
    if (naming && toName.length > 1) barEl.append(nameTogether(toName));
    const mode = el("select", { "aria-label": "Queue order", title: "Queue order" }, [el("option", { value: "seq", text: "One at a time" }), el("option", { value: "par", text: "Several at once" })]);
    mode.value = P().settings.batchMode;
    mode.onchange = () => P().saveSettings({ ...P().settings, batchMode: mode.value });
    barEl.append(mode);
    if (queue.some((i) => i.status === "done")) barEl.append(btn("Clear finished", "Remove finished items", () => removeItems(queue.filter((i) => i.status === "done"))));

    const when = el("input", { type: "time", "aria-label": "Start at this time", value: later ? later.at.toTimeString().slice(0, 5) : "" });
    when.onchange = () => startLater(when.value);
    const options = el("details", { class: "x-actions" }, [el("summary", { text: "More queue options" }),
      el("label", { class: "picklabel" }, [el("span", { text: "Start at" }), when]),
      !P().standalone && !b.running && waiting + failed ? btn("Run in its own tab", "Keeps downloading after you leave this page", async () => {
        await chrome.storage.session.set({ fa_run: queue.filter((i) => (i.status === "queued" || i.status === "error") && !i.hold).map((i) => i.id) });
        await bg({ kind: "open-tab", mode: "run" });
        say("Downloading in its own tab.", "good");
      }) : null,
      btn("Export", "Save queue and history as a file", exportLib), btn("Import", "Load a FetchAll library file", importLib)
    ]);
    options.open = optionsOpen;
    options.ontoggle = () => { optionsOpen = options.open; };
    barEl.append(options);

    if (b.running) {
      const { pct, text } = batchLine();
      barEl.append(el("div", { id: "batchBox", class: "batch" }, [el("span", { text }), el("div", { class: "prog on", role: "progressbar", "aria-label": "All downloads", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(pct) }, [el("i", { style: `width:${pct}%` })])]));
    }
    if (later) barEl.append(el("span", { class: "qnote-inline", text: `Starts at ${later.at.toTimeString().slice(0, 5)} while this FetchAll panel exists: hiding it is fine, closing its tab or leaving the page cancels it.` }));
    if (queue.some((i) => i.interrupted && i.status === "queued") && !b.running) barEl.append(el("span", { class: "qnote-inline", text: "Some downloads were stopped when the page or browser closed. Download all continues them." }));
    barEl.append(el("span", { class: "qnote-inline", text: P().folder ? `Saves into the folder "${P().folder}"` : "Saves to Downloads/" + (P().settings.saveFolder ? P().settings.saveFolder + "/" : "") }));
    say(queue.length ? [`${waiting} waiting`, failed ? `${failed} failed` : "", held ? `${held} paused` : "", `${queue.length} in the list`].filter(Boolean).join(" · ") : "", "", true);
    if (!queue.length) return listEl.replaceChildren(el("div", { class: "empty", text: "The queue is empty. Use + Queue on any video, or Paste a link on the Videos tab." }));
    listEl.replaceChildren(...queue.map(queueCard));
  }
  let optionsOpen = false;
  async function removeItems(items) {
    const kept = items.map((i) => ({ ...i, at: P().queue.indexOf(i) }));
    if (!kept.length) return;
    await bg({ kind: "queue-remove", ids: kept.map((i) => i.id) });
    P().undoBar(`Removed ${kept.length} item${kept.length > 1 ? "s" : ""} from the queue.`, () => bg({ kind: "queue-restore", items: kept }));
  }
  const statusText = (it) => {
    if (it.status === "downloading") return it.owner && it.owner.panelId === P().panelId ? "Downloading" : "Running in another window";
    if (it.status === "done") return it.result && it.result.partial ? "◐ Saved, partial" : it.result && it.result.via === "skipped" ? "Skipped: already downloaded" : "✓ Saved";
    if (it.status === "error") return "✗ " + W.explain("", it.error).title;
    if (it.hold) return "Paused";
    return it.interrupted ? "Waiting (was stopped)" : "Waiting";
  };
  const percent = (it, pr) => (pr && pr.total ? Math.round((pr.done / pr.total) * 100) : it.status === "done" ? 100 : 0);
  const openQueue = new Set();
  function queueCard(it, index) {
    const pr = P().progress[it.id];
    const mine = it.owner && it.owner.panelId === P().panelId;
    const running = engine().batch.running;
    const name = it.filename;
    const main = el("div", { class: "card-main" }, [
      el("div", { class: "card-title" + (renamable(it) ? " renamable" : ""), text: name, title: renamable(it) ? name + " (click to rename)" : name }),
      el("div", { class: "meta", text: [it.host, it.qualityLabel, it.to || it.from ? `part ${W.shortTime(it.from)}-${it.to ? W.shortTime(it.to) : "end"}` : "", it.result && it.result.size ? U.fmtSize(it.result.size) : ""].filter(Boolean).join(" · ") })
    ]);
    const row = el("div", { class: "row" });
    const idle = it.status === "queued" || it.status === "error";
    // protected video never works on a second try: offer only Remove
    const never = it.status === "error" && /DRM|encrypted/i.test(it.error);
    if (idle && !running && !never) row.append(act(it.status === "error" ? "Retry" : "Download", "Download this item now", name, async () => { if (it.hold) await bg({ kind: "queue-update", id: it.id, patch: { hold: false } }); P().runBatch({ ids: [it.id] }); }, "dl mini"));
    if (idle && !never) row.append(act(it.hold ? "Unpause" : "Pause", it.hold ? "Put back in line" : "Skip this one until you unpause it", name, async () => {
      await bg({ kind: "queue-update", id: it.id, patch: { hold: !it.hold } });
    }, "mini"));
    // order and name fold away: a waiting item shows three buttons, not seven
    const rest = el("div", { class: "row" });
    if (idle && index > 0) {
      rest.append(act("Do next", "Move to the front of the queue", name, () => bg({ kind: "queue-move", id: it.id, to: "top" }), "mini"));
      rest.append(act("↑", "Move up", name, () => bg({ kind: "queue-move", id: it.id, to: "up" }), "mini"));
    }
    if (idle && index < P().queue.length - 1) rest.append(act("↓", "Move down", name, () => bg({ kind: "queue-move", id: it.id, to: "down" }), "mini"));
    if (it.status === "downloading" && mine) row.append(act("Cancel", "Cancel this download", name, () => engine().cancel("q:" + it.id), "mini"));
    if (it.status === "done" && Number.isInteger(it.downloadId)) row.append(act("Show in folder", "Show in folder", name, () => chrome.downloads.show(it.downloadId), "mini"));
    if (it.status === "done") row.append(act("Download again", "Download again", name, () => bg({ kind: "queue-retry", ids: [it.id] }), "mini"));
    if (idle) {
      row.append(act("Rename", "Rename before downloading", name, () => renameQueued(it), "mini"));
      main.querySelector(".card-title").onclick = () => renameQueued(it);
    }
    if (it.status !== "downloading") row.append(act("Remove", "Remove from queue", name, () => removeItems([it]), "mini"));
    const pct = percent(it, pr);
    const prog = el("div", { class: "prog" + (it.status === "downloading" ? " on" : ""), role: "progressbar", "aria-label": "Progress of " + name, "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(pct) }, [el("i", { style: `width:${pct}%` })]);
    const line = el("div", { class: "pct on" + (it.status === "error" ? " bad" : ""), text: statusText(it) + (pr && it.status === "downloading" ? " · " + pr.note : "") });
    main.append(row, prog, line);
    if (rest.childElementCount) {
      const more = el("details", { class: "extra" }, [el("summary", { text: "Order and name", "aria-label": "Order and name of " + name }), rest]);
      more.open = openQueue.has(it.id);
      more.ontoggle = () => { more.open ? openQueue.add(it.id) : openQueue.delete(it.id); };
      main.append(more);
    }
    if (it.status === "error") {
      const plain = W.explain("", it.error);
      main.append(el("div", { class: "qnote", text: plain.tryThis }), el("details", { class: "qnote" }, [el("summary", { text: "Details" }), el("span", { text: it.error })]));
    }
    if (idle && P().queue.some((o) => o.id !== it.id && o.status !== "done" && o.filename.toLowerCase() === it.filename.toLowerCase())) {
      main.append(el("div", { class: "qnote", text: "Another item in the queue has this name. Rename one, or use \"Name them together\"." }));
    }
    const notes = it.result ? [it.result.checked, ...(it.result.notes || [])].filter(Boolean) : [];
    if (notes.length) main.append(el("div", { class: "qnote", text: notes.join(" ") }));
    return el("article", { class: "card", "data-id": it.id, "data-key": it.id, "aria-label": name }, [P().thumb(it.poster, it.type, it.duration), main]);
  }
  const renamable = (it) => it.status === "queued" || it.status === "error";

  // one name for all waiting items, numbered: the batch of episodes case
  let naming = null; // what has been typed, kept while the list redraws
  function nameTogether(items) {
    const guess = { ...U.seriesGuess(items.map((i) => i.filename)), ...naming };
    const base = el("input", { type: "text", class: "rename-input", value: guess.base, "aria-label": "Name for all of them" });
    const start = el("input", { type: "number", min: "0", value: String(guess.start), "aria-label": "First number" });
    const keep = el("input", { type: "checkbox" });
    keep.checked = guess.keep;
    const preview = el("div", { class: "hint", "aria-live": "polite" });
    const make = () => U.seriesNames(items.map((i) => i.filename), { base: base.value, start: Math.max(0, parseInt(start.value, 10) || 0), keep: keep.checked }).map((n) => U.safeName(n));
    const show = () => {
      const all = make();
      start.disabled = keep.checked;
      preview.textContent = all.slice(0, 3).join(", ") + (all.length > 3 ? ` … ${all[all.length - 1]}` : "");
    };
    base.oninput = start.oninput = keep.onchange = () => { naming = { base: base.value, start: start.value, keep: keep.checked }; show(); };
    const apply = btn("Rename " + items.length, "Give these names", async () => {
      const all = make();
      naming = null;
      for (const [i, it] of items.entries()) await bg({ kind: "queue-update", id: it.id, patch: { filename: all[i] } });
      say(`Renamed ${items.length} items.`, "good");
      P().render();
    }, "dl");
    const box = el("div", { class: "nameall" }, [
      el("label", { class: "field" }, [el("span", { text: "Name (put {n} where the number goes, if not at the end)" }), base]),
      el("label", { class: "field" }, [el("span", { text: "First number" }), start]),
      el("label", { class: "picklabel" }, [keep, el("span", { text: "Keep the numbers already in the names" })]),
      preview,
      el("div", { class: "row" }, [apply, btn("Cancel", "Leave the names", () => { naming = null; P().render(); })])
    ]);
    show();
    return box;
  }

  function renameQueued(it) {
    const titleEl = P().listEl.querySelector(`[data-id="${it.id}"] .card-title`);
    if (!titleEl) return;
    const input = el("input", { class: "rename-input", value: it.filename, "aria-label": "File name" });
    titleEl.replaceWith(input);
    input.focus(); input.select();
    let done = false;
    const commit = async (keep) => {
      if (done) return;
      done = true;
      input.blur();
      if (keep && input.value.trim()) await bg({ kind: "queue-update", id: it.id, patch: { filename: U.safeName(input.value.trim()) } });
      P().render();
    };
    input.onkeydown = (e) => { if (e.key === "Enter") commit(true); if (e.key === "Escape") { e.preventDefault(); commit(false); } };
    input.onblur = () => commit(true);
  }
  function paintQueue() {
    for (const it of P().queue) {
      const pr = P().progress[it.id];
      const n = P().listEl.querySelector(`[data-id="${it.id}"]`);
      if (!n || !pr || it.status !== "downloading") continue;
      n.querySelector(".prog i").style.width = percent(it, pr) + "%";
      n.querySelector(".prog").setAttribute("aria-valuenow", String(percent(it, pr)));
      n.querySelector(".pct").textContent = statusText(it) + " · " + pr.note;
    }
    paintBatch();
  }

  async function exportLib() {
    if (!(await P().ask("The file lists your queue and history with page and media addresses (access tokens are removed). Share it only with people you trust.", [["Export", true]]))) return;
    const r = await bg({ kind: "library-export" });
    if (!r.ok) return say("Export failed: " + r.error, "error");
    const file = new Blob([JSON.stringify(r.data, null, 2)], { type: "application/json" });
    const to = U.savePath(P().settings.saveFolder, "fetchall-library-" + new Date().toISOString().slice(0, 10), "json");
    if (await FA.folder.save(to, file)) return say("Saved into your folder.");
    const url = URL.createObjectURL(file);
    chrome.downloads.download({ url, filename: U.savePath(P().settings.saveFolder, "fetchall-library-" + new Date().toISOString().slice(0, 10), "json"), saveAs: false, conflictAction: "uniquify" }).catch((e) => say("The file was not saved: " + e.message, "error")).finally(() => setTimeout(() => URL.revokeObjectURL(url), 5000));
  }
  function importLib() {
    const f = el("input", { type: "file", accept: "application/json,.json" });
    f.onchange = async () => {
      try {
        if (f.files[0].size > 20_000_000) return say("Import failed: the file is larger than 20 MB.", "error");
        const data = JSON.parse(await f.files[0].text());
        if (!data || data.app !== "FetchAll") return say("Import failed: not a FetchAll library file.", "error");
        // say what is in it before anything is added
        const q = Array.isArray(data.queue) ? data.queue : [], h = Array.isArray(data.history) ? data.history : [];
        const hosts = [...new Set(q.concat(h).map((x) => U.hostOf(x && (x.mediaUrl || x.url))).filter(Boolean))];
        const text = `Import ${q.length} queue item(s) and ${h.length} history entr${h.length === 1 ? "y" : "ies"}? Addresses are on: ${hosts.slice(0, 8).join(", ") || "nothing readable"}${hosts.length > 8 ? " and " + (hosts.length - 8) + " more" : ""}. Only import files you made yourself or trust.`;
        if (!(await FA.common.confirmBar(P().barEl, text, "Import"))) return;
        const r = await bg({ kind: "library-import", data });
        say(r.ok ? `Imported ${r.queue} queue item(s) and ${r.history} history entr${r.history === 1 ? "y" : "ies"}.` : "Import failed: " + r.error, r.ok ? "good" : "error");
      } catch (e) { say("Import failed: the file could not be read as a FetchAll library.", "error"); }
    };
    f.click();
  }

  // ---------- history ----------
  const hist = { text: "", kind: "", days: 0, count: 100 };
  let controls = null;
  const missing = new Map(); // downloadId -> true when the file is gone
  function matching() {
    const since = hist.days ? Date.now() - hist.days * 86400000 : 0;
    return P().history.filter((h) => {
      if (since && h.date < since) return false;
      if (hist.kind && (hist.kind === "failed" ? h.status === "done" : (W.kindOfExt((h.filename.match(/\.([a-z0-9]+)$/i) || [])[1]) || "video") !== hist.kind)) return false;
      return !hist.text || (h.filename + " " + h.host + " " + h.url + " " + (h.labels || []).join(" ")).toLowerCase().includes(hist.text);
    });
  }
  let histActions = false;
  function renderHistory() {
    const { barEl, history } = P();
    if (!controls) {
      const q = el("input", { type: "search", placeholder: "Search history", title: "Search titles, sites and tags", "aria-label": "Search history" });
      q.oninput = () => { hist.text = q.value.trim().toLowerCase(); list(); };
      const kind = el("select", { "aria-label": "Type" }, [["", "All types"], ["video", "Videos"], ["audio", "Audio"], ["image", "Images"], ["document", "Documents"], ["archive", "Archives"], ["subtitle", "Subtitles"], ["failed", "Failed"]].map(([value, text]) => el("option", { value, text })));
      kind.onchange = () => { hist.kind = kind.value; list(); };
      const days = el("select", { "aria-label": "Date" }, [["0", "Any time"], ["1", "Last day"], ["7", "Last week"], ["30", "Last month"]].map(([value, text]) => el("option", { value, text })));
      days.onchange = () => { hist.days = +days.value; list(); };
      controls = [q, kind, days];
    }
    barEl.append(...controls);
    const extra = el("details", { class: "x-actions" }, [el("summary", { text: "Export and clear" })]);
    extra.open = histActions;
    extra.ontoggle = () => { histActions = extra.open; };
    if (history.length) barEl.append(extra);
    if (history.length) extra.append(
      P().standalone ? el("span") : btn("Open in a tab", "See history on a full page", () => bg({ kind: "open-tab", mode: "hist" })),
      btn("Export as a page", "Save every entry that matches the search and filters as an HTML list", exportHtml),
      btn("Clear history", "Delete all history entries", async () => {
        if (!(await P().ask(`Delete all ${history.length} history entries? Downloaded files stay.`, [["Delete", true]]))) return;
        await bg({ kind: "history-clear" });
      })
    );
    list();
    checkMissing();
  }
  // An extension cannot open what the browser downloaded: you pick the file.
  function hashFile(h) {
    const input = el("input", { type: "file" });
    input.onchange = async () => {
      const f = input.files[0];
      if (!f) return;
      try {
        const sha = await FA.formats.sha256Blob(f, (pct) => say(`Reading ${f.name}: ${pct}%…`, "", true));
        if (h.sha256) return say(h.sha256 === sha ? "Same file: the SHA-256 matches the one noted before." : "Different: this file does not match the SHA-256 noted before.", h.sha256 === sha ? "good" : "error", true);
        await bg({ kind: "history-hash", id: h.id, sha256: sha });
        const sized = h.size && f.size !== h.size ? ` Note: it is ${U.fmtSize(f.size)}, the download was ${U.fmtSize(h.size)}.` : "";
        say("SHA-256 noted: " + sha + "." + sized, sized ? "warn" : "good", true);
      } catch (e) { say("Could not read the file: " + e.message, "error"); }
    };
    input.click();
  }
  let checking = false;
  async function checkMissing() {
    if (checking) return;
    checking = true;
    let changed = false;
    try {
      const list = P().history.slice(0, 200).filter((h) => Number.isInteger(h.downloadId) && h.status === "done");
      await Promise.all(list.map(async (h) => {
        try {
          const [d] = await chrome.downloads.search({ id: h.downloadId });
          const gone = !!d && fileName(d.filename) === h.filename && d.exists === false;
          if (!!missing.get(h.id) !== gone) { missing.set(h.id, gone); changed = true; }
        } catch {}
      }));
    } finally { checking = false; }
    if (changed && P().view === "hist") P().render();
  }
  function list() {
    const { listEl, history } = P();
    const found = matching();
    const items = found.slice(0, hist.count);
    say(!history.length ? "" : `${found.length === history.length ? history.length + " entries" : found.length + " of " + history.length + " entries"} (the newest 500 are kept)`, "", true);
    if (!items.length) return listEl.replaceChildren(el("div", { class: "empty", text: history.length ? "No matches." : "Finished downloads appear here." }));
    listEl.replaceChildren(...items.map(historyCard), found.length > items.length ? btn(`Load older (${found.length - items.length} more)`, "Load older entries", () => { hist.count += 100; list(); }, "wide") : el("span"));
  }
  const openHistory = new Set(); // the list is rebuilt often: keep what was unfolded
  function historyCard(h) {
    const name = fileName(h.filename);
    const row = el("div", { class: "row" });
    const gone = missing.get(h.id);
    if (Number.isInteger(h.downloadId) && h.status === "done" && !gone) {
      if (chrome.downloads.open) row.append(act("Open", "Open the file", name, async () => {
        try { await chrome.downloads.open(h.downloadId); }
        catch (e) { say("Could not open it: " + String(e.message || e).slice(0, 100) + " Use Show in folder.", "error"); }
      }, "mini"));
      row.append(act("Show in folder", "Show in folder", name, () => chrome.downloads.show(h.downloadId), "mini"));
    }
    // the everyday actions stay visible; the rest folds away
    const rest = el("div", { class: "row" });
    row.append(
      act("Download again", "Queue this again", name, async () => { const r = await bg({ kind: "history-requeue", id: h.id }); say(r.ok ? "Added to the queue." : "Already queued.", r.ok ? "good" : "warn"); }, "mini")
    );
    rest.append(
      act("Copy link", "Copy source link", name, (e) => P().copy(e.target, h.url), "mini"),
      act("Tags", "Add tags", name, () => editTags(h), "mini"),
      h.status === "done" ? act("Check the file…", "Choose the saved file: FetchAll works out its SHA-256 and compares it next time", name, () => hashFile(h), "mini") : null,
      act("Remove", "Remove entry", name, async () => {
        await bg({ kind: "history-remove", ids: [h.id] });
        P().undoBar("Removed from history.", () => bg({ kind: "history-restore", items: [h] }));
      }, "mini")
    );
    const more = el("details", { class: "extra" }, [el("summary", { text: "More options", "aria-label": "More options for " + name }), rest]);
    more.open = openHistory.has(h.id);
    more.ontoggle = () => { more.open ? openHistory.add(h.id) : openHistory.delete(h.id); };
    return el("article", { class: "card", "data-key": h.id, "aria-label": name }, [
      P().thumb("", h.type, 0),
      el("div", { class: "card-main" }, [
        el("div", { class: "card-title", text: (h.status === "done" ? (h.partial ? "◐ " : "✓ ") : "✗ ") + name, title: name }),
        el("div", { class: "meta", text: [h.host, new Date(h.date).toLocaleString(), h.size ? U.fmtSize(h.size) : "", h.partial ? "partial" : ""].filter(Boolean).join(" · ") }),
        h.status !== "done" ? el("div", { class: "qnote", text: W.explain("", h.error).title + " " + h.error }) : null,
        gone ? el("div", { class: "badges" }, [el("span", { class: "badge warn", text: "File was moved or deleted" })]) : null,
        h.labels && h.labels.length ? el("div", { class: "badges" }, h.labels.map((t) => el("span", { class: "badge", text: t }))) : null,
        h.notes && h.notes.length ? el("div", { class: "qnote", text: h.notes.join(" ") }) : null,
        row,
        more
      ])
    ]);
  }
  function editTags(h) {
    const node = [...P().listEl.querySelectorAll(".card")].find((n) => n.dataset.key === h.id);
    if (!node || node.querySelector(".rename-input")) return;
    const input = el("input", { class: "rename-input", value: (h.labels || []).join(", "), "aria-label": "Tags, separated by commas", placeholder: "tags, separated, by commas" });
    node.querySelector(".card-main").append(input);
    input.focus();
    let done = false;
    const commit = async (keep) => {
      if (done) return;
      done = true;
      input.blur();
      if (keep) await bg({ kind: "history-label", id: h.id, labels: input.value.split(",").map((t) => t.trim()).filter(Boolean) });
      P().render();
    };
    input.onkeydown = (e) => { if (e.key === "Enter") commit(true); if (e.key === "Escape") { e.preventDefault(); commit(false); } };
    input.onblur = () => commit(true);
  }
  async function exportHtml() {
    const rows = matching().map((h) => {
      const url = U.stripTokens(h.url);
      return `<li>${F.esc(new Date(h.date).toLocaleDateString())} — ${F.esc(fileName(h.filename))}${h.status === "done" ? "" : " (failed)"} — <a href="${F.esc(url)}" rel="noreferrer">${F.esc(h.host || url)}</a>${h.labels && h.labels.length ? " [" + F.esc(h.labels.join(", ")) + "]" : ""}</li>`;
    });
    const html = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'"><title>FetchAll history</title><h1>FetchAll history</h1><ul>\n${rows.join("\n")}\n</ul>\n`;
    const name = await FA.common.save("fetchall-history-" + new Date().toISOString().slice(0, 10), "html", html, "text/html;charset=utf-8", { kind: "history list" });
    say("Saved " + name, "good");
  }

  FA.views = { renderQueue, renderHistory, paintQueue, paintBatch };
})();
