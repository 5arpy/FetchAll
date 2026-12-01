// Per-video tools of the Videos view (preview, subtitles, part of a video,
// details), what the panel asks the page's players, and podcast feeds.
(function () {
  const FA = window.FA, U = FA.util, W = FA.words, H = FA.hls;
  const P = () => FA.panel;
  const C = () => FA.common;
  const el = (...a) => P().el(...a);
  const btn = (...a) => P().btn(...a);
  const say = (...a) => P().say(...a);
  const bg = (m) => P().bg(m);

  // ---------- the page's players ----------
  async function player(frameId, msg) {
    try { return (await chrome.tabs.sendMessage(P().tabId, { kind: "fa-player", ...msg }, { frameId: Number.isInteger(frameId) && frameId >= 0 ? frameId : 0 })) || { ok: false }; }
    catch { return { ok: false }; }
  }
  let outlined = null;
  function outline(v, off) {
    if (off ? outlined !== v.url : outlined === v.url) return;
    outlined = off ? null : v.url;
    player(v.frameId, { op: "outline", src: v.url, off });
  }

  // ---------- the open tool under a card ----------
  let open = null; // {url, kind, node, stop}
  function closeSlot() {
    if (!open) return false;
    const had = open;
    open = null;
    if (had.stop) had.stop();
    had.node.remove();
    return true;
  }
  const slot = (v) => (open && open.url === v.url ? open.node : null);
  function show(v, kind, title, fill) {
    const again = open && open.url === v.url && open.kind === kind;
    closeSlot();
    if (again) return;
    const node = el("section", { class: "slot", "aria-label": title }, [el("div", { class: "slot-head" }, [el("b", { text: title }), btn("Close", "Close " + title, () => { closeSlot(); P().render(); }, "mini")])]);
    open = { url: v.url, kind, node, stop: null };
    fill(node, open);
    P().render();
    node.scrollIntoView({ block: "nearest" });
    const first = node.querySelector("input,select,button,video,audio");
    if (first) first.focus({ preventScroll: true });
  }

  // ---------- preview ----------
  function preview(v) {
    show(v, "preview", "Preview", (node, me) => {
      const c = P().card(v.url);
      const media = el(v.type === "audio" ? "audio" : "video", { controls: true });
      const note = el("div", { class: "preview-note", hidden: true });
      let hls = null;
      const fail = (text) => {
        if (note.hidden === false) return;
        media.hidden = true;
        note.hidden = false;
        note.replaceChildren(el("span", { text }), btn("Download instead", "Download instead", () => P().startCard(v), "dl mini"));
      };
      media.onerror = () => fail("This file cannot be previewed here. It may still download and play fine.");
      node.append(media, note);
      const url = c.sel && /^https?:/.test(c.sel) ? c.sel : v.url;
      if (v.type === "hls" && window.Hls && window.Hls.isSupported()) {
        hls = new window.Hls({ maxBufferLength: 20 });
        hls.on(window.Hls.Events.ERROR, (e, d) => { if (d && d.fatal) fail("The site blocks preview here; Download may still work."); });
        hls.loadSource(url);
        hls.attachMedia(media);
      } else if (v.type === "dash") fail("This kind of stream has no preview.");
      else media.src = url;
      media.play().catch(() => {});
      me.stop = () => { if (hls) { try { hls.destroy(); } catch {} } try { media.pause(); } catch {} media.removeAttribute("src"); media.load(); };
    });
  }

  // ---------- subtitles and transcript ----------
  const tracks = new Map(); // frameId -> the page's own <track> list
  const probeOf = (v) => { const c = P().card(v.url); return c.probe && c.probe.ok ? c.probe : null; };
  function subSources(v) {
    const p = probeOf(v);
    const own = (p && p.subs) || [];
    const page = (tracks.get(v.frameId || 0) || []).filter((t) => t.kind !== "chapters" && t.kind !== "metadata");
    return own.map((s) => ({ url: s.url, label: s.name || s.lang || "Subtitles", lang: s.lang || s.name || "subs", from: "stream" })).concat(page.map((t) => ({ url: t.url, label: t.name, lang: t.lang, from: "page" })));
  }
  const hasSubs = (v) => subSources(v).length > 0;
  const chaptersOf = (v) => (tracks.get(v.frameId || 0) || []).filter((t) => t.kind === "chapters");
  const chapterUrl = (v) => ((chaptersOf(v)[0] || {}).url || "");
  async function readSubs(v, source) {
    const vtt = await P().engine.subsText(source.url, v.pageUrl || P().page.url || "");
    if (!vtt) throw new Error("this subtitle track could not be read");
    return vtt;
  }
  async function saveSubs(v, sources, format) {
    let n = 0;
    const used = new Set(), failed = [];
    for (const s of sources) {
      try {
        const out = W.convertSubs(await readSubs(v, s), format);
        let lang = U.safeName(s.lang || "subs", 20).replace(/\s+/g, "_");
        while (used.has(lang)) lang += "_";
        used.add(lang);
        await C().save(P().videoTitle(v) + "." + lang, out.ext, out.text, out.type, { kind: "subtitles" });
        n++;
      } catch { failed.push(s.label); }
    }
    say(n ? `Saved ${n} subtitle file(s).${failed.length ? " Not readable: " + failed.join(", ") : ""}` : "No subtitle track could be read.", failed.length || !n ? "warn" : "good");
  }
  function subtitles(v) {
    show(v, "subs", "Subtitles", (node) => {
      const sources = subSources(v);
      const boxes = sources.map((s, i) => { const b = el("input", { type: "checkbox" }); b.checked = i === 0; return [b, s]; });
      const format = el("select", { "aria-label": "Subtitle file format" }, [["vtt", "VTT"], ["srt", "SRT"], ["txt", "Plain text"], ["timed", "Text with times"]].map(([value, text]) => el("option", { value, text })));
      format.value = P().settings.subFormat;
      const chosen = () => boxes.filter(([b]) => b.checked).map(([, s]) => s);
      const out = el("div", { class: "transcript" });
      node.append(
        el("div", { class: "checks" }, boxes.map(([b, s]) => el("label", { class: "picklabel" }, [b, el("span", { text: s.label + (s.from === "page" ? " (from the page)" : "") })]))),
        el("div", { class: "row" }, [format,
          btn("Save selected", "Save the ticked subtitle tracks", () => (chosen().length ? saveSubs(v, chosen(), format.value) : say("Tick a language first.", "warn")), "dl"),
          btn("Read transcript", "Show the text and search it", () => (chosen().length ? transcript(v, chosen()[0], out) : say("Tick a language first.", "warn")))
        ]),
        out
      );
    });
  }
  async function transcript(v, source, out) {
    out.replaceChildren(el("div", { class: "hint", text: "Reading…" }));
    let cues = [];
    try { cues = W.parseCues(await readSubs(v, source)).slice(0, 4000); }
    catch (e) { return out.replaceChildren(el("div", { class: "hint", text: e.message })); }
    // rolling captions repeat the line before
    cues = cues.filter((c, i) => !i || c.text !== cues[i - 1].text);
    const search = el("input", { type: "search", placeholder: "Search the transcript", "aria-label": "Search the transcript" });
    const list = el("div", { class: "lines" });
    const paint = () => {
      const q = search.value.trim().toLowerCase();
      const found = cues.filter((c) => !q || c.text.toLowerCase().includes(q)).slice(0, 400);
      list.replaceChildren(...found.map((c) => el("div", { class: "line" }, [
        btn(W.shortTime(c.start), "Jump the player to " + W.shortTime(c.start), async () => { const r = await player(v.frameId, { op: "seek", src: v.url, time: c.start }); if (!r.ok) say("No player to jump on this page.", "warn"); }, "mini time"),
        el("span", { text: c.text }),
        btn("Quote", "Copy this line with its time and the page link", (e) => P().copy(e.target, `"${c.text.replace(/\s+/g, " ")}" (${P().videoTitle(v)}, at ${W.shortTime(c.start)}) ${U.stripTokens(v.pageUrl || P().page.mainUrl || "")}`), "mini")
      ])));
      if (!found.length) list.append(el("div", { class: "hint", text: "No match." }));
    };
    search.oninput = paint;
    out.replaceChildren(search, list);
    paint();
    search.focus();
  }

  // ---------- part of a stream ----------
  function part(v) {
    show(v, "part", "Save a part", (node) => {
      const c = P().card(v.url);
      const field = (label, value) => el("input", { type: "text", inputmode: "numeric", placeholder: "m:ss", "aria-label": label, value: value ? W.shortTime(value) : "", class: "timebox" });
      const from = field("Start time", c.range && c.range.from), to = field("End time", c.range && c.range.to);
      const mark = (input) => btn("Use player time", "Take the time the player is at", async () => {
        const r = await player(v.frameId, { op: "time", src: v.url });
        if (r.ok) input.value = W.shortTime(r.time); else say("No player found on this page.", "warn");
      }, "mini");
      node.append(
        el("div", { class: "row" }, [el("span", { text: "Start" }), from, mark(from)]),
        el("div", { class: "row" }, [el("span", { text: "End" }), to, mark(to)]),
        el("div", { class: "hint", text: "The stream is cut between its pieces, so the file may start or end a few seconds early or late. Leave End empty for the rest." }),
        el("div", { class: "row" }, [
          btn("Use this part", "Download buttons will save only this part", () => {
            const a = W.parseTime(from.value), b = W.parseTime(to.value);
            if (b && b <= a) return say("The end must be after the start.", "warn");
            c.range = a || b ? { from: a, to: b } : null;
            closeSlot();
            P().render();
            say(c.range ? "Press Download part." : "The whole video will be saved.", "good");
          }, "dl"),
          btn("Whole video", "Forget the part", () => { c.range = null; closeSlot(); P().render(); })
        ])
      );
    });
  }

  // ---------- about one item ----------
  const masked = (u) => String(u).replace(/\?[^\s"',]*/g, "?…");
  const LINE_NOTES = [
    [/^#EXT-X-STREAM-INF/, "one quality of the video; its address is on the next line"], [/^#EXT-X-MEDIA:/, "a separate sound or subtitle track"],
    [/^#EXTINF/, "length of the next piece"], [/^#EXT-X-TARGETDURATION/, "longest a piece may be"], [/^#EXT-X-KEY|^#EXT-X-SESSION-KEY/, "ENCRYPTION: FetchAll refuses this unless the method is NONE"],
    [/^#EXT-X-MAP/, "the header every piece needs"], [/^#EXT-X-ENDLIST/, "the list is complete (not live)"], [/^#EXT-X-DISCONTINUITY/, "a splice, often an advert"], [/^#EXT-X-BYTERANGE/, "the next piece is part of a larger file"],
    [/<ContentProtection/i, "PROTECTION: FetchAll refuses protected media"], [/<AdaptationSet/i, "one kind of track (picture, sound or text)"], [/<Representation/i, "one quality of that track"], [/<SegmentTemplate/i, "how piece addresses are built"], [/<Period/i, "a section of the programme"]
  ];
  function details(v) {
    show(v, "details", "About this item", (node) => {
      const p = probeOf(v);
      const rows = [
        ["Why listed", v.source === "page" ? "The page's own player or data names this file." : "The browser fetched it while the page loaded or played."],
        ["Kind", v.type === "hls" ? "HLS stream (a list of small pieces)" : v.type === "dash" ? "DASH stream (picture and sound in pieces)" : v.type === "audio" ? "Audio file" : "Video file"],
        ["Address", masked(v.url)],
        ["First seen", v.firstSeen ? new Date(v.firstSeen).toLocaleTimeString() : ""],
        ["Size", v.size ? U.fmtSize(v.size) : "known after download"]
      ];
      node.append(el("dl", { class: "facts" }, rows.filter((r) => r[1]).flatMap(([k, t]) => [el("dt", { text: k }), el("dd", { text: t })])));
      if (p && p.variants && p.variants.length > 1) {
        const cells = (tag, list) => el("tr", {}, list.map((t) => el(tag, { text: t })));
        node.append(el("table", {}, [cells("th", ["Quality", "Codec", "Bitrate", "Frames/s", "Size"])].concat(p.variants.map((q) => cells("td", [q.w && q.h ? q.w + "×" + q.h : q.label, q.codecs || "-", q.bw ? Math.round(q.bw / 1000) + " kbps" : "-", q.fps ? String(Math.round(q.fps * 100) / 100) : "-", q.bytes ? "~" + U.fmtSize(q.bytes) : (q.avg && W.sizeRange(U.estBytes(q.bw, p.duration), U.fmtSize)) || "-"])))));
      }
      if (p && p.audio && p.audio.length) node.append(el("div", { class: "hint", text: "Sound tracks: " + p.audio.map((a) => (a.name || a.lang || "sound") + (a.described ? " (audio description)" : "")).join(", ") }));
      const subs = subSources(v);
      if (subs.length) node.append(el("div", { class: "hint", text: "Subtitles: " + subs.map((s) => s.label).join(", ") }));
      const chapters = chaptersOf(v);
      if (chapters.length) node.append(btn("Save chapter list", "Save the page's chapter marks beside the video", () => saveSubs(v, [{ url: chapters[0].url, lang: "chapters", label: "Chapters" }], "vtt"), "mini"));
      if (v.type === "hls" || v.type === "dash") {
        const out = el("pre", { class: "manifest", hidden: true });
        node.append(btn("Show the playlist", "The stream's list, line by line, with explanations", async () => {
          out.hidden = false;
          out.textContent = "Reading…";
          const r = await bg({ kind: "fetch-text", url: v.url, pageUrl: v.pageUrl || P().page.url || "" });
          out.textContent = !r.ok || !r.text ? "Could not read it." : r.text.split("\n").slice(0, 300).map((line) => { const note = LINE_NOTES.find(([rx]) => rx.test(line.trim())); return masked(line.trimEnd()) + (note ? "      ← " + note[1] : ""); }).join("\n");
        }, "mini"), out);
      }
    });
  }

  // ---------- a still frame for items without a picture ----------
  const tried = new Set();
  async function stills(list, main) {
    for (const v of list.slice(0, 6)) {
      const c = P().card(v.url);
      if (v.poster || c.shot || v.type === "audio" || tried.has(v.url)) continue;
      tried.add(v.url);
      const r = await player(v.frameId, { op: "frame", src: v.url });
      if (r.ok && /^data:image\/jpeg;base64,/.test(r.data) && r.data.length < 200000 && (r.src === v.url || v === main)) { c.shot = r.data; if (P().view === "page") P().render(); }
    }
  }
  const asked = new Set();
  let feeds = [];
  async function afterRender(list, main) {
    let changed = false;
    if (list.length) { player(list[0].frameId, { op: "watch" }); stills(list, main); }
    for (const f of new Set(list.map((v) => v.frameId || 0))) {
      if (asked.has("t" + f)) continue;
      asked.add("t" + f);
      const r = await player(f, { op: "tracks" });
      if (r.ok && r.tracks.length) { tracks.set(f, r.tracks.filter((t) => U.isHttp(t.url))); changed = true; }
    }
    if (!asked.has("feeds")) {
      asked.add("feeds");
      const r = await player(0, { op: "feeds" });
      if (r.ok && r.feeds.length) { feeds = r.feeds.filter((f) => U.isHttp(f.url)); changed = true; }
    }
    if (changed && P().view === "page") P().render();
  }
  function pageChanged() { tried.clear(); asked.clear(); tracks.clear(); feeds = []; feedNode = null; closeSlot(); }

  // ---------- podcast feeds ----------
  let feedNode = null;
  // Most sites with a news feed are not podcasts: the banner is for pages that look like one.
  // Every feed on the page is also listed under More.
  const podcastLike = () => P().videos.some((v) => v.type === "audio") || /podcast|episode|audio|radio|\bcast\b/i.test(feeds.map((f) => f.title + " " + f.url).join(" ") + " " + (P().page.title || ""));
  function banner() {
    if (!feeds.length || !podcastLike()) { feedNode = null; return null; }
    if (feedNode) return feedNode;
    const out = el("div", { class: "feed-list" });
    return (feedNode = el("section", { class: "banner", "aria-label": "Podcast feed" }, [
      el("div", { class: "row" }, [el("span", { text: "This page has a feed (podcast)." }), ...feeds.slice(0, 3).map((f, i) => btn(feeds.length > 1 ? "List " + (f.title || "feed " + (i + 1)).slice(0, 30) : "List episodes", "Read the feed and list its episodes", () => listFeed(f.url, out)))]),
      out
    ]));
  }
  const FEEDS = "fetchall_feeds";
  async function followed() { return (await chrome.storage.local.get(FEEDS))[FEEDS] || []; }
  async function readFeed(url) {
    const r = await C().fetchBytes(url, 8_000_000);
    const doc = new DOMParser().parseFromString(new TextDecoder().decode(r.data), "text/xml");
    const first = (node, tag) => node.getElementsByTagName(tag)[0];
    const text = (node, tag) => ((first(node, tag) || {}).textContent || "").trim().slice(0, 300);
    const image = (node) => { const i = first(node, "itunes:image"); return i ? i.getAttribute("href") || "" : ""; };
    const channel = first(doc, "channel");
    if (!channel) throw new Error("this is not a podcast feed");
    const title = text(channel, "title"), author = text(channel, "itunes:author"), cover = image(channel);
    const items = [...doc.getElementsByTagName("item")].map((it) => {
      const enc = first(it, "enclosure");
      return enc && { url: enc.getAttribute("url") || "", title: text(it, "title"), number: text(it, "itunes:episode"), cover: image(it) || cover };
    }).filter((i) => i && U.isHttp(i.url) && !U.leaksInward(i.url, url)).slice(0, 300);
    return { url, title, author, items };
  }
  const extOf = (url) => U.extFor(url, "audio", "") || "mp3";
  const episodeJob = (feed, item, name) => ({ mediaUrl: item.url, url: item.url, type: "audio", pageUrl: feed.url, filename: name, host: U.hostOf(feed.url), tags: { title: item.title, artist: feed.author || feed.title, album: feed.title, track: item.number, cover: item.cover } });
  // an .m3u list using the names the files will get
  async function savePlaylist(jobs, title) {
    const s = P().settings;
    const lines = jobs.map((j) => {
      const ext = j.type === "hls" || j.type === "dash" ? "mp4" : j.type === "audio" ? extOf(j.mediaUrl) : U.extFor(j.mediaUrl, j.type, "") || "mp4";
      const stem = U.applyTemplate(s.template, { ...W.episodeOf(j.filename), title: U.stripMediaExt(j.filename), host: j.host || U.hostOf(j.pageUrl || j.mediaUrl), date: new Date().toISOString().slice(0, 10), time: "", quality: j.qualityLabel || "" });
      const folder = U.safeFolder(W.folderFor(s.folderRules, j.host, ext));
      return `#EXTINF:${Math.round(j.duration) || -1},${String(j.filename).replace(/[\r\n]+/g, " ")}\n${(folder ? folder + "/" : "") + U.safeName(stem)}.${ext}`;
    });
    try { await C().save((title || P().page.title || "playlist").slice(0, 80) + " playlist", "m3u8", "#EXTM3U\n" + lines.join("\n") + "\n", "audio/x-mpegurl", { kind: "playlist" }); }
    catch (e) { say("The playlist was not saved: " + e.message, "error"); }
  }
  async function listFeed(url, out) {
    out.replaceChildren(el("div", { class: "hint", text: "Reading the feed…" }));
    let feed;
    try { feed = await readFeed(url); } catch (e) { return out.replaceChildren(el("div", { class: "hint", text: "Could not read the feed: " + e.message })); }
    const boxes = feed.items.slice(0, 100).map((item) => [el("input", { type: "checkbox" }), item]);
    const number = el("input", { type: "checkbox" });
    const auto = el("input", { type: "checkbox" });
    const jobs = () => {
      const chosen = boxes.filter(([b]) => b.checked).map(([, i]) => i);
      // numbered oldest first, as the episodes came out
      if (number.checked) chosen.reverse();
      return chosen.map((item, n) => episodeJob(feed, item, (number.checked ? String(n + 1).padStart(2, "0") + " - " : "") + U.safeName(item.title || U.nameFromUrl(item.url))));
    };
    const need = (fn) => () => { const list = jobs(); if (!list.length) return say("Tick one or more episodes first.", "warn"); return fn(list); };
    const add = async (list, now) => {
      const r = await bg({ kind: "queue-add", items: list });
      say(`${r.added.length} episode(s) added to the queue.`, "good");
      if (now) { P().setView("queue"); P().runBatch({ ids: r.added.concat(r.dup || []) }); }
    };
    const known = (await followed()).find((f) => f.url === url);
    auto.checked = !!(known && known.queue);
    // for a followed feed the box takes effect at once
    auto.onchange = async () => {
      if (!known) return;
      await chrome.storage.local.set({ [FEEDS]: (await followed()).map((f) => (f.url === url ? { ...f, queue: auto.checked } : f)) });
      say("Saved.", "good");
    };
    const follow = btn(known ? "Stop following" : "Follow", "Check this feed every few hours while the browser is open", async () => {
      let list = (await followed()).filter((f) => f.url !== url);
      if (!known && list.length >= W.FEED_CAP) return say(`You already follow ${W.FEED_CAP} feeds. Unfollow one first.`, "warn");
      if (!known) list = list.concat({ url, title: feed.title || U.hostOf(url), queue: auto.checked, seen: feed.items.map((i) => U.stripTokens(i.url)).slice(0, 600) });
      await chrome.storage.local.set({ [FEEDS]: list });
      say(known ? "No longer followed." : "Followed. You get a message when new episodes appear.", "good");
      listFeed(url, out);
    }, "mini");
    out.replaceChildren(
      el("div", { class: "row" }, [el("b", { text: `${feed.title || "Feed"} — ${feed.items.length} episode(s)${feed.items.length > 100 ? ", newest 100 shown" : ""}` }), btn("Hide episodes", "Close this list", () => out.replaceChildren(), "mini")]),
      el("div", { class: "row" }, [btn("Tick all", "Tick all episodes", () => boxes.forEach(([b]) => (b.checked = true)), "mini"), el("label", { class: "picklabel" }, [number, el("span", { text: "Number the files" })])]),
      el("div", { class: "checks scroll" }, boxes.map(([b, i]) => el("label", { class: "picklabel" }, [b, el("span", { text: i.title || U.nameFromUrl(i.url) })]))),
      el("div", { class: "row" }, [btn("Download", "Download the ticked episodes", need((l) => add(l, true)), "dl"), btn("+ Queue", "Add the ticked episodes to the queue", need((l) => add(l, false))), btn("Save playlist", "Save a playlist file for the ticked episodes", need((l) => savePlaylist(l, feed.title)))]),
      el("div", { class: "row" }, [follow, el("label", { class: "picklabel" }, [auto, el("span", { text: "Add new episodes to the queue" })])]),
      el("div", { class: "hint", text: "Title, author and cover are written into MP3 files that have none." })
    );
  }
  // the More tab's section: followed feeds and a feed by address
  function podcastSection() {
    const list = el("div", { class: "x-list" }), out = el("div", { class: "feed-list" });
    const address = el("input", { type: "text", placeholder: "Feed address (https://…)", "aria-label": "Feed address" });
    const paint = async () => {
      const items = await followed();
      const state = (f) => (f.error ? " — last check failed: " + f.error : f.checked ? " — checked " + new Date(f.checked).toLocaleString([], { dateStyle: "short", timeStyle: "short" }) : "");
      list.replaceChildren(...items.map((f) => el("div", { class: "x-item x-line" }, [el("span", { text: f.title + (f.queue ? " (adds to queue)" : "") + state(f) }), btn("Episodes", "List episodes of " + f.title, () => listFeed(f.url, out), "mini"), btn("Unfollow", "Stop following " + f.title, async () => { await chrome.storage.local.set({ [FEEDS]: (await followed()).filter((x) => x.url !== f.url) }); }, "mini")])));
      if (!items.length) list.append(el("div", { class: "hint", text: "No feeds followed." }));
    };
    chrome.storage.onChanged.addListener((chg, area) => { if (area === "local" && chg[FEEDS]) paint(); });
    paint();
    const here = el("div", { class: "row" });
    player(0, { op: "feeds" }).then((r) => {
      if (r.ok) here.replaceChildren(...r.feeds.filter((f) => U.isHttp(f.url)).slice(0, 3).map((f) => btn("On this page: " + (f.title || "feed").slice(0, 40), "List the episodes of this feed", () => listFeed(f.url, out), "x-btn")));
    });
    return [list, here, el("div", { class: "row" }, [address, btn("List", "List the episodes of this feed", () => { if (U.isHttp(address.value.trim())) listFeed(address.value.trim(), out); else say("Paste a full feed address first.", "warn"); }, "x-btn"), btn("Check now", "Look for new episodes of followed feeds", async () => { say("Checking feeds…"); await bg({ kind: "feeds-check" }); say("Checked.", "good"); }, "x-btn")]), out];
  }

  // ---------- command box (Ctrl+K) ----------
  function commands() {
    const click = (id) => () => document.getElementById(id).click();
    const view = (v) => () => P().setView(v);
    const list = [
      ["Download all videos", () => { P().setView("page"); click("dlAllBtn")(); }], ["Rescan the page", () => { P().setView("page"); click("rescanBtn")(); }],
      ["Videos", view("page")], ["Images, files and links", view("files")], ["Queue", view("queue")], ["History", view("hist")], ["More tools", view("more")],
      ["Settings", click("settingsBtn")], ["Help", click("helpBtn")], ["Save this page", () => { P().setView("more"); FA.moreView.open("save"); }]
    ];
    const search = el("input", { type: "search", placeholder: "Type a command", "aria-label": "Command" });
    const out = el("div", { class: "checks scroll" });
    const box = el("div", { class: "ask", role: "dialog", "aria-label": "Commands" }, [search, out]);
    const run = (fn) => { box.remove(); fn(); };
    const found = () => list.filter(([t]) => t.toLowerCase().includes(search.value.trim().toLowerCase()));
    const paint = () => out.replaceChildren(...found().map(([t, fn]) => btn(t, t, () => run(fn), "wide")));
    search.oninput = paint;
    search.onkeydown = (e) => { if (e.key === "Enter" && found()[0]) run(found()[0][1]); };
    box.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); box.remove(); } });
    P().askEl.replaceChildren(box);
    paint();
    search.focus();
  }
  function init() {
    document.addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); commands(); } });
  }

  FA.media = { init, chapterUrl, preview, subtitles, part, details, hasSubs, slot, closeSlot, outline, afterRender, pageChanged, banner, savePlaylist, podcastSection, commands };
})();
