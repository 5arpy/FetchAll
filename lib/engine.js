// FetchAll download engine. Runs in the panel page (extension origin) and has
// no DOM of its own: the UI passes jobs in and gets progress callbacks out.
// Needs lib/util.js, lib/hls.js, lib/mp4.js, lib/dash.js and vendor/mux.min.js loaded first.
// Interface: coord/reports/PKG-1A-interface.md
(function (root) {
  const FA = (root.FA = root.FA || {});
  const U = FA.util, H = FA.hls, M = FA.mp4, D = FA.dash, S = FA.store, W = FA.words;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const jitter = (ms) => ms + Math.floor(Math.random() * Math.min(800, ms * 0.4));

  class EngineError extends Error {
    constructor(message, code, extra) { super(message); this.code = code || "FAILED"; Object.assign(this, extra || {}); }
  }
  const cancelled = () => new EngineError("cancelled", "CANCELLED");

  function bg(msg) {
    return chrome.runtime.sendMessage(msg).then((r) => r || { ok: false, error: "no response" }, (e) => ({ ok: false, error: String(e && e.message || e) }));
  }

  // one site is asked for at most this many things at once, however many jobs run
  const PER_SITE = 6;
  const sites = new Map(); // host -> {n, waiting:[]}
  async function atSite(url, fn) {
    const host = U.hostOf(url);
    let g = sites.get(host);
    if (!g) sites.set(host, (g = { n: 0, waiting: [] }));
    if (g.n >= PER_SITE) await new Promise((r) => g.waiting.push(r));
    else g.n++;
    try { return await fn(); }
    finally { const next = g.waiting.shift(); if (next) next(); else g.n--; }
  }
  let freeAt = 0;
  // KB per second; 0 = no limit. Only what FetchAll reads itself can be slowed.
  async function throttle(bytes, kbps, signal) {
    if (!(kbps > 0)) return;
    const until = (freeAt = Math.max(Date.now(), freeAt) + bytes / (kbps * 1.024));
    while (until - Date.now() > 5) {
      if (signal && signal.cancelled) { freeAt = Date.now(); return; }
      await sleep(Math.min(250, until - Date.now()));
    }
  }

  const STALL_MS = 45000;
  const START_LIMIT_MS = 90000;
  const FALLBACK_MS = 12000;
  // up to this much is joined in memory (with the full clean-up pass); larger stays on disk
  // above this the pieces are joined from disk, one in memory at a time
  const BIG_BYTES = 128_000_000;

  function create(ctx) {
    // ctx: { tabId, panelId, settings(): object, page(): {title,url,mainUrl} }
    const tabId = ctx.tabId;
    const settings = () => U.sanitizeSettings(ctx.settings ? ctx.settings() : {});
    const partials = new Map(); // resume buffers: key -> {v:[Blob], a:[Blob], vi, ai}
    let bigBytes = BIG_BYTES;
    let retryWaits = [5000, 20000, 60000];
    S.sweep();
    const jobs = new Map();     // jobId -> {signal, log:[], mode, frameId}
    const subsOk = new Set();

    function job(jobId) {
      let j = jobs.get(jobId);
      if (!j) { j = { signal: { cancelled: false, aborts: new Set() }, log: [], mode: "ext", frameId: null, armed: "" }; jobs.set(jobId, j); }
      return j;
    }
    const log = (j, s) => { j.log.push(new Date().toISOString().slice(11, 19) + " " + s); if (j.log.length > 80) j.log.shift(); };

    // ---------- frames ----------
    async function frames(prefer) {
      let ids = [];
      try {
        const fr = await chrome.webNavigation.getAllFrames({ tabId });
        ids = fr.filter((f) => /^https?:/.test(f.url)).sort((a, b) => (a.frameId === 0) - (b.frameId === 0)).map((f) => f.frameId);
      } catch {}
      if (Number.isInteger(prefer)) ids = [prefer].concat(ids.filter((x) => x !== prefer));
      return ids;
    }
    async function toFrame(frameId, msg) {
      try { return await chrome.tabs.sendMessage(tabId, msg, { frameId }); } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
    }

    // ---------- text (playlists, subtitles) ----------
    async function fetchText(url, j, pageUrl, needPlaylist) {
      const good = (t) => !needPlaylist || (needPlaylist === "mpd" ? /<(\w+:)?MPD[\s>]/.test(t) : H.isPlaylist(t));
      const r = await bg({ kind: "fetch-text", url, pageUrl, auto: !!j.auto });
      if (r.refused) throw new EngineError(r.error, "REFUSED");
      if (r.ok && good(r.text)) { log(j, "text bg ok " + U.hostOf(url)); return { text: r.text, finalUrl: r.finalUrl || url, via: "extension" }; }
      log(j, "text bg " + (r.ok ? "not a playlist" : (r.status || r.error)));
      for (const fid of await frames(j.frameId)) {
        const p = await toFrame(fid, { kind: "fetch-text-page", url });
        if (p && p.ok && good(p.text)) { log(j, "text frame " + fid + " ok"); j.frameId = fid; return { text: p.text, finalUrl: p.finalUrl || url, via: "page" }; }
        log(j, "text frame " + fid + " " + ((p && (p.status || p.error)) || "no answer"));
      }
      const status = r.status || 0;
      const denied = status === 403 || status === 401;
      throw new EngineError(denied ? `The host refused the playlist (HTTP ${status}), for FetchAll and for the page. The link may have expired: press Play, then Rescan. A video that needs a sign-in header from its player cannot be saved: FetchAll does not copy those.` : status ? `playlist HTTP ${status} (extension and page both refused)` : "playlist unreachable (network/CORS); open Diagnostics", denied ? "FORBIDDEN" : "NETWORK", { status });
    }

    // ---------- bytes ----------
    function retryAfter(resp, attempt) {
      try {
        const h = resp && resp.headers.get("retry-after");
        if (h) {
          const s = parseInt(h, 10);
          if (!isNaN(s) && s >= 0 && s <= 120) return s * 1000 + Math.random() * 400;
          const d = Date.parse(h);
          if (!isNaN(d)) return Math.max(0, Math.min(30000, d - Date.now()));
        }
      } catch {}
      return jitter(Math.min(15000, 900 * Math.pow(2, attempt)));
    }
    async function fetchExt(seg, j) {
      const ctl = new AbortController();
      j.signal.aborts.add(ctl);
      // a server that accepts the connection and then goes quiet must not hang the download
      let timer = 0, stalled = false;
      const alive = () => { clearTimeout(timer); timer = setTimeout(() => { stalled = true; ctl.abort(); }, STALL_MS); };
      const body = async (resp) => {
        if (!resp.body) return new Uint8Array(await resp.arrayBuffer());
        const parts = [];
        const reader = resp.body.getReader();
        for (let got = 0; ; ) {
          const { done, value } = await reader.read();
          if (done) break;
          got += value.length;
          // one piece of a stream: an address that never stops sending must not fill memory
          if (got > 1_000_000_000) { reader.cancel().catch(() => {}); throw new EngineError("a piece of the stream is larger than 1 GB: FetchAll stopped", "BAD_SEGMENT"); }
          parts.push(value); alive();
        }
        const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
        let at = 0;
        for (let i = 0; i < parts.length; i++) {
          const p = parts[i];
          out.set(p, at); at += p.length; parts[i] = null;
          if (p.byteLength === p.buffer.byteLength) try { p.buffer.transfer(0); } catch {}
        }
        return out;
      };
      alive();
      const opts = { credentials: "omit", cache: "no-store", signal: ctl.signal };
      // cookies only toward the website the page belongs to; elsewhere the page-mode fallback asks as the page
      const mayRetry = U.sameSite(seg.url, j.page);
      if (seg.range) opts.headers = { Range: `bytes=${seg.range.start}-${seg.range.end}` };
      try {
        let r;
        try { r = await fetch(seg.url, opts); }
        catch (e) {
          if (j.signal.cancelled) throw cancelled();
          try { if (!mayRetry) throw e; r = await fetch(seg.url, { ...opts, credentials: "include" }); }
          catch { throw new EngineError("segment network failed", "NETWORK", { retryable: true }); }
        }
        if (mayRetry && (r.status === 401 || r.status === 403)) {
          try { const r2 = await fetch(seg.url, { ...opts, credentials: "include" }); if (r2.ok) r = r2; } catch {}
        }
        if (r.ok) {
          const b = await body(r);
          if (seg.range && r.status === 200 && b.length > seg.range.end - seg.range.start + 1) {
            // server ignored Range: cut the piece out ourselves
            return b.subarray(seg.range.start, seg.range.end + 1);
          }
          return b;
        }
        const retryable = r.status === 429 || r.status === 408 || (r.status >= 500 && r.status <= 599);
        throw new EngineError("segment HTTP " + r.status, r.status === 401 || r.status === 403 ? "FORBIDDEN" : (retryable ? "THROTTLED" : "HTTP"), { status: r.status, retryable, wait: retryAfter(r, 0) });
      } catch (e) {
        if (stalled && !j.signal.cancelled) throw new EngineError("segment stalled (no data for " + STALL_MS / 1000 + " s)", "NETWORK", { retryable: true });
        throw e;
      } finally { clearTimeout(timer); j.signal.aborts.delete(ctl); }
    }
    async function fetchPage(seg, j) {
      const p = await toFrame(j.frameId, { kind: "fetch-seg-page", url: seg.url, range: seg.range || null });
      if (p && p.ok) {
        const b = U.b64ToBytes(p.b64);
        if (seg.range && p.status === 200 && b.length > seg.range.end - seg.range.start + 1) return b.subarray(seg.range.start, seg.range.end + 1);
        return b;
      }
      const st = (p && p.status) || 0;
      const retryable = !/too big/i.test((p && p.error) || "") && (!st || st === 429 || st === 408 || st >= 500);
      throw new EngineError(st ? "segment HTTP " + st + " (in page)" : "page fetch failed: " + ((p && p.error) || "frame gone"), st === 403 || st === 401 ? "FORBIDDEN" : (retryable ? "THROTTLED" : "HTTP"), { status: st, retryable });
    }
    // Switch to fetching inside the page (its own Referer + cookies).
    async function choosePageFrame(seg, j) {
      for (const fid of await frames(j.frameId)) {
        j.frameId = fid;
        try { const b = await fetchPage(seg, j); log(j, "page mode via frame " + fid); j.mode = "page"; return b; }
        catch (e) { log(j, "frame " + fid + ": " + e.message); }
      }
      throw new EngineError("the host refused both the extension and the page (403). The link may have expired: press Play on the page, then Rescan.", "FORBIDDEN");
    }
    // Every piece is checked as it arrives, whatever the file size and whether or not it gets merged.
    function checked(b, fmp4) {
      if (M.isEncrypted(b)) throw new EngineError("Encrypted stream (DRM): FetchAll does not download DRM or encrypted media.", "ENCRYPTED");
      b = M.trimPiece(b);
      const bad = M.badPiece(b, fmp4);
      if (bad) throw new EngineError("a piece of the stream " + bad + ". Nothing was saved.", "BAD_SEGMENT", { retryable: true });
      return b;
    }
    async function fetchSeg(seg, j, onRetry, fmp4) {
      let last = null;
      for (let a = 0; a < 7; a++) {
        if (j.signal.cancelled) throw cancelled();
        try {
          const got = checked(await atSite(seg.url, () => (j.mode === "page" ? fetchPage(seg, j) : fetchExt(seg, j))), fmp4);
          await throttle(got.length, settings().speedLimit, j.signal);
          return got;
        } catch (e) {
          if (e.code === "CANCELLED" || j.signal.cancelled) throw cancelled();
          last = e;
          if (e.code === "FORBIDDEN" && j.mode === "ext") return checked(await choosePageFrame(seg, j), fmp4);
          if (e.code === "BAD_SEGMENT" && a >= 2) throw e;
          if (!e.retryable && !(e.status === 404 && a < 2)) throw e;
          const wait = Math.max(e.wait || 0, jitter(Math.min(15000, 900 * Math.pow(2, a)))); // honour Retry-After every time
          if (onRetry) onRetry(e, a, wait);
          await sleep(wait);
        }
      }
      throw last;
    }
    // Fetch a list of segments with low concurrency, pacing and resume.
    async function fetchAll(list, store, put, j, report, label, fmp4) {
      let next = 0, done = store.filter(Boolean).length, bytes = 0, throttles = 0;
      for (const b of store) if (b) bytes += b.size;
      const conc = j.mode === "page" ? 2 : 3;
      let failed = null;
      const tick = (note) => report(done, list.length, bytes, note);
      tick(done ? `resuming ${label}: ${done}/${list.length} already here` : `${label}: 0/${list.length}`);
      async function worker() {
        while (!failed && !j.signal.cancelled) {
          const i = next++;
          if (i >= list.length) return;
          if (store[i]) continue;
          try {
            const got = await fetchSeg(list[i], j, (e, a, wait) => { throttles++; tick(`host is throttling (${e.status || "network"}), retry ${a + 1} in ${(wait / 1000).toFixed(1)} s`); }, fmp4);
            const size = got.length; // storing releases the buffer
            store[i] = await put(i, got);
            done++; bytes += size;
            tick(`${label}: ${done}/${list.length}${throttles ? ` (slowed, ${throttles} retries)` : ""}${j.mode === "page" ? " via page" : ""}`);
            if (j.mode === "page" || throttles) await sleep(120 + Math.random() * 180);
          } catch (e) { failed = failed || e; return; }
        }
      }
      await Promise.all(Array.from({ length: Math.min(conc, list.length) }, worker));
      if (j.signal.cancelled) throw cancelled();
      if (failed) { failed.partial = { done, total: list.length }; throw failed; }
    }

    // ---------- playlists ----------
    async function loadMedia(url, j, pageUrl) {
      const t = await fetchText(url, j, pageUrl, true);
      const p = H.parsePlaylist(t.text, t.finalUrl);
      if (!p) throw new EngineError("not an HLS playlist", "NOT_PLAYLIST");
      return { p, finalUrl: t.finalUrl };
    }
    const encryptedErr = (how) => new EngineError("Encrypted stream (" + how + "): FetchAll does not download DRM or encrypted media.", "ENCRYPTED");
    // Everything needed to download one HLS item. jb.mediaUrl is a master, or one of the
    // streams of jb.masterUrl; only the master says whether the sound is separate.
    async function resolveHls(jb, j) {
      const s = settings();
      let master = null, video = null, audioRend = null, variant = null;
      const chosen = !!jb.masterUrl && jb.masterUrl !== jb.mediaUrl;
      let masterProblem = "";
      if (chosen) {
        try {
          const m = await loadMedia(jb.masterUrl, j, jb.pageUrl);
          if (m.p.kind === "master") master = m.p;
          else masterProblem = "it is not a master playlist";
        } catch (e) { if (e.code === "CANCELLED") throw e; masterProblem = e.message; log(j, "master: " + e.message); }
      }
      if (master) {
        if (master.encrypted) throw encryptedErr(master.encrypted);
        variant = H.matchVariant(master.variants, jb.mediaUrl, { height: jb.height, bandwidth: jb.bandwidth });
        // take the address from this copy of the master: the one we were given may have expired
        if (variant) {
          try { video = (await loadMedia(variant.url, j, jb.pageUrl)).p; }
          catch (e) { if (e.code === "CANCELLED" || variant.url === jb.mediaUrl) throw e; log(j, "fresh variant failed: " + e.message); }
        }
      }
      if (!video) {
        const first = await loadMedia(jb.mediaUrl, j, jb.pageUrl);
        if (first.p.kind === "master") {
          master = first.p;
          if (master.encrypted) throw encryptedErr(master.encrypted);
          if (!master.variants.length) throw new EngineError("playlist lists no streams", "EMPTY");
          variant = master.variants[H.pickVariantIndex(master.variants, s.qualityCap)];
          video = (await loadMedia(variant.url, j, jb.pageUrl)).p;
        } else video = first.p;
      }
      // never save a silent file by accident
      if (chosen && !master) {
        if (jb.sepAudio) throw new EngineError("The master playlist could not be read (" + masterProblem + "), and this video's sound is separate. Nothing was saved. Rescan the page and try again.", "NO_AUDIO");
        j.noMaster = true;
      }
      if (chosen && master && !variant && master.audio.length) {
        // cannot tell which stream this is: usable only if every stream has the same sound
        const groups = [...new Set(master.variants.filter((v) => !v.audioOnly).map((v) => v.audioGroup))];
        if (groups.length !== 1) throw new EngineError("FetchAll cannot tell which of this video's streams was picked, and its sound is separate. Nothing was saved. Rescan the page and pick the quality again.", "NO_AUDIO");
        if (!master.audio.some((a) => H.address(a.url) === H.address(jb.mediaUrl))) variant = master.variants.find((v) => !v.audioOnly) || null;
      }
      if (master && variant && !variant.audioOnly) {
        audioRend = H.pickAudio(master, variant, jb.audioLang);
        if (jb.audioName) audioRend = master.audio.find((a) => a.group === variant.audioGroup && a.name === jb.audioName) || audioRend;
      }
      if (jb.audioUrl) audioRend = { url: jb.audioUrl, lang: "" };
      // sound only: the separate audio stream by itself
      if (jb.audioOnly && audioRend) {
        video = (await loadMedia(audioRend.url, j, jb.pageUrl)).p;
        variant = { url: audioRend.url, pick: "audio," + (audioRend.lang || audioRend.name || ""), label: audioRend.lang || audioRend.name || "audio", audioOnly: true };
        audioRend = null;
      } else if (jb.audioOnly && !(variant && variant.audioOnly)) {
        throw new EngineError("This stream has no separate sound track, so FetchAll cannot save the sound alone. Download the video instead.", "UNSUPPORTED");
      }
      let audio = null;
      if (audioRend) {
        try { audio = (await loadMedia(audioRend.url, j, jb.pageUrl)).p; }
        catch (e) {
          if (e.code === "CANCELLED") throw e;
          log(j, "audio rendition failed: " + e.message);
          throw new EngineError("The separate sound track could not be loaded (" + e.message + "). Nothing was saved, because the file would have had no sound. Rescan and try again.", "NO_AUDIO");
        }
      }
      for (const p of [video, audio]) {
        if (!p) continue;
        if (p.kind !== "media") throw new EngineError("unexpected nested master playlist", "BAD_PLAYLIST");
        if (p.encrypted) throw new EngineError("Encrypted stream (" + p.encrypted + "): FetchAll does not download DRM or encrypted media.", "ENCRYPTED");
        if (p.multiMap) throw new EngineError("This stream switches init segments mid-way; use the ffmpeg command instead.", "UNSUPPORTED");
        if (!p.segments.length) throw new EngineError("empty playlist", "EMPTY");
      }
      const extras = [];
      if (jb.allAudio && audio && master) {
        for (const a of master.audio.filter((x) => x.group === variant.audioGroup && x.url !== audioRend.url).slice(0, 5)) {
          try {
            const p = (await loadMedia(a.url, j, jb.pageUrl)).p;
            if (p.kind === "media" && !p.encrypted && !p.multiMap && p.segments.length) extras.push({ p, name: a.name || a.lang || "track" });
          } catch (e) { if (e.code === "CANCELLED") throw e; log(j, "extra sound track failed: " + e.message); }
        }
      }
      return { master, variant, video, audio, audioRend, extras };
    }

    // Same shape as resolveHls, so a plain DASH stream goes through the same downloader.
    async function resolveDash(jb, j) {
      const t = await fetchText(jb.mediaUrl, j, jb.pageUrl, "mpd");
      let m;
      try { m = D.parseMpd(t.text, t.finalUrl); } catch (e) { throw new EngineError("could not read this DASH manifest: " + e.message, "DASH"); }
      if (!m) throw new EngineError("not a DASH manifest", "DASH");
      if (m.encrypted) throw new EngineError("Encrypted stream (DRM): FetchAll does not download DRM or encrypted media.", "ENCRYPTED");
      if (m.live) throw new EngineError("Live DASH streams are not supported. Nothing was saved; the ffmpeg command can record it.", "DASH");
      if (!m.periods) throw new EngineError("This DASH manifest lists no video or sound. Nothing was saved.", "DASH");
      if (m.periods !== 1) throw new EngineError("This DASH stream has several periods (often inserted ads), which is not supported. Nothing was saved; use the ffmpeg command.", "DASH");
      const soundOnly = jb.type === "audio" || !!jb.audioOnly;
      const v = soundOnly ? null : D.pickVideo(m.video, parseInt(jb.qualityLabel, 10) || settings().qualityCap);
      // the language you chose on the card, else the stream's main track
      const a = (jb.audioName && D.pickAudio(m.audio.filter((r) => r.lang === jb.audioName))) || D.pickAudio(m.audio);
      const lost = (kind) => m.skipped[kind] && !m[kind].length;
      if (lost("audio") || (!soundOnly && lost("video"))) throw new EngineError("This DASH stream's " + (lost("audio") ? "sound" : "picture") + " is not in MP4 form, so FetchAll cannot include it. Nothing was saved; use the ffmpeg command.", "DASH");
      const main = v || a;
      if (jb.audioOnly && !a) throw new EngineError("This stream has no separate sound track, so FetchAll cannot save the sound alone. Download the video instead.", "UNSUPPORTED");
      if (!main) throw new EngineError("This DASH stream has no MP4 tracks FetchAll can join. Nothing was saved; use the ffmpeg command.", "DASH");
      const media = (r) => ({ kind: "media", segments: r.segments, init: r.init, duration: m.duration || r.segments.reduce((n, s) => n + s.dur, 0), live: false, discontinuities: 0 });
      return {
        master: { subs: m.subs },
        variant: { url: jb.mediaUrl, pick: [main.id, main.h, main.bw, a && a.id].join(","), label: v && v.h ? v.h + "p" : "", audioOnly: !v },
        video: media(main),
        audio: v && a ? media(a) : null,
        audioRend: v && a ? { url: jb.mediaUrl + "#audio", lang: a.lang } : null
      };
    }

    // ---------- saving ----------
    function waitDownload(id, signal, onBytes) {
      return new Promise((resolve) => {
        let finished = false;
        const done = (st) => { if (finished) return; finished = true; chrome.downloads.onChanged.removeListener(on); clearInterval(poll); resolve(st); };
        const check = async () => {
          let it = null;
          try { [it] = await chrome.downloads.search({ id }); } catch {}
          if (!it) return done({ state: "interrupted", error: "download vanished" });
          if (onBytes) onBytes(it);
          if (it.state === "complete") done({ state: "complete", item: it });
          else if (it.state === "interrupted") done({ state: "interrupted", error: it.error || "interrupted", item: it });
          else if (signal && signal.cancelled) { try { await chrome.downloads.cancel(id); } catch {} done({ state: "cancelled" }); }
        };
        const on = (d) => { if (d.id === id && (d.state || d.error)) check(); };
        chrome.downloads.onChanged.addListener(on);
        const poll = setInterval(check, 700);
        check();
      });
    }
    const clash = () => (settings().conflict === "overwrite" ? "overwrite" : "uniquify");
    // "skip": was a file of this name (any ending) saved before and is it still there?
    async function alreadyThere(stem, type) {
      const esc = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const sep = "[\\\\/]";
      // a picture or a note of the same name is not the video, and only our save folder counts
      const wanted = type === "file" ? "[A-Za-z0-9]{2,5}" : "(mp4|m4a|webm|mkv|mov|m4v|ts|mp3|aac|ogg|oga|ogv|opus|wav|flac)";
      const folder = U.safeFolder(settings().saveFolder).split("/").filter(Boolean).map((p) => sep + esc(p)).join("");
      const query = { filenameRegex: folder + sep + "(.*" + sep + ")?" + esc(stem) + "\\." + wanted + "$", state: "complete", limit: 20 };
      try {
        const F = root.FA.folder, dir = F && (await F.state());
        if (dir && dir.access === "granted") {
          const kind = type === "audio" ? "mp3" : type === "file" ? "" : "mp4";
          const hit = await F.find(dir.handle, F.relative(names({ filename: stem, mediaUrl: "" }, kind || "bin").path(kind || "bin"), settings().saveFolder), stem, new RegExp("^" + wanted + "$"));
          if (hit) return { filename: hit.path, fileSize: hit.size, id: null };
        }
        if (!(await chrome.downloads.search(query)).length) return null;
        // "exists" is refreshed only after someone asks: ask, wait a moment, ask again,
        // so a file you have since deleted does not block the download
        await sleep(700);
        const again = await chrome.downloads.search(query);
        return again.find((d) => d.exists !== false && !/\.(json|nfo|vtt|srt|txt)$/i.test(d.filename)) || null;
      } catch { return null; }
    }
    // does the saved file open, and is it as long as the stream said?
    function openCheck(blob) {
      if (typeof document === "undefined") return Promise.resolve(null);
      return new Promise((resolve) => {
        const v = document.createElement("video");
        const url = URL.createObjectURL(blob);
        const end = (x) => { clearTimeout(timer); v.removeAttribute("src"); v.load(); URL.revokeObjectURL(url); resolve(x); };
        const timer = setTimeout(end, 6000, null);
        v.preload = "metadata";
        v.muted = true;
        v.onloadedmetadata = () => end({ duration: v.duration });
        v.onerror = () => end({ failed: true });
        v.src = url;
      });
    }
    // ---------- the chosen folder (no "Save as" window) ----------
    const openFolderPage = () => bg({ kind: "folder-open" });
    let folderTrouble = "";
    // the folder, when FetchAll may write there now; programs keep the browser's checks
    async function folderFor(filename, signal) {
      const ext = (/\.([a-z0-9]+)$/i.exec(filename) || [])[1] || "";
      if (!root.FA.folder || W.PROGRAM_EXT.test(ext)) return null;
      try { return await root.FA.folder.ready({ open: openFolderPage, signal }); } catch { return null; }
    }
    async function intoFolder(dir, filename, source, signal) {
      const F = root.FA.folder;
      const r = await F.write(dir.handle, F.relative(filename, settings().saveFolder), source, { overwrite: settings().conflict === "overwrite", signal });
      return { downloadId: null, path: r.path, size: r.size };
    }
    async function saveBlob(blob, filename, signal) {
      const dir = await folderFor(filename, signal);
      if (dir) {
        try { return await intoFolder(dir, filename, blob, signal); }
        catch (e) {
          if (signal && signal.cancelled) throw cancelled();
          folderTrouble = String((e && e.message) || e).slice(0, 120); // disk full, folder moved: use the browser
        }
      }
      if (signal && signal.cancelled) throw cancelled();
      const url = URL.createObjectURL(blob);
      try {
        let id, renamed = false;
        try { id = await chrome.downloads.download({ url, filename, conflictAction: clash(), saveAs: false }); }
        catch (e) {
          // an odd name the OS rejects should not throw away a finished download
          const simple = filename.replace(/[^/]*$/, "") + "FetchAll-" + Date.now() + (filename.match(/\.[a-z0-9]+$/i) || [".bin"])[0];
          id = await chrome.downloads.download({ url, filename: simple, conflictAction: "uniquify", saveAs: false });
          renamed = true;
        }
        const st = await waitDownload(id, signal);
        if (st.state !== "complete") throw new EngineError("saving failed: " + String(st.error || st.state).toLowerCase(), "SAVE_FAILED");
        return { downloadId: id, path: st.item.filename, size: st.item.fileSize || blob.size, renamed };
      } finally { setTimeout(() => URL.revokeObjectURL(url), 5000); }
    }
    function names(jb, ext) {
      const s = settings();
      const page = (ctx.page && ctx.page()) || {};
      let title = U.stripMediaExt(jb.filename) || page.title || U.nameFromUrl(jb.mediaUrl);
      // "doc.pdf" saved as a pdf is not "doc.pdf.pdf"
      if (ext && title.toLowerCase().endsWith("." + ext.toLowerCase()) && title.length > ext.length + 1) title = title.slice(0, -ext.length - 1);
      const stem = U.applyTemplate(s.template, {
        ...W.episodeOf(title),
        title,
        host: jb.host || U.hostOf(jb.pageUrl || jb.mediaUrl),
        date: new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10), // local, like {time}
        time: new Date().toTimeString().slice(0, 5).replace(":", "-"),
        quality: jb.qualityLabel || ""
      });
      const host = jb.host || U.hostOf(jb.pageUrl || jb.mediaUrl);
      const folder = (e) => [s.saveFolder, U.safeFolder(W.folderFor(s.folderRules, host, e))].filter(Boolean).join("/");
      return { stem, path: (e) => U.savePath(folder(e || ext), stem, e || ext) };
    }

    // ---------- HLS ----------
    function toStream(parts, init, segs) {
      // -> {kind:"fmp4"|"ts", chunks}
      if (init && init[0] !== 0x47) return { kind: "fmp4", chunks: [init].concat(parts) };
      // TS pieces may come with an EXT-X-MAP holding their program tables
      if (init) parts = [M.concat([init, parts[0]])].concat(parts.slice(1));
      // raw AAC without ID3 timestamps carries no clock: join it first, or every piece starts at zero
      else if (parts.length > 1 && parts.every((p) => p[0] === 0xff && (p[1] & 0xf6) === 0xf0)) parts = [M.concat(parts)];
      const head = parts[0];
      if (head && head[0] !== 0x47 && M.isFmp4Init(head)) return { kind: "fmp4", chunks: parts };
      const t = M.transmuxTs(root.muxjs, parts, segs && segs.map((s) => s.splice));
      if (t) return { kind: "fmp4", chunks: t.chunks };
      return { kind: parts.length && M.isMpegAudio(parts[0]) ? "mp3" : "ts", chunks: parts };
    }
    const readBlob = async (b) => new Uint8Array(await b.arrayBuffer());
    // The same decision as toStream, one piece in memory at a time; chunks are Blobs.
    async function toStreamLarge(parts, init, segs, put) {
      const initBytes = init ? await readBlob(init) : null;
      if (initBytes && initBytes[0] !== 0x47) return { kind: "fmp4", chunks: [init].concat(parts) };
      // raw AAC without timestamps must be joined first, as in toStream
      if (!initBytes && parts.length > 1) {
        const starts = await Promise.all(parts.map((p) => readBlob(p.slice(0, 2))));
        if (starts.every((p) => p[0] === 0xff && (p[1] & 0xf6) === 0xf0)) parts = [new Blob(parts)];
      }
      let head = await readBlob(parts[0]);
      if (initBytes) head = M.concat([initBytes, head]);
      if (head[0] !== 0x47 && M.isFmp4Init(head)) return { kind: "fmp4", chunks: parts };
      const raw = () => ({ kind: M.isMpegAudio(head) ? "mp3" : "ts", chunks: initBytes ? [init].concat(parts) : parts });
      if (M.tsWouldDrop(head)) return raw();
      let pending = [];
      const tx = M.transmuxer(root.muxjs, (d) => pending.push(d));
      if (!tx) return raw();
      const chunks = [];
      for (let i = 0; i < parts.length; i++) {
        tx.push(i ? await readBlob(parts[i]) : head, !!(segs && segs[i] && segs[i].splice));
        for (const d of pending) chunks.push(await put(chunks.length, d));
        pending = [];
      }
      return chunks.length > 1 ? { kind: "fmp4", chunks } : raw();
    }
    const rendition = (r) => (r.variant ? r.variant.pick || [r.variant.h, r.variant.bw, r.variant.label].join(",") : "");
    // same pieces by name and length (a token may rotate anywhere in the rest of the address)
    const sameList = (had, now) => had.every((s, i) => now[i] && U.pieceName(s) === U.pieceName(now[i]));

    async function downloadHls(jb, j, report) {
      const s = settings();
      const notes = [];
      report(0, 1, 0, "reading playlist");
      const resolve = jb.dash ? resolveDash : resolveHls;
      const r = await resolve(jb, j);
      const clipSec = s.clipMin * 60;
      const ranged = jb.from > 0 || jb.to > 0;
      const part_ = (list) => (ranged ? H.rangeSegments(list, jb.from, jb.to) : jb.record ? list : H.clipSegments(list, clipSec));
      let vsegs = part_(r.video.segments);
      let asegs = r.audio ? part_(r.audio.segments) : [];
      if (!vsegs.length) throw new EngineError("there is nothing between those times", "EMPTY");
      const extras = (r.extras || []).map((x) => ({ segs: part_(x.p.segments), init: x.p.init, name: x.name }));
      let partial = false;
      if (vsegs.concat(asegs).some((x) => U.leaksInward(x.url, jb.pageUrl))) throw new EngineError("refused: the stream names pieces on this computer or local network", "REFUSED");
      if (extras.some((x) => x.segs.some((p) => U.leaksInward(p.url, jb.pageUrl)))) throw new EngineError("refused: the stream names pieces on this computer or local network", "REFUSED");
      // the init segments are fetched too
      if ([r.video.init, r.audio && r.audio.init].concat(extras.map((x) => x.init)).some((x) => x && U.leaksInward(x.url, jb.pageUrl))) throw new EngineError("refused: the stream names pieces on this computer or local network", "REFUSED");
      if (r.video.truncated) { partial = true; notes.push("This playlist is longer than FetchAll reads (20,000 pieces): the end is missing."); }
      if (ranged) { partial = true; notes.push(`Part only: ${W.shortTime(jb.from || 0)} to ${jb.to > 0 ? W.shortTime(jb.to) : "the end"}, cut at the stream's piece boundaries.`); }
      else if (vsegs.length < r.video.segments.length) { partial = true; notes.push(`Clip: first ${s.clipMin} min only.`); }
      if (r.video.live && !jb.record) { partial = true; notes.push(`Live stream: saved the ${U.fmtDur(r.video.duration)} the server listed now, not the whole broadcast.`); }
      if (r.video.discontinuities) notes.push(`Stream has ${r.video.discontinuities} splice(s) (often ads); playback may jump there.`);
      if (r.variant) jb.qualityLabel = jb.qualityLabel || r.variant.label;
      const audioOnly = !!(r.variant && r.variant.audioOnly) || jb.type === "audio";
      // header replay for every directory involved
      const urls = [jb.mediaUrl, r.variant && r.variant.url, r.audioRend && r.audioRend.url].filter(Boolean);
      const dirs = new Set();
      for (const sg of vsegs.concat(asegs, [r.video.init, r.audio && r.audio.init].filter(Boolean))) {
        try { dirs.add(new URL(".", sg.url).href); } catch {}
        if (dirs.size > 12) break;
      }
      const arm = await bg({ kind: "dnr-arm", jobId: jb.jobId, urls: urls.concat([...dirs].map((d) => d + "x")), pageUrl: jb.pageUrl });
      j.armed = arm.ok ? (arm.headers || []).join(",") || "none captured" : "failed: " + arm.error;
      // resume buffers survive failures while this panel lives
      // fingerprint ignores access tokens (signing hosts change them on every visit, also after a restart)
      // but tells videos and variants apart, so pieces of two downloads never mix
      const key = (jb.record ? "rec" + Date.now() + ":" : "") + U.fingerprint(vsegs.concat(asegs, [r.video.init, r.audio && r.audio.init].filter(Boolean), [{ url: jb.mediaUrl }])) + ":" + U.pathOf(jb.mediaUrl) + "|" + (r.audioRend ? U.pathOf(r.audioRend.url) : "") + "|" + rendition(r);
      // a long video must fit on the disk: say so before fetching it all
      const bandwidth = (r.variant && r.variant.bw) || jb.bandwidth || 0;
      const expected = U.estBytes(bandwidth, vsegs.reduce((n, x) => n + (x.dur || 0), 0));
      const disk = await S.open(key);
      let part = partials.get(key);
      if (!part || part.v.length !== vsegs.length || part.a.length !== asegs.length) {
        part = { v: await disk.load("v", vsegs.length), a: await disk.load("a", asegs.length), vi: (await disk.one("vi")) || null, ai: (await disk.one("ai")) || null };
      }
      // pieces already held do not need room again
      const held = part.v.concat(part.a).reduce((n, b) => n + (b ? b.size : 0), 0);
      const room = await S.free();
      if (room && expected - held > room) {
        if (held) disk.close(); else await disk.remove();
        throw new EngineError(`Not enough free disk space: about ${U.fmtSize(expected - held)} needed, ${U.fmtSize(room)} available to the browser. Choose a smaller quality or free some space.`, "DISK");
      }
      partials.delete(key);
      part.url = U.stripTokens(jb.mediaUrl);
      partials.set(key, part);
      // each buffer can be hundreds of MB: keep only the few most recent unfinished downloads
      for (const k of partials.keys()) { if (partials.size <= 4) break; partials.delete(k); }
      j.store = disk;
      j.key = key;
      if (!part.x) part.x = [];
      // by the track's own pieces, not its position: a track that fails to list must not hand its pieces to the next one
      for (let k = 0; k < extras.length; k++) {
        const id = U.fingerprint(extras[k].segs);
        if (!part.x[k] || part.x[k].id !== id) part.x[k] = { id, d: await disk.load("x" + id + "_", extras[k].segs.length), i: (await disk.one("xi" + id + "_")) || null };
      }
      const total = vsegs.length + asegs.length + (r.video.init ? 1 : 0) + (r.audio && r.audio.init ? 1 : 0);
      let base = 0;
      const rep = (done, _t, bytes, note) => report(base + done, total, bytes, note);
      let refreshed = false;
      for (;;) {
        try {
          if (r.video.init && !part.vi) part.vi = await disk.put("vi0", await fetchSeg(r.video.init, j, null, true));
          if (r.audio && r.audio.init && !part.ai) part.ai = await disk.put("ai0", await fetchSeg(r.audio.init, j, null, true));
          base = (part.vi ? 1 : 0) + (part.ai ? 1 : 0);
          await fetchAll(vsegs, part.v, (i, b) => disk.put("v" + i, b), j, rep, audioOnly ? "audio" : "video", !!r.video.init);
          base += vsegs.length;
          if (asegs.length) await fetchAll(asegs, part.a, (i, b) => disk.put("a" + i, b), j, rep, "audio", !!(r.audio && r.audio.init));
          for (let k = 0; k < extras.length; k++) {
            const x = extras[k], held = part.x[k];
            if (x.init && !held.i) held.i = await disk.put("xi" + held.id + "_0", await fetchSeg(x.init, j, null, true));
            await fetchAll(x.segs, held.d, (i, b) => disk.put("x" + held.id + "_" + i, b), j, rep, "sound track " + x.name, !!x.init);
          }
          break;
        } catch (e) {
          // expired token mid-way: one fresh playlist, then continue
          if (e.code === "FORBIDDEN" && !refreshed) {
            refreshed = true;
            log(j, "403 mid-download, refreshing playlist");
            try {
              const r2 = await resolve(jb, j);
              if (r2.video.segments.length >= vsegs.length && rendition(r2) === rendition(r) && sameList(vsegs, r2.video.segments) && (!r2.audio || sameList(asegs, r2.audio.segments))) {
                vsegs = r2.video.segments.slice(0, vsegs.length);
                if (r2.audio) asegs = r2.audio.segments.slice(0, asegs.length);
                for (const x of extras) { // the other sound tracks need their fresh addresses too
                  const x2 = (r2.extras || []).find((n) => n.name === x.name);
                  const segs = x2 && part_(x2.p.segments);
                  if (segs && sameList(x.segs, segs) && !segs.some((p) => U.leaksInward(p.url, jb.pageUrl))) x.segs = segs.slice(0, x.segs.length);
                }
                report(0, total, 0, "link expired, got a fresh playlist, continuing");
                continue;
              }
            } catch {}
          }
          throw e;
        }
      }
      if (jb.record && r.video.live) { const why = await record(jb, j, report, resolve, r, vsegs, asegs, part, disk); notes.push(why); }
      if (j.noMaster) notes.push("The master playlist could not be read: if this video's sound is separate, this file has none. Rescan the page and try again.");
      report(total, total, 0, "joining");
      await sleep(20);
      const total8 = part.v.concat(part.a, ...part.x.slice(0, extras.length).map((x) => x.d)).reduce((n, b) => n + b.size, 0);
      const big = total8 > bigBytes;
      let vs, as;
      if (big) {
        vs = await toStreamLarge(part.v, part.vi, vsegs, (n, d) => disk.put("tv" + n, d));
        as = asegs.length ? await toStreamLarge(part.a, part.ai, asegs, (n, d) => disk.put("ta" + n, d)) : null;
      } else {
        vs = toStream(await Promise.all(part.v.map(readBlob)), part.vi && await readBlob(part.vi), vsegs);
        as = asegs.length ? toStream(await Promise.all(part.a.map(readBlob)), part.ai && await readBlob(part.ai), asegs) : null;
      }
      const nm = names(jb, audioOnly ? "m4a" : "mp4");
      const outs = [];
      let via;
      const mergeFailed = (e, what) => {
        if (e.code === "ENCRYPTED") throw new EngineError("Encrypted stream (DRM): FetchAll does not download DRM or encrypted media.", "ENCRYPTED");
        log(j, what + e.message);
      };
      // the large-file joiner wants every chunk as a Blob, the first one holding the init
      const asBlobs = (chunks) => chunks.map((c) => (c instanceof Blob ? c : new Blob([c])));
      // the page's chapter marks go into the file; a missing or odd list costs nothing
      let chapters = null;
      if (jb.chaptersUrl && !jb.record) {
        try {
          const from = ranged ? jb.from || 0 : 0;
          const length = vsegs.reduce((n, x) => n + (x.dur || 0), 0);
          chapters = W.parseCues(await subsText(jb.chaptersUrl, jb.pageUrl))
            .map((c) => ({ start: Math.max(0, c.start - from), end: c.end - from, title: c.text }))
            .filter((c) => c.end > 0 && (!length || c.start < length));
        } catch (e) { log(j, "chapters: " + e.message); }
      }
      const join = async (streams) => (big ? await M.mergeBlobs(streams.map(asBlobs), chapters) : new Blob([M.mergeFmp4(streams.map((c) => M.concat(c)), chapters)], { type: "video/mp4" }));
      const more = [];
      for (let k = 0; as && k < extras.length; k++) {
        const x = extras[k], held = part.x[k];
        const t = big ? await toStreamLarge(held.d, held.i, x.segs, (n, d) => disk.put("tx" + k + "_" + n, d)) : toStream(await Promise.all(held.d.map(readBlob)), held.i && await readBlob(held.i), x.segs);
        if (t.kind === "fmp4") more.push({ chunks: t.chunks, name: x.name });
        else notes.push("The sound track " + x.name + " could not be added (not in MP4 form).");
      }
      if (as && vs.kind === "fmp4" && as.kind === "fmp4") {
        try {
          let blob = null;
          if (more.length) {
            try { blob = await join([vs.chunks, as.chunks, ...more.map((m) => m.chunks)]); notes.push(`Kept ${more.length + 1} sound tracks; choose between them in your player.`); }
            catch (e) { log(j, "extra tracks: " + e.message); notes.push("The other sound tracks could not be joined; the file has the chosen one only."); }
          }
          outs.push({ blob: blob || await join([vs.chunks, as.chunks]), path: nm.path("mp4") });
          via = "HLS video+audio merged to MP4";
        } catch (e) { mergeFailed(e, "merge failed: "); }
      }
      if (!outs.length && as) {
        // could not join: save both, give the exact command to join them
        const ve = vs.kind === "fmp4" ? "mp4" : vs.kind, ae = as.kind === "fmp4" ? "m4a" : as.kind;
        const vname = nm.stem + "." + ve, aname = nm.stem + ".audio." + ae;
        outs.push({ blob: new Blob(vs.chunks, { type: "video/mp4" }), path: nm.path(ve) });
        // beside the video, whatever the folder rules say about sound files
        outs.push({ blob: new Blob(as.chunks, { type: as.kind === "mp3" ? "audio/mpeg" : "audio/mp4" }), path: nm.path(ve).replace(/\.[a-z0-9]+$/i, ".audio." + ae) });
        notes.push("Video and audio were saved as two files. Join them with: " + U.ffmpegMergeLocal(vname, aname, nm.stem + ".mp4"));
        via = "HLS (separate audio file)";
      }
      if (!outs.length) {
        let clean = null;
        if (vs.kind === "fmp4") { try { clean = await join([vs.chunks]); } catch (e) { mergeFailed(e, "clean pass skipped: "); } }
        if (vs.kind === "mp3") {
          outs.push({ blob: new Blob(vs.chunks, { type: "audio/mpeg" }), path: nm.path("mp3") });
          via = "HLS audio to MP3";
        } else if (vs.kind === "ts") {
          outs.push({ blob: new Blob(vs.chunks, { type: "video/mp2t" }), path: nm.path("ts") });
          notes.push("Saved as .ts (MP4 remux not possible for this codec); plays in VLC. Convert: ffmpeg -i " + U.shellName(nm.stem + ".ts") + " -c copy " + U.shellName(nm.stem + ".mp4"));
          via = "HLS TS";
        } else {
          outs.push({ blob: new Blob(clean ? [clean] : vs.chunks, { type: audioOnly ? "audio/mp4" : "video/mp4" }), path: nm.path(audioOnly ? "m4a" : "mp4") });
          via = audioOnly ? "HLS audio to M4A" : "HLS to MP4";
        }
      }
      if (jb.dash) via = via.replace("HLS", "DASH");
      if (chapters && chapters.length && outs.some((o) => /\.(mp4|m4a)$/.test(o.path)) && /merged|MP4|M4A/.test(via)) notes.push(`${Math.min(255, chapters.length)} chapter mark(s) written into the file.`);
      let first = null, size = 0, checkedAs = "";
      const written = [];
      // how long the pieces we meant to save are
      const expectedSec = jb.record ? 0 : vsegs.reduce((n, x) => n + (x.dur || 0), 0);
      for (const o of outs) {
        if (jb.tags && /\.mp3$/.test(o.path)) o.blob = await tagged(o.blob, jb, notes);
        report(total, total, 0, "saving " + o.path.split("/").pop());
        const sv = await saveBlob(o.blob, o.path, j.signal);
        if (sv.renamed) notes.push("The browser would not take the name " + o.path.split("/").pop() + ", so the file was given a plain one.");
        written.push(String(sv.path || o.path).split(/[\\/]/).pop());
        size += sv.size;
        if (!first) {
          first = sv;
          if (/\.(mp4|m4a)$/.test(o.path)) {
            report(total, total, 0, "checking the file");
            const c = await openCheck(o.blob);
            if (c && c.failed) checkedAs = "This browser cannot open the file to check it; another player may.";
            else if (c && Number.isFinite(c.duration) && c.duration > 0) {
              if (expectedSec > 0 && c.duration < expectedSec * 0.97 - 2) { partial = true; notes.push(`Check: the file is ${W.shortTime(c.duration)} long but the stream listed ${W.shortTime(expectedSec)}. Treat it as partial.`); }
              else checkedAs = "Checked: it opens, length " + W.shortTime(c.duration) + ".";
            }
          }
        }
      }
      partials.delete(key);
      await disk.remove(); // the file is saved: the pieces are no longer needed
      if (written.length === 2) {
        // the browser renames a file that already exists, so build the command from the real names
        const i = notes.findIndex((n) => n.startsWith("Video and audio were saved as two files."));
        if (i >= 0) notes[i] = "Video and audio were saved as two files. Join them with: " + U.ffmpegMergeLocal(written[0], written[1], nm.stem + ".mp4");
      }
      // subtitles
      const wantSubs = (s.saveSubs || jb.subs) && r.master && r.master.subs.length;
      if (wantSubs) {
        const subs = r.master.subs.filter((x) => !r.variant || !r.variant.subsGroup || x.group === r.variant.subsGroup);
        const n = await downloadSubs(subs, nm.stem, j, jb.pageUrl, notes);
        if (n) notes.push(`${n} subtitle file(s) saved.`);
      }
      await sidecars(jb, nm.stem, outs[0].path);
      return { outName: first.path || outs[0].path, size, downloadId: first.downloadId, via, notes, duration: Math.round(r.video.duration) || 0, partial, checked: checkedAs };
    }

    // Keep reading the live playlist and adding what is new until the user presses Stop.
    async function record(jb, j, report, resolve, first, vsegs, asegs, part, disk) {
      const id = (x) => U.stripTokens(x.url) + (x.range ? "@" + x.range.start : "");
      const seenV = new Set(first.video.segments.map(id)), seenA = new Set(((first.audio || {}).segments || []).map(id));
      const every = Math.max(2000, Math.min(10000, ((vsegs[0] && vsegs[0].dur) || 4) * 1000));
      let seconds = vsegs.reduce((n, x) => n + (x.dur || 0), 0), fails = 0, why = "";
      const note = () => report(0, 0, 0, "recording " + W.shortTime(seconds) + " — press Stop to save");
      while (!why) {
        note();
        for (let t = 0; t < every && !j.stop && !j.signal.cancelled; t += 250) await sleep(250);
        if (j.signal.cancelled) throw cancelled();
        if (j.stop) { why = "stopped by you"; break; }
        try {
          const next = await resolve(jb, j);
          fails = 0;
          const addV = next.video.segments.filter((x) => !seenV.has(id(x)));
          const addA = next.audio ? next.audio.segments.filter((x) => !seenA.has(id(x))) : [];
          if (addV.concat(addA).some((x) => U.leaksInward(x.url, jb.pageUrl))) throw new EngineError("refused: the stream names pieces on this computer or local network", "REFUSED");
          for (const x of addV) { seenV.add(id(x)); vsegs.push(x); part.v.push(null); seconds += x.dur || 0; }
          for (const x of addA) { seenA.add(id(x)); asegs.push(x); part.a.push(null); }
          try {
            if (addV.length) await fetchAll(vsegs, part.v, (i, b) => disk.put("v" + i, b), j, note, "recording", !!first.video.init);
            if (addA.length) await fetchAll(asegs, part.a, (i, b) => disk.put("a" + i, b), j, note, "recording", !!(first.audio && first.audio.init));
          } catch (e) {
            if (e.code === "CANCELLED") throw e;
            // everything after a missing piece would be thrown away: stop and save what is whole
            log(j, "record piece: " + e.message);
            why = "a piece of the broadcast could not be fetched, so recording stopped early";
            continue;
          }
          if (!next.video.live) why = "the broadcast ended";
          if (vsegs.length > 18000) why = "the length limit was reached";
        } catch (e) {
          if (e.code === "CANCELLED") throw e;
          if (e.code === "REFUSED" || e.code === "ENCRYPTED") throw e;
          log(j, "record: " + e.message);
          if (++fails >= 5) why = "the stream stopped answering";
        }
      }
      // keep only the unbroken run from the start
      for (const [segs, data] of [[vsegs, part.v], [asegs, part.a]]) {
        const at = data.findIndex((b) => !b);
        if (at >= 0) { segs.length = at; data.length = at; }
      }
      return `Live recording: ${W.shortTime(vsegs.reduce((n, x) => n + (x.dur || 0), 0))} saved (${why}).`;
    }
    function finish(jobId) { const j = jobs.get(jobId); if (j) j.stop = true; return !!j; }

    // title, author and cover for a saved MP3 (podcast episodes)
    async function tagged(blob, jb, notes) {
      const head = new Uint8Array(await blob.slice(0, 3).arrayBuffer());
      if (String.fromCharCode(...head) === "ID3") { notes.push("The file already has its own title and cover; they were kept."); return blob; }
      let cover = null;
      const url = jb.tags.cover;
      if (U.isHttp(url) && !U.leaksInward(url, jb.pageUrl)) {
        try {
          const r = await fetch(url, { credentials: "omit", signal: AbortSignal.timeout(15000) });
          if (r.ok && +r.headers.get("content-length") > 0 && +r.headers.get("content-length") < 2_000_000) cover = { type: (r.headers.get("content-type") || "").split(";")[0], data: new Uint8Array(await r.arrayBuffer()) };
        } catch {}
      }
      const tag = W.id3({ ...jb.tags, cover });
      return tag.length ? new Blob([tag, blob], { type: "audio/mpeg" }) : blob;
    }

    async function downloadSubs(subs, stem, j, pageUrl, notes) {
      j = j || job(U.newId("s"));
      const s = settings();
      let n = 0;
      const used = new Set();
      if ((subs || []).length > 6 && notes) notes.push(`Only the first 6 of ${subs.length} subtitle tracks were saved.`);
      for (const sub of (subs || []).slice(0, 6)) {
        try {
          const t = await fetchText(sub.url, j, pageUrl, false);
          let vtt = "";
          const p = H.parsePlaylist(t.text, t.finalUrl);
          if (p && p.kind === "media") {
            if (p.encrypted) continue;
            const list = p.segments.slice(0, 5000);
            const chunks = new Array(list.length);
            const get = (u) => fetchText(u, j, pageUrl, false).catch(() => fetchText(u, j, pageUrl, false));
            for (let i = 0; i < list.length && !j.signal.cancelled; i += 6) {
              await Promise.all(list.slice(i, i + 6).map(async (seg, k) => {
                try { chunks[i + k] = (await get(seg.url)).text; } catch {}
              }));
            }
            if (j.signal.cancelled) break;
            const missing = list.length - chunks.filter((c) => c !== undefined).length;
            if (missing && notes) notes.push(`Subtitles (${sub.lang || sub.name || "?"}): ${missing} of ${list.length} pieces could not be read.`);
            vtt = H.mergeVtt(chunks.filter((c) => c !== undefined));
          } else if (/-->/.test(t.text)) vtt = H.mergeVtt([dotTimes(t.text)]);
          if (!vtt) continue;
          let lang = U.safeName(sub.lang || sub.name || "subs", 20).replace(/\s+/g, "_");
          while (used.has(lang)) lang += "_";
          used.add(lang);
          const out = W.convertSubs(vtt, s.subFormat);
          await saveBlob(new Blob([out.text], { type: out.type }), U.savePath(s.saveFolder, stem + "." + lang, out.ext));
          n++;
        } catch (e) {
          log(j, "subs " + (sub.lang || "") + ": " + e.message);
          if (notes) notes.push(`Subtitles (${sub.lang || sub.name || "?"}) were not saved: ${e.message}`);
        }
      }
      return n;
    }
    // one subtitle list or file as merged WebVTT text ("" = unreadable or encrypted)
    async function subsText(url, pageUrl) {
      const j = job(U.newId("s"));
      const t = await fetchText(url, j, pageUrl, false);
      const p = H.parsePlaylist(t.text, t.finalUrl);
      if (!p) return /-->/.test(t.text) ? H.mergeVtt([dotTimes(t.text)]) : "";
      if (p.kind !== "media" || p.encrypted) return "";
      const list = p.segments.slice(0, 5000), chunks = new Array(list.length);
      if (list.some((x) => U.leaksInward(x.url, pageUrl))) return "";
      for (let i = 0; i < list.length; i += 6) await Promise.all(list.slice(i, i + 6).map(async (seg, k) => { try { chunks[i + k] = (await fetchText(seg.url, j, pageUrl, false)).text; } catch {} }));
      return H.mergeVtt(chunks.filter((c) => c !== undefined));
    }
    // SRT writes 00:00:01,500 where WebVTT wants a dot: timing lines only, never the words
    function dotTimes(text) {
      return String(text).replace(/^.*-->.*$/gm, (line) => line.replace(/(\d\d),(\d\d\d)/g, "$1.$2"));
    }
    async function sidecars(jb, stem, path) {
      const s = settings();
      if (!s.saveMeta) return;
      if (path) {
        // name.ext.json beside the file
        const info = { title: jb.filename || stem, source: U.stripTokens(jb.mediaUrl), page: U.stripTokens(jb.pageUrl || ""), quality: jb.qualityLabel || "", saved: new Date().toISOString(), licence: "not declared" };
        try { await saveBlob(new Blob([JSON.stringify(info, null, 2)], { type: "application/json" }), path + ".json"); } catch {}
      }
      const nfo = [
        "title: " + (jb.filename || stem), "source: " + U.stripTokens(jb.mediaUrl), "page: " + U.stripTokens(jb.pageUrl || ""),
        "quality: " + (jb.qualityLabel || ""), "saved: " + new Date().toISOString()
      ].map((line) => line.replace(/[\u0000-\u001f\u007f]+/g, " ")).join("\n"); // one field per line, whatever the page sent
      try { await saveBlob(new Blob([nfo], { type: "text/plain" }), U.savePath(s.saveFolder, stem, "nfo")); } catch {}
      if (U.isHttp(jb.poster) && !U.leaksInward(jb.poster, jb.pageUrl)) {
        const ext = (U.pathExt(jb.poster).replace("jpeg", "jpg").match(/^(jpg|png|webp|gif|avif)$/) || ["jpg"])[0];
        try {
          const to = U.savePath(s.saveFolder, stem + "-poster", ext);
          const dir = await folderFor(to);
          const r = dir ? await fetch(jb.poster, { credentials: "omit" }).catch(() => null) : null;
          if (r && r.ok) await intoFolder(dir, to, await r.blob());
          else await chrome.downloads.download({ url: jb.poster, filename: to, conflictAction: "uniquify", saveAs: false });
        } catch {}
      }
    }

    // ---------- progressive / any file ----------
    // The same file asked for by the extension itself, past the browser cache. null = not usable
    // (error, web page, unknown or very large size), so keep waiting for the browser's downloader.
    // stream: written straight to disk, so any length will do
    async function openDirect(url, j, stream) {
      const ctl = new AbortController();
      j.signal.aborts.add(ctl);
      try {
        const r = await fetch(url, { cache: "no-store", credentials: "include", signal: ctl.signal });
        const len = +r.headers.get("content-length") || 0;
        if (r.status === 200 && r.body && (stream || (len > 0 && len <= 1_500_000_000)) && !/text\/html|application\/xhtml/i.test(r.headers.get("content-type") || "")) return { r, ctl, len };
      } catch {}
      ctl.abort();
      j.signal.aborts.delete(ctl);
      return null;
    }
    async function readDirect(got, j, report) {
      const parts = [];
      let bytes = 0, timer = 0;
      const alive = () => { clearTimeout(timer); timer = setTimeout(() => got.ctl.abort(), STALL_MS); };
      try {
        const reader = got.r.body.getReader();
        for (alive(); ;) {
          const { done, value } = await reader.read();
          if (done) break;
          parts.push(value); bytes += value.length; alive();
          report(bytes, got.len, bytes, "downloading");
        }
      } catch {
        if (j.signal.cancelled) throw cancelled();
        throw new EngineError("the connection stopped part-way. Try again.", "DOWNLOAD_FAILED");
      } finally { clearTimeout(timer); j.signal.aborts.delete(got.ctl); }
      if (j.signal.cancelled) throw cancelled();
      return new Blob(parts, { type: got.r.headers.get("content-type") || "application/octet-stream" });
    }

    // the response as something the folder can write, with progress and a stall guard
    function sourceOf(got, j, report) {
      const reader = got.r.body.getReader();
      let bytes = 0, timer = 0;
      const alive = () => { clearTimeout(timer); timer = setTimeout(() => got.ctl.abort(), STALL_MS); };
      const src = {
        broken: false,
        getReader: () => ({
          async read() {
            alive();
            let x;
            try { x = await reader.read(); } catch (e) { src.broken = true; throw e; }
            if (!x.done) { bytes += x.value.length; report(bytes, got.len, bytes, "downloading"); }
            return x;
          },
          cancel() { got.ctl.abort(); }
        }),
        stop() { clearTimeout(timer); j.signal.aborts.delete(got.ctl); }
      };
      return src;
    }

    // a download nobody wants any more: stop it, and delete the file if it already arrived
    async function discard(id) {
      try { await chrome.downloads.cancel(id); } catch {}
      try { await chrome.downloads.removeFile(id); } catch {}
      try { await chrome.downloads.erase({ id }); } catch {}
    }
    // A short look at what an address really returns, before anything is saved.
    async function peek(url, j) {
      const ctl = new AbortController();
      j.signal.aborts.add(ctl);
      const timer = setTimeout(() => ctl.abort(), 8000);
      try {
        const r = await fetch(url, { headers: { Range: "bytes=0-511" }, credentials: "include", cache: "no-store", signal: ctl.signal });
        let head = new Uint8Array(0);
        if (r.body) {
          const { value } = await r.body.getReader().read();
          if (value) head = value.subarray(0, 512);
        }
        return { status: r.status, type: (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase(), head };
      } catch { return null; } // unreachable for us: let the browser's downloader try
      finally { clearTimeout(timer); ctl.abort(); j.signal.aborts.delete(ctl); }
    }
    const webPage = () => new EngineError("The server sent a web page instead of the media (expired link, login or error page). Nothing was saved.", "HTML");
    function checkPeek(got, jb) {
      if (!got) return;
      if (jb.type !== "file" && got.status >= 200 && got.status < 300 && ((got.head[0] === 0x4d && got.head[1] === 0x5a) || /x-msdownload|x-msdos|x-dosexec|x-sh\b|javascript|x-msi/.test(got.type))) {
        throw new EngineError("The server sent a program or script, not media. Nothing was saved.", "PROGRAM");
      }
      if (got.status === 404 || got.status === 410) throw new EngineError(`The server says this file does not exist (HTTP ${got.status}). The link may have expired: Rescan the page.`, "HTTP");
      if (got.status < 200 || got.status > 299) return;
      const text = String.fromCharCode(...got.head.subarray(0, 200)).replace(/^ï»¿/, "").trim().toLowerCase();
      if (/text\/html|application\/xhtml/.test(got.type) && jb.type !== "file" && (!text || text[0] === "<")) throw webPage();
      const box = String.fromCharCode(...got.head.subarray(4, 8));
      if (jb.type !== "file" && (box === "styp" || box === "moof")) throw new EngineError("This is one piece of a stream, not a whole video, so it would not play. Use the stream (HLS or DASH) card for this page instead. Nothing was saved.", "PIECE");
    }

    // chrome.downloads.download() can stay silent for good (seen when the page's player holds the
    // same file). After a while try the other route; a late browser download is cancelled.
    function startDownload(opts, j, report, otherRoute) {
      return new Promise((resolve, reject) => {
        const began = Date.now();
        let over = false, tried = false;
        const end = (fn, v) => { over = true; clearInterval(tick); fn(v); };
        const tick = setInterval(() => {
          const waited = Date.now() - began;
          if (j.signal.cancelled) end(reject, cancelled());
          else if (waited > START_LIMIT_MS) end(reject, new EngineError("The download never started. If a player on the page is loading this file, reload the page, do not press Play, and try again.", "DOWNLOAD_FAILED"));
          else if (waited > 6000) report(0, 1, 0, "waiting for the download to start");
          if (!over && !tried && otherRoute && waited > FALLBACK_MS) {
            tried = true;
            otherRoute().then((got) => { if (got) { if (over) got.ctl.abort(); else end(resolve, { got }); } });
          }
        }, 500);
        chrome.downloads.download(opts).then(
          (id) => { if (over) discard(id); else end(resolve, { id }); },
          (e) => { if (!over) end(reject, e); });
      });
    }

    async function downloadDirect(jb, j, report) {
      if (U.leaksInward(jb.mediaUrl, jb.pageUrl)) throw new EngineError("refused: a public page pointed at an address on this computer or local network", "REFUSED");
      const arm = await bg({ kind: "dnr-arm", jobId: jb.jobId, urls: [jb.mediaUrl], pageUrl: jb.pageUrl });
      j.armed = arm.ok ? (arm.headers || []).join(",") : "failed";
      log(j, "header rules " + (arm.ok ? "armed" : "failed: " + arm.error));
      report(0, 1, 0, "checking the link");
      const got = jb.type === "file" && U.pathExt(jb.mediaUrl) ? null : await peek(jb.mediaUrl, j);
      if (j.signal.cancelled) throw cancelled();
      checkPeek(got, jb);
      const ext = jb.type === "file" ? (U.pathExt(jb.mediaUrl) || "") : U.extFor(jb.mediaUrl, jb.type, got && got.status < 300 ? got.type : "");
      const nm = names(jb, ext);
      const warn = got && got.status < 300 && got.head.length > 12 ? W.nameMismatch(ext, got.head) : "";
      // MP3 with a title and cover to write: FetchAll reads the file itself
      if (jb.tags && ext === "mp3") {
        const own = await openDirect(jb.mediaUrl, j);
        if (own) {
          const notes = warn ? [warn] : [];
          const blob = await tagged(await readDirect(own, j, report), jb, notes);
          const sv = await saveBlob(blob, nm.path(ext), j.signal);
          await sidecars(jb, nm.stem, nm.path(ext));
          return { outName: sv.path || nm.path(ext), size: sv.size, downloadId: sv.downloadId, via: "direct, tagged", notes };
        }
      }
      // into the chosen folder: FetchAll reads the file itself and writes it as it arrives
      const dir = ext ? await folderFor(nm.path(ext), j.signal) : null;
      if (dir) {
        const own = await openDirect(jb.mediaUrl, j, true);
        if (j.signal.cancelled) throw cancelled();
        if (own) {
          const src = sourceOf(own, j, report);
          let sv = null;
          try { sv = await intoFolder(dir, nm.path(ext), src, j.signal); }
          catch (e) {
            own.ctl.abort();
            if (j.signal.cancelled) throw cancelled();
            if (src.broken) throw new EngineError("the connection stopped part-way. Try again.", "DOWNLOAD_FAILED");
            folderTrouble = String((e && e.message) || e).slice(0, 120);
          } finally { src.stop(); }
          if (sv) {
            await sidecars(jb, nm.stem, nm.path(ext));
            const notes = warn ? [warn] : [];
            const known = own.len > 0 && !own.r.headers.get("content-encoding");
            const short = known && sv.size < own.len;
            if (short) notes.push("Check: the file is shorter than the server said. Treat it as partial.");
            return { outName: sv.path, size: sv.size, downloadId: null, via: "direct, into your folder", notes, partial: short, checked: known && !short ? "Checked: the size matches what the server said." : "" };
          }
        } else folderTrouble = "the server would not hand the file to FetchAll";
      }
      const opts = { url: jb.mediaUrl, conflictAction: clash(), saveAs: false };
      if (ext) opts.filename = nm.path(ext);
      report(0, 1, 0, "starting browser download");
      const started = await startDownload(opts, j, report, ext ? () => openDirect(jb.mediaUrl, j) : null);
      if (started.got) {
        log(j, "browser download did not start; fetching in the extension");
        const sv = await saveBlob(await readDirect(started.got, j, report), nm.path(ext), j.signal);
        await sidecars(jb, nm.stem, nm.path(ext));
        return { outName: sv.path || nm.path(ext), size: sv.size, downloadId: sv.downloadId, via: "direct, fetched by the extension", notes: warn ? [warn] : [] };
      }
      const id = started.id;
      log(j, "browser download " + id);
      if (jb.onDownloadId) jb.onDownloadId(id);
      let htmlChecked = false;
      const st = await waitDownload(id, j.signal, (it) => {
        report(it.bytesReceived || 0, it.totalBytes > 0 ? it.totalBytes : 0, it.bytesReceived || 0, "downloading");
        if (!htmlChecked && it.mime) {
          htmlChecked = true;
          const binary = jb.type !== "file" || /^(pdf|zip|rar|7z|gz|tar|docx?|xlsx?|pptx?|epub|exe|msi|apk|dmg|iso|jpe?g|png|gif|webp|mp3|mp4)$/i.test(ext);
          if (/^text\/html|application\/xhtml/i.test(it.mime) && binary) {
            j.htmlPage = true;
            discard(id);
          }
        }
      });
      if (j.htmlPage) {
        await discard(id); // a small page may have finished before the check
        throw webPage();
      }
      if (st.state === "cancelled") throw cancelled();
      if (st.state !== "complete") throw new EngineError("download " + String(st.error).toLowerCase().replace(/_/g, " "), "DOWNLOAD_FAILED");
      await sidecars(jb, nm.stem, ext ? nm.path(ext) : "");
      const notes = warn ? [warn] : [];
      const mime = String(st.item.mime || "");
      if (/x-msdownload|x-msdos-program|x-dosexec|x-msi/.test(mime) && ext && !W.PROGRAM_EXT.test(ext)) notes.push("Warning: the server says this is a program although it is named ." + ext + ". Do not open it.");
      const size = st.item.fileSize || st.item.bytesReceived || 0;
      const short = st.item.totalBytes > 0 && size > 0 && size < st.item.totalBytes;
      if (short) notes.push("Check: the file is shorter than the server said. Treat it as partial.");
      return { outName: st.item.filename, size, downloadId: id, via: "direct", notes, partial: short, checked: !short && st.item.totalBytes > 0 ? "Checked: the size matches what the server said." : "" };
    }
    async function downloadBlobUrl(jb, j, report) {
      const fid = Number.isInteger(jb.frameId) ? jb.frameId : 0;
      const parts = [];
      let off = 0, size = 1, type = "";
      while (off < size) {
        if (j.signal.cancelled) throw cancelled();
        const r = await toFrame(fid, { kind: "blob-read", url: jb.mediaUrl, offset: off, length: 8_000_000 });
        if (!r || !r.ok) throw new EngineError((r && r.error) || "the page no longer has this blob", "BLOB");
        size = r.size; type = r.type;
        const b = U.b64ToBytes(r.b64);
        if (!b.length) break;
        parts.push(b); off += b.length;
        report(off, size, off, "reading from page");
      }
      // an empty or generic type says little: WebM announces itself in its first bytes
      const webm = /webm/.test(type) || (parts[0] && parts[0][0] === 0x1a && parts[0][1] === 0x45 && parts[0][2] === 0xdf && parts[0][3] === 0xa3);
      const ext = webm ? "webm" : /^audio\//.test(type) ? U.extFor("", "audio", type) : "mp4";
      const sv = await saveBlob(new Blob(parts, { type: type || "video/mp4" }), names(jb, ext).path(ext), j.signal);
      return { outName: sv.path, size: sv.size, downloadId: sv.downloadId, via: "page blob", notes: [] };
    }

    // ---------- public: one download ----------
    // jb: {jobId?, type, mediaUrl, masterUrl?, audioUrl?, pageUrl, filename, frameId?, poster?, qualityLabel?, host?, subs?}
    // opts: {onProgress({done,total,bytes,note,pct}), onDownloadId(id)}
    async function download(jbIn, opts) {
      folderTrouble = "";
      const res = await run(jbIn, opts);
      const F = root.FA.folder, dir = F && res && res.via !== "skipped" && Number.isInteger(res.downloadId) ? await F.state().catch(() => null) : null;
      if (dir && dir.access !== "none") {
        const why = dir.access !== "granted" ? "the folder needs your permission again (Settings)" : folderTrouble || "this kind of file goes through the browser";
        res.notes = (res.notes || []).concat(`Saved by the browser, not into "${dir.name}": ${why}.`);
      }
      return res;
    }
    async function run(jbIn, opts) {
      const jb = { ...jbIn, jobId: jbIn.jobId || U.newId("j") };
      const j = job(jb.jobId);
      j.signal.cancelled = false;
      j.stop = false;
      // a retry reuses the job: forget what the last attempt learned
      j.page = jb.pageUrl || "";
      j.htmlPage = false; j.refused = false; j.noMaster = false; j.mode = "ext"; j.frameId = null; j.armed = ""; j.log = [];
      if (Number.isInteger(jb.frameId)) j.frameId = jb.frameId;
      jb.onDownloadId = opts && opts.onDownloadId;
      const report = (done, total, bytes, note) => {
        try { opts && opts.onProgress && opts.onProgress({ done, total, bytes, note, pct: total ? Math.min(100, Math.round((done / total) * 100)) : 0 }); } catch {}
      };
      log(j, "start " + jb.type + " " + jb.mediaUrl);
      try {
        const url = jb.mediaUrl || "";
        if (url.startsWith("blob:")) return await downloadBlobUrl(jb, j, report);
        if (!U.isHttp(url)) throw new EngineError("not a web address", "BAD_URL");
        // a recording or a chosen part is never "the same file" as an earlier one
        if (settings().conflict === "skip" && !jb.record && !jb.from && !jb.to) {
          const old = await alreadyThere(names(jb, "").stem, jb.type);
          if (old) return { outName: old.filename, size: old.fileSize || 0, downloadId: old.id, via: "skipped", notes: ["Skipped: a file of this name is already in your downloads (Settings, \"If a file of that name exists\")."], skipped: true };
        }
        const type = jb.type === "hls" || /\.m3u8(\?|#|$)/i.test(url) ? "hls" : jb.type === "dash" || /\.mpd(\?|#|$)/i.test(url) ? "dash" : jb.type;
        if (type === "dash") return await downloadHls(Object.assign(jb, { dash: true }), j, report);
        if (type === "hls") return await downloadHls(jb, j, report);
        return await downloadDirect(jb, j, report);
      } catch (e) {
        const err = e instanceof EngineError ? e : new EngineError(String(e && e.message || e), "FAILED");
        j.refused = err.code === "ENCRYPTED";
        if (err.code === "CANCELLED") { dropPartial(jb.mediaUrl); if (j.store) await j.store.remove(); } // cancelled on purpose
        // a command would undo a refusal (local address, program) or cannot help (web page, DRM)
        if (/^(ENCRYPTED|CANCELLED|REFUSED|HTML|PROGRAM)$/.test(err.code)) delete err.ffmpeg;
        else if (!err.ffmpeg && U.isHttp(jb.mediaUrl)) err.ffmpeg = ffmpeg(jb);
        err.diag = diag(jb.jobId, jb);
        log(j, "error " + err.code + " " + err.message);
        throw err;
      } finally {
        // keep pieces for a later resume, but nothing from refused media or empty attempts
        if (j.store) { const p = partials.get(j.key); if (j.refused || (p && !p.v.some(Boolean) && !p.a.some(Boolean))) await j.store.remove(); else j.store.close(); j.store = null; }
        await bg({ kind: "dnr-release", jobId: jb.jobId });
      }
    }
    function cancel(jobId) {
      const j = jobs.get(jobId);
      if (!j) return false;
      j.signal.cancelled = true;
      for (const c of j.signal.aborts) { try { c.abort(); } catch {} }
      return true;
    }
    function ffmpeg(jb, scale720) {
      const page = (ctx.page && ctx.page()) || {};
      return U.ffmpegCommand({
        url: jb.mediaUrl, audioUrl: jb.audioUrl || "", referer: jb.pageUrl || page.url || "",
        outName: U.safeName(U.stripMediaExt(jb.filename || "video")) + (scale720 ? "-720p" : "") + ".mp4", scale720
      });
    }
    function diag(jobId, jb) {
      const j = jobs.get(jobId);
      return [
        "FetchAll " + chrome.runtime.getManifest().version,
        "url: " + (jb ? jb.mediaUrl : ""),
        "type: " + (jb ? jb.type : ""),
        "fetch mode: " + (j ? j.mode : "?") + (j && Number.isInteger(j.frameId) ? " frame " + j.frameId : ""),
        "replayed headers: " + (j ? j.armed || "none" : "?"),
        "log:"
      ].concat(j ? j.log : []).join("\n").replace(/(https?:\/\/[^\s?#]+)[?#]\S*/g, "$1?[removed]"); // people paste this: no tokens
    }

    const piecesOf = (p) => [...new Set((p.init ? [p.init.url] : []).concat((p.segments || []).map((s) => s.url)))].slice(0, 1500);
    // ---------- what a stream really weighs ----------
    // The declared bitrate is often a peak, several times the average. A few
    // pieces are asked for their size instead (headers only).
    async function sizeOf(url) {
      for (const opts of [{ method: "HEAD" }, { headers: { Range: "bytes=0-0" } }]) {
        const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 6000);
        try {
          const r = await fetch(url, { ...opts, credentials: "omit", cache: "no-store", signal: ctl.signal });
          const total = /\/(\d+)$/.exec(r.headers.get("content-range") || "");
          const n = total ? +total[1] : r.headers.get("content-encoding") ? 0 : +r.headers.get("content-length") || 0;
          if (r.ok && n > 188 && !/text\/html/i.test(r.headers.get("content-type") || "")) return n;
        } catch {} finally { clearTimeout(timer); ctl.abort(); }
      }
      return 0;
    }
    // j: when given, pieces may be fetched in full if their size cannot be asked for
    async function bytesPerSecond(m, pageUrl, j) {
      const segs = (m && m.kind === "media" && !m.live && m.segments) || [];
      if (!segs.length) return 0;
      const rate = (list, sizes) => {
        let bytes = 0, secs = 0;
        list.forEach((s, i) => { if (sizes[i] && s.dur > 0) { bytes += sizes[i]; secs += s.dur; } });
        return secs ? bytes / secs : 0;
      };
      // byte ranges state their own sizes
      if (segs.every((s) => s.range)) return rate(segs, segs.map((s) => s.range.end - s.range.start + 1));
      const spread = (n) => Array.from({ length: n }, (_, i) => segs[Math.floor(((i + 0.5) * segs.length) / n)]).filter((s) => !s.range && !U.leaksInward(s.url, pageUrl));
      const picks = spread(segs.length <= 10 ? segs.length : 6); // a short stream is simply added up
      if (!picks.length) return 0;
      const jobId = U.newId("size");
      await bg({ kind: "dnr-arm", jobId, urls: picks.map((s) => s.url), pageUrl });
      try {
        const asked = await Promise.all(picks.map((s) => sizeOf(s.url)));
        // most pieces answered: good enough
        if (asked.filter(Boolean).length * 2 > picks.length) return rate(picks, asked);
        if (!j) return 0;
        // The server does not say (or only answers the page): fetch a few pieces the
        // way a download would, and count what arrives.
        const some = spread(Math.min(3, segs.length));
        await bg({ kind: "dnr-arm", jobId, urls: some.map((s) => s.url), pageUrl });
        const got = [];
        for (const s of some) got.push(await pieceBytes(s, j, pageUrl).catch((e) => { log(j, "piece not measured: " + e.message); return 0; }));
        return rate(some, got);
      } finally { await bg({ kind: "dnr-release", jobId }); }
    }
    async function pieceBytes(seg, j, pageUrl) {
      j.page = j.page || pageUrl;
      const clean = (b) => { const t = M.trimPiece(b); if (M.badPiece(t, false) && M.badPiece(t, true)) throw new Error("not a piece of video"); return t.length; };
      try { return clean(await atSite(seg.url, () => (j.mode === "page" ? fetchPage(seg, j) : fetchExt(seg, j)))); }
      catch (e) {
        if (j.mode === "page" || (e.code !== "FORBIDDEN" && e.code !== "NETWORK")) throw e;
        return clean(await choosePageFrame(seg, j));
      }
    }
    // ---------- public: adds .bytes to each quality of a probed stream ----------
    async function weigh(p, pageUrl, frameId) {
      if (!p || !p.ok || p.kind === "dash" || p.live || p.encrypted || !p.duration || !p.variants.length) return false;
      const j = job("size:" + p.variants[0].url);
      j.auto = true;
      if (Number.isInteger(frameId)) j.frameId = frameId;
      const media = async (url) => H.parsePlaylist((await fetchText(url, j, pageUrl, true)).text, url);
      const sounds = new Map(); // a sound track shared by several qualities is measured once
      const soundRate = (v) => {
        const a = p.kind === "master" && H.pickAudio(p, v);
        if (!a || !a.url) return 0;
        if (!sounds.has(a.url)) sounds.set(a.url, media(a.url).then((m) => bytesPerSecond(m, pageUrl)));
        return sounds.get(a.url);
      };
      const todo = p.variants.slice(0, 8);
      let any = false;
      const measure = async (v, full) => {
        try {
          const perSecond = await bytesPerSecond(await media(v.url), pageUrl, full ? j : null);
          if (perSecond) { v.bytes = Math.round((perSecond + (await soundRate(v))) * p.duration); any = true; }
        } catch (e) { log(j, "size not measured: " + e.message); }
      };
      for (let i = 0; i < todo.length; i += 3) await Promise.all(todo.slice(i, i + 3).map((v) => measure(v, false)));
      if (!any) {
        // headers told nothing: weigh one quality for real, scale the others from it
        const ref = todo.find((v) => !v.audioOnly) || todo[0];
        await measure(ref, true);
        for (const v of todo) if (v !== ref && ref.bytes && ref.bw > 0 && v.bw > 0) v.bytes = Math.round((ref.bytes * v.bw) / ref.bw);
      }
      return any;
    }

    // ---------- public: probe a URL for the card UI ----------
    async function probe(url, pageUrl, frameId, type) {
      const j = job("probe:" + url);
      j.auto = true;
      if (Number.isInteger(frameId)) j.frameId = frameId;
      try {
        if (type === "dash") {
          const x = await fetchText(url, j, pageUrl, "mpd");
          const m = D.parseMpd(x.text, x.finalUrl);
          if (!m) return { ok: false, error: "not a DASH manifest" };
          const heights = [...new Set(m.video.map((v) => v.h).filter(Boolean))].sort((a, b) => b - a);
          const pieces = [].concat(...m.video.concat(m.audio).map((x) => piecesOf(x).slice(0, 200)), (m.subs || []).map((x) => x.url));
          await bg({ kind: "link-variants", masterUrl: url, variantUrls: m.files, pieceUrls: pieces, duration: Math.round(m.duration), height: heights[0] || 0 });
          return { ok: true, kind: "dash", variants: [], heights, audio: m.video.length ? m.audio : [], encrypted: m.encrypted, duration: m.duration, live: m.live, subs: m.subs };
        }
        const t = await fetchText(url, j, pageUrl, true);
        const p = H.parsePlaylist(t.text, t.finalUrl);
        if (p.kind === "master") {
          let duration = 0, live = false, pieces = [];
          if (p.variants[0]) {
            try { const m = H.parsePlaylist((await fetchText(p.variants[0].url, j, pageUrl, true)).text, p.variants[0].url); if (m && m.kind === "media") { duration = m.duration; live = m.live; pieces = piecesOf(m); } } catch {}
          }
          await bg({ kind: "link-variants", masterUrl: url, variantUrls: p.variants.concat(p.audio, p.subs).map((v) => v.url), pieceUrls: pieces, duration: Math.round(duration), height: p.variants[0] ? p.variants[0].h : 0 });
          return { ok: true, kind: "master", variants: p.variants, audio: p.audio, subs: p.subs, encrypted: p.encrypted, duration, live };
        }
        // files this playlist is made of must not be listed as videos of their own
        await bg({ kind: "link-variants", masterUrl: url, variantUrls: [], pieceUrls: piecesOf(p), duration: Math.round(p.duration) });
        return { ok: true, kind: "media", variants: [{ url: t.finalUrl, h: 0, w: 0, bw: 0, label: "best", audioOnly: false }], audio: [], subs: [], encrypted: p.encrypted, duration: p.duration, live: p.live, init: !!p.init };
      } catch (e) { return { ok: false, error: e.message, code: e.code }; }
    }

    // ---------- public: queue runner ----------
    const batch = { running: false, paused: false, cancelled: false, done: 0, failed: 0, total: 0, active: new Map(), wants: [], tried: new Set(), started: 0, now: new Map() };
    function itemToJob(it) {
      return {
        jobId: "q:" + it.id, queueId: it.id, type: it.type, mediaUrl: it.mediaUrl, masterUrl: it.masterUrl || (it.url !== it.mediaUrl ? it.url : ""),
        audioUrl: it.audioUrl || "", pageUrl: it.pageUrl, filename: it.filename, frameId: it.frameId, poster: it.poster,
        qualityLabel: it.qualityLabel, host: it.host, ...pickOf(it)
      };
    }
    async function runOne(it, onEvent) {
      const jb = itemToJob(it);
      batch.active.set(it.id, jb.jobId);
      let last = 0;
      let seen = 0;
      const progress = (p) => {
        if (p.bytes > seen) { batch.bytes += p.bytes - seen; seen = p.bytes; }
        batch.now.set(it.id, p.pct || 0);
        onEvent && onEvent({ type: "progress", id: it.id, progress: p });
        const now = Date.now();
        if (now - last > 700) { last = now; bg({ kind: "queue-progress", id: it.id, progress: p }); }
      };
      try {
        let res = null;
        for (let attempt = 0; !res; attempt++) {
          try { res = await download(jb, { onProgress: progress, onDownloadId: (downloadId) => bg({ kind: "queue-progress", id: it.id, downloadId, progress: { done: 0, total: 0, note: "downloading" } }) }); }
          catch (e) {
            if (e.code === "CANCELLED" || attempt >= retryWaits.length || batch.cancelled || !W.retryLater(e.code, e.message)) throw e;
            const j = job(jb.jobId);
            let left = retryWaits[attempt];
            // wait, and longer if the computer is offline
            while (left > 0 || (typeof navigator !== "undefined" && navigator.onLine === false)) {
              if (j.signal.cancelled || batch.cancelled) throw cancelled();
              progress({ done: 0, total: 0, note: left > 0 ? `connection problem, trying again in ${Math.ceil(left / 1000)} s` : "offline, waiting for the connection" });
              await sleep(500);
              left -= 500;
            }
          }
        }
        await bg({ kind: "queue-finish", id: it.id, ok: true, result: res, downloadId: res.downloadId });
        batch.done++;
        onEvent && onEvent({ type: "done", id: it.id, result: res });
      } catch (e) {
        if (e.code === "CANCELLED") await bg({ kind: "queue-finish", id: it.id, cancelled: true });
        else { batch.failed++; await bg({ kind: "queue-finish", id: it.id, ok: false, error: e.message }); }
        onEvent && onEvent({ type: e.code === "CANCELLED" ? "cancelled" : "error", id: it.id, error: e });
      } finally { batch.active.delete(it.id); batch.now.delete(it.id); }
    }
    // ids: only these; autostartOnly: items the context menu queued for this tab.
    // While a batch runs, further requests join it; each item is tried once per request.
    async function runQueue(opts) {
      opts = opts || {};
      const want = { ids: opts.ids || null, autostartOnly: !!opts.autostartOnly, includeErrors: !!opts.includeErrors };
      // asking again for an item that already failed means "try it again"
      for (const id of want.ids || []) batch.tried.delete(id);
      if (batch.running) {
        batch.wants.push(want);
        if (want.ids) batch.total += want.ids.length;
        return { ok: true, joined: true, done: 0, failed: 0 };
      }
      const s = settings();
      Object.assign(batch, { running: true, paused: false, cancelled: false, done: 0, failed: 0, total: want.ids ? want.ids.length : 0, bytes: 0, wants: [want], tried: new Set(), started: Date.now(), now: new Map() });
      const conc = s.batchMode === "par" ? s.batchConc : 1;
      const onEvent = opts.onEvent;
      onEvent && onEvent({ type: "batch-start" });
      async function next() {
        for (const w of batch.wants.slice()) {
          const c = await bg({ kind: "queue-claim", ids: w.ids, autostartOnly: w.autostartOnly, includeErrors: w.includeErrors, skip: [...batch.tried], max: 1 });
          const it = c.ok && c.items && c.items[0];
          if (it) { batch.tried.add(it.id); if (!w.ids) batch.total++; return it; }
        }
        return null;
      }
      async function worker() {
        while (!batch.cancelled) {
          while (batch.paused && !batch.cancelled) await sleep(300);
          if (batch.cancelled) return;
          const asked = batch.wants.length;
          const it = await next();
          // a request that joined while we were looking must not be lost
          if (!it) { if (batch.wants.length > asked) continue; return; }
          await runOne(it, onEvent);
        }
      }
      await Promise.all(Array.from({ length: conc }, worker));
      batch.running = false;
      batch.wants = [];
      onEvent && onEvent({ type: "batch-end", done: batch.done, failed: batch.failed, cancelled: batch.cancelled });
      if (batch.done + batch.failed > 1 || (s.notifyDone && batch.done + batch.failed === 1)) {
        try { chrome.notifications.create("fa-batch-" + Date.now(), { type: "basic", iconUrl: "icons/icon48.png", title: "FetchAll batch finished", message: `${batch.done} saved, ${batch.failed} failed${batch.cancelled ? " (cancelled)" : ""}.` }); } catch {}
      }
      return { ok: true, done: batch.done, failed: batch.failed };
    }
    function pauseQueue(p) { batch.paused = p === undefined ? !batch.paused : !!p; return batch.paused; }
    function cancelQueue() {
      batch.cancelled = true;
      for (const jobId of batch.active.values()) cancel(jobId);
    }

    // which stream of a master was picked: kept with the job, the queue and history
    function pickOf(jb) { return { height: jb.height, bandwidth: jb.bandwidth, sepAudio: jb.sepAudio, audioLang: jb.audioLang, audioName: jb.audioName, audioOnly: jb.audioOnly, from: jb.from, to: jb.to, tags: jb.tags, allAudio: jb.allAudio, chaptersUrl: jb.chaptersUrl }; }
    // card downloads (not queued) still land in history
    function say(title, message) {
      try { chrome.notifications.create("fa-one-" + Date.now(), { type: "basic", iconUrl: "icons/icon48.png", title, message: String(message).slice(0, 250) }); } catch {}
    }
    async function downloadAndLog(jb, opts) {
      const began = Date.now();
      // a short download is watched anyway; a long one is worth a message
      const long = () => settings().notifyDone && Date.now() - began > 20000;
      try {
        const res = await download(jb, opts);
        if (long()) say("FetchAll saved a file", String(res.outName).split(/[\\/]/).pop());
        await bg({ kind: "history-add", entry: { ...pickOf(jb), url: jb.mediaUrl, masterUrl: jb.masterUrl, pageUrl: jb.pageUrl, filename: res.outName, type: jb.type, host: jb.host || U.hostOf(jb.pageUrl || jb.mediaUrl), size: res.size, via: res.via, notes: res.notes, status: "done", downloadId: res.downloadId, partial: res.partial } });
        return res;
      } catch (e) {
        if (e.code !== "CANCELLED" && long()) say("FetchAll download failed", e.message);
        if (e.code !== "CANCELLED") await bg({ kind: "history-add", entry: { ...pickOf(jb), url: jb.mediaUrl, masterUrl: jb.masterUrl, pageUrl: jb.pageUrl, filename: jb.filename, type: jb.type, host: jb.host || U.hostOf(jb.pageUrl || jb.mediaUrl), status: "error", error: e.message } });
        throw e;
      }
    }
    function dropPartial(mediaUrl) {
      // the whole address without its tokens: ?id=1 and ?id=2 are different videos
      for (const [k, p] of partials) if (p.url === U.stripTokens(mediaUrl)) partials.delete(k);
    }
    function hasPartial(jb) {
      for (const p of partials.values()) if (p.url === U.stripTokens(jb.mediaUrl)) return { done: p.v.filter(Boolean).length + p.a.filter(Boolean).length, total: p.v.length + p.a.length };
      return null;
    }

    const tune = (o) => { if (o && o.bigBytes >= 0) bigBytes = o.bigBytes; if (o && o.retryWaits) retryWaits = o.retryWaits; };
    return { tune, finish, subsText, download, downloadAndLog, cancel, probe, weigh, ffmpeg, diag, downloadSubs: (subs, stem, pageUrl) => downloadSubs(subs, stem, null, pageUrl), runQueue, pauseQueue, cancelQueue, batch, hasPartial, waitDownload };
  }

  FA.engine = { create, EngineError };
})(globalThis);
