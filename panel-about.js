// More tab: what is new, checks of FetchAll itself, and details for developers.
(function () {
  const FA = window.FA, U = FA.util, W = FA.words, H = FA.hls;
  const P = () => FA.panel;
  const el = (...a) => P().el(...a);
  const btn = (text, title, fn, cls) => P().btn(text, title, async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    try { await fn(e, b); } catch (err) { P().say(String((err && err.message) || err), "error"); }
    b.disabled = false;
  }, cls || "x-btn");
  const hint = (text) => el("div", { class: "hint", text });
  const output = () => el("pre", { class: "manifest", hidden: true });
  const print = (out, text) => { out.hidden = false; out.textContent = text; };

  const CHANGES = [
    ["3.3.0", [
      "Large videos need far less memory.",
      "Chapter marks are written into merged MP4 files, and a whole page can be saved as a replayable WACZ archive.",
      "Images: find look-alike pictures. History: note or check a file's SHA-256.",
      "An optional check for new versions, off by default.",
      "Safer: private windows leave no history when a page is saved, exports carry no access tokens, and refused addresses offer no command.",
      "Leaving a page with downloads running asks first."
    ]],
    ["3.2.0", [
      "Clearer panel: one main button per video, one row of tabs, plain words for errors, light and high-contrast colours, larger text, keyboard focus kept.",
      "Queue: overall progress and time left, pause or reorder items, undo, retry after a lost connection, start later, run in its own tab.",
      "Video: save a time range, record a live stream, keep all sound tracks, choose a DASH sound language, check finished files.",
      "Subtitles: choose languages, VTT, SRT or text, searchable transcript that jumps the player.",
      "Podcast feeds, folder rules, history tags and export, per-site switch, click-to-scan, safe mode."
    ]],
    ["3.1", ["Long videos go to disk and resume. Plain DASH. Files and More tools. Cookies and sign-in headers are no longer copied."]]
  ];

  // ---------- self-test ----------
  const MASTER = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\nhigh.m3u8\n';
  const MPD = '<?xml version="1.0"?><MPD type="static" mediaPresentationDuration="PT8S"><Period><AdaptationSet mimeType="video/mp4"><Representation id="v" bandwidth="500000" width="640" height="360"><SegmentTemplate media="s-$Number$.m4s" initialization="init.mp4" duration="4" startNumber="1"/></Representation></AdaptationSet></Period></MPD>';
  const TESTS = [
    ["HLS playlists", () => { const p = H.parsePlaylist(MASTER, "https://example.invalid/m.m3u8"); return p.variants.length === 2 && p.variants[0].h === 720; }],
    ["DASH manifests", () => { const m = FA.dash.parseMpd(MPD, "https://example.invalid/a.mpd"); return m && m.video.length === 1 && m.video[0].segments.length === 2; }],
    ["Joining MP4 pieces", async () => {
      const data = new Uint8Array(await (await fetch(chrome.runtime.getURL("welcome/pieces.mp4"))).arrayBuffer());
      return FA.mp4.mergeFmp4([data]).length > 1000;
    }],
    ["Keeping pieces on disk", async () => {
      const disk = await FA.store.open("self-test-" + Date.now());
      const kept = await disk.put("t0", new Uint8Array([1, 2, 3]));
      const ok = disk.onDisk && kept.size === 3;
      await disk.remove();
      return ok;
    }],
    ["Subtitles", () => /00:00:01,000 -->/.test(W.convertSubs("WEBVTT\n\n00:01.000 --> 00:02.000\nhello\n", "srt").text)],
    ["Saving files", async () => {
      const id = await chrome.downloads.download({ url: chrome.runtime.getURL("welcome/test.mp4"), filename: "FetchAll/fetchall-self-test.mp4", saveAs: false, conflictAction: "uniquify" });
      const done = await P().engine.waitDownload(id);
      try { await chrome.downloads.removeFile(id); await chrome.downloads.erase({ id }); } catch {}
      return done.state === "complete";
    }],
    ["Background service", async () => (await P().bg({ kind: "get-videos" })).ok]
  ];
  async function selfTest(out) {
    const lines = [];
    for (const [name, run] of TESTS) {
      let result;
      try { result = (await run()) ? "ok" : "FAILED"; } catch (e) { result = "FAILED: " + String(e.message || e).slice(0, 100); }
      lines.push(name + ": " + result);
      print(out, lines.join("\n"));
    }
  }

  const requests = async () => (await FA.netlog.read()).slice(-120).reverse().map((r) => `${new Date(r.t).toLocaleTimeString()}  ${r.how}  ${r.a}`).join("\n") || "No requests yet.";

  // ---------- debug report: shown first, copied by you ----------
  async function report() {
    const s = { ...P().settings };
    for (const k of ["offSites", "onSites", "folderRules", "saveFolder", "template"]) if (s[k]) s[k] = "(set)";
    const failed = P().history.filter((h) => h.status !== "done").slice(0, 5).map((h) => `- ${h.type}: ${String(h.error).replace(/https?:\/\/\S+/g, "(address)")}`);
    return [
      "FetchAll " + chrome.runtime.getManifest().version,
      "Browser: " + navigator.userAgent,
      "Settings: " + JSON.stringify(s),
      "Videos listed: " + P().videos.map((v) => v.type).join(", "),
      "Queue: " + P().queue.length + ", history: " + P().history.length,
      "Recent failures:", ...(failed.length ? failed : ["- none"])
    ].join("\n");
  }

  function aboutExtras() {
    const out = output(), checks = output();
    return [
      el("b", { text: "What is new" }),
      ...CHANGES.map(([version, items]) => el("div", {}, [el("div", { class: "hint", text: version }), el("ul", {}, items.map((t) => el("li", { text: t })))])),
      el("b", { text: "Check FetchAll itself" }),
      el("div", { class: "row" }, [
        btn("Run self-test", "Try each part of the download engines on built-in samples", () => selfTest(checks)),
        btn("Make debug report", "Show a report you can read before sharing", async () => print(checks, await report())),
        btn("Copy it", "Copy what is shown", (e, b) => (checks.textContent ? P().copy(b, checks.textContent) : P().say("Make a report first.", "warn")))
      ]),
      checks,
      el("details", {}, [
        el("summary", { text: "For developers" }),
        hint("Nothing here leaves this computer. Query strings (where access keys live) are hidden."),
        el("div", { class: "row" }, [
          btn("Requests made by FetchAll", "What the extension's own pages asked the network for since the browser started", async () => print(out, await requests())),
          btn("Media requests on this page", "Every media address noticed on this tab, also folded pieces", async () => {
            const r = await P().bg({ kind: "dev-media" });
            print(out, r.ok && r.items.length ? r.items.map((i) => `${i.type}  ${i.hidden ? "(folded)  " : ""}${i.a}`).join("\n") : "Nothing noticed.");
          }),
          btn("Copy a curl command", "Copy a command for the main video, without cookies or sign-in headers", (e, b) => {
            const v = P().videos[0];
            if (!v) return P().say("No video listed.", "warn");
            return P().copy(b, `curl -L --referer ${U.shellUrl(U.stripTokens(v.pageUrl || P().page.url || ""))} -o ${U.shellName(U.nameFromUrl(v.url))} ${U.shellUrl(v.url)}`);
          })
        ]),
        out
      ])
    ];
  }

  FA.about = { aboutExtras };
})();
