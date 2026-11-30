// FetchAll download engine. Runs in the panel page (extension origin) and has
// no DOM of its own: the UI passes jobs in and gets progress callbacks out.
// Needs lib/util.js, lib/hls.js, lib/mp4.js, lib/dash.js and vendor/mux.min.js loaded first.
// Interface: coord/reports/PKG-1A-interface.md
(function (root) {
  const FA = (root.FA = root.FA || {});
  const U = FA.util, H = FA.hls, M = FA.mp4, D = FA.dash;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const jitter = (ms) => ms + Math.floor(Math.random() * Math.min(800, ms * 0.4));

  class EngineError extends Error {
    constructor(message, code, extra) { super(message); this.code = code || "FAILED"; Object.assign(this, extra || {}); }
  }
  const cancelled = () => new EngineError("cancelled", "CANCELLED");

  function bg(msg) {
    return chrome.runtime.sendMessage(msg).then((r) => r || { ok: false, error: "no response" }, (e) => ({ ok: false, error: String(e && e.message || e) }));
  }

  const STALL_MS = 45000;
  const START_LIMIT_MS = 90000;
  const FALLBACK_MS = 12000;

  function create(ctx) {
    // ctx: { tabId, panelId, settings(): object, page(): {title,url,mainUrl} }
    const tabId = ctx.tabId;
    const settings = () => U.sanitizeSettings(ctx.settings ? ctx.settings() : {});
    const partials = new Map(); // resume buffers: key -> {video:[], audio:[], init, ainit}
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
      const r = await bg({ kind: "fetch-text", url, pageUrl });
      if (r.ok && good(r.text)) { log(j, "text bg ok " + U.hostOf(url)); return { text: r.text, finalUrl: r.finalUrl || url, via: "extension" }; }
      log(j, "text bg " + (r.ok ? "not a playlist" : (r.status || r.error)));
      for (const fid of await frames(j.frameId)) {
        const p = await toFrame(fid, { kind: "fetch-text-page", url });
        if (p && p.ok && good(p.text)) { log(j, "text frame " + fid + " ok"); j.frameId = fid; return { text: p.text, finalUrl: p.finalUrl || url, via: "page" }; }
        log(j, "text frame " + fid + " " + ((p && (p.status || p.error)) || "no answer"));
      }
      const status = r.status || 0;
      throw new EngineError(status ? `playlist HTTP ${status} (extension and page both refused)` : "playlist unreachable (network/CORS); open Diagnostics", status === 403 || status === 401 ? "FORBIDDEN" : "NETWORK", { status });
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
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          parts.push(value); alive();
        }
        return new Uint8Array(await new Blob(parts).arrayBuffer());
      };
      alive();
      const opts = { credentials: "omit", cache: "no-store", signal: ctl.signal };
      if (seg.range) opts.headers = { Range: `bytes=${seg.range.start}-${seg.range.end}` };
      try {
        let r;
        try { r = await fetch(seg.url, opts); }
        catch (e) {
          if (j.signal.cancelled) throw cancelled();
          try { r = await fetch(seg.url, { ...opts, credentials: "include" }); }
          catch { throw new EngineError("segment network failed", "NETWORK", { retryable: true }); }
        }
        if (r.status === 401 || r.status === 403) {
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
          return checked(j.mode === "page" ? await fetchPage(seg, j) : await fetchExt(seg, j), fmp4);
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
    async function fetchAll(list, store, j, report, label, fmp4) {
      let next = 0, done = store.filter(Boolean).length, bytes = 0, throttles = 0;
      for (const b of store) if (b) bytes += b.length;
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
            store[i] = await fetchSeg(list[i], j, (e, a, wait) => { throttles++; tick(`host is throttling (${e.status || "network"}), retry ${a + 1} in ${(wait / 1000).toFixed(1)} s`); }, fmp4);
            done++; bytes += store[i].length;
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
    // Everything needed to download one HLS item.
    async function resolveHls(jb, j) {
      const s = settings();
      let master = null, video = null, audioRend = null, variant = null;
      const first = await loadMedia(jb.mediaUrl, j, jb.pageUrl);
      if (first.p.kind === "master") {
        master = first.p;
        if (master.encrypted) throw new EngineError("Encrypted stream (" + master.encrypted + "): FetchAll does not download DRM or encrypted media.", "ENCRYPTED");
        if (!master.variants.length) throw new EngineError("playlist lists no streams", "EMPTY");
        variant = master.variants[H.pickVariantIndex(master.variants, s.qualityCap)];
        video = (await loadMedia(variant.url, j, jb.pageUrl)).p;
      } else {
        video = first.p;
        if (jb.masterUrl && jb.masterUrl !== jb.mediaUrl) {
          // queued with a chosen variant: still look up its audio/subs in the master
          try { const m = await loadMedia(jb.masterUrl, j, jb.pageUrl); if (m.p.kind === "master") { master = m.p; variant = master.variants.find((v) => v.url === jb.mediaUrl) || null; } } catch {}
        }
      }
      if (master && variant) audioRend = H.pickAudio(master, variant);
      if (jb.audioUrl) audioRend = { url: jb.audioUrl, lang: "" };
      let audio = null;
      if (audioRend) {
        try { audio = (await loadMedia(audioRend.url, j, jb.pageUrl)).p; }
        catch (e) { log(j, "audio rendition failed: " + e.message); }
      }
      for (const p of [video, audio]) {
        if (!p) continue;
        if (p.kind !== "media") throw new EngineError("unexpected nested master playlist", "BAD_PLAYLIST");
        if (p.encrypted) throw new EngineError("Encrypted stream (" + p.encrypted + "): FetchAll does not download DRM or encrypted media.", "ENCRYPTED");
        if (p.multiMap) throw new EngineError("This stream switches init segments mid-way; use the ffmpeg command instead.", "UNSUPPORTED");
        if (!p.segments.length) throw new EngineError("empty playlist", "EMPTY");
      }
      return { master, variant, video, audio, audioRend };
    }

    // Same shape as resolveHls, so a plain DASH stream goes through the same downloader.
    async function resolveDash(jb, j) {
      const t = await fetchText(jb.mediaUrl, j, jb.pageUrl, "mpd");
      let m;
      try { m = D.parseMpd(t.text, t.finalUrl); } catch (e) { throw new EngineError("could not read this DASH manifest: " + e.message, "DASH"); }
      if (!m) throw new EngineError("not a DASH manifest", "DASH");
      if (m.encrypted) throw new EngineError("Encrypted stream (DRM): FetchAll does not download DRM or encrypted media.", "ENCRYPTED");
      if (m.live) throw new EngineError("Live DASH streams are not supported. Nothing was saved; the ffmpeg command can record it.", "DASH");
      if (m.periods !== 1) throw new EngineError("This DASH stream has several periods (often inserted ads), which is not supported. Nothing was saved; use the ffmpeg command.", "DASH");
      const v = jb.type === "audio" ? null : D.pickVideo(m.video, parseInt(jb.qualityLabel, 10) || settings().qualityCap);
      const a = D.pickAudio(m.audio);
      const lost = (kind) => m.skipped[kind] && !m[kind].length;
      if (lost("audio") || (jb.type !== "audio" && lost("video"))) throw new EngineError("This DASH stream's " + (lost("audio") ? "sound" : "picture") + " is not in MP4 form, so FetchAll cannot include it. Nothing was saved; use the ffmpeg command.", "DASH");
      const main = v || a;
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
    async function saveBlob(blob, filename, signal) {
      const url = URL.createObjectURL(blob);
      try {
        let id;
        try { id = await chrome.downloads.download({ url, filename, conflictAction: "uniquify", saveAs: false }); }
        catch (e) {
          // an odd name the OS rejects should not throw away a finished download
          const simple = filename.replace(/[^/]*$/, "") + "FetchAll-" + Date.now() + (filename.match(/\.[a-z0-9]+$/i) || [".bin"])[0];
          id = await chrome.downloads.download({ url, filename: simple, conflictAction: "uniquify", saveAs: false });
        }
        const st = await waitDownload(id, signal);
        if (st.state !== "complete") throw new EngineError("saving failed: " + String(st.error || st.state).toLowerCase(), "SAVE_FAILED");
        return { downloadId: id, path: st.item.filename, size: st.item.fileSize || blob.size };
      } finally { setTimeout(() => URL.revokeObjectURL(url), 5000); }
    }
    function names(jb, ext) {
      const s = settings();
      const page = (ctx.page && ctx.page()) || {};
      const stem = U.applyTemplate(s.template, {
        title: U.stripMediaExt(jb.filename) || page.title || U.nameFromUrl(jb.mediaUrl),
        host: jb.host || U.hostOf(jb.pageUrl || jb.mediaUrl),
        date: new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10), // local, like {time}
        time: new Date().toTimeString().slice(0, 5).replace(":", "-"),
        quality: jb.qualityLabel || ""
      });
      return { stem, path: (e) => U.savePath(s.saveFolder, stem, e || ext) };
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
      let vsegs = H.clipSegments(r.video.segments, clipSec);
      let asegs = r.audio ? H.clipSegments(r.audio.segments, clipSec) : [];
      if (vsegs.length < r.video.segments.length) notes.push(`Clip: first ${s.clipMin} min only.`);
      if (r.video.live) notes.push(`Live stream: saved the ${U.fmtDur(r.video.duration)} the server listed now, not the whole broadcast.`);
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
      // fingerprint ignores query strings (tokens rotate) but tells variants apart, so pieces of two qualities never mix
      const key = U.fingerprint(vsegs.concat(asegs, [r.video.init, r.audio && r.audio.init].filter(Boolean))) + ":" + jb.mediaUrl + "|" + (r.audioRend ? r.audioRend.url : "") + "|" + rendition(r);
      let part = partials.get(key);
      if (!part || part.v.length !== vsegs.length || part.a.length !== asegs.length) part = { v: new Array(vsegs.length), a: new Array(asegs.length), vi: null, ai: null };
      partials.delete(key);
      partials.set(key, part);
      // each buffer can be hundreds of MB: keep only the few most recent unfinished downloads
      for (const k of partials.keys()) { if (partials.size <= 4) break; partials.delete(k); }
      const total = vsegs.length + asegs.length + (r.video.init ? 1 : 0) + (r.audio && r.audio.init ? 1 : 0);
      let base = 0;
      const rep = (done, _t, bytes, note) => report(base + done, total, bytes, note);
      let refreshed = false;
      for (;;) {
        try {
          if (r.video.init && !part.vi) part.vi = await fetchSeg(r.video.init, j, null, true);
          if (r.audio && r.audio.init && !part.ai) part.ai = await fetchSeg(r.audio.init, j, null, true);
          base = (part.vi ? 1 : 0) + (part.ai ? 1 : 0);
          await fetchAll(vsegs, part.v, j, rep, audioOnly ? "audio" : "video", !!r.video.init);
          base += vsegs.length;
          if (asegs.length) await fetchAll(asegs, part.a, j, rep, "audio", !!(r.audio && r.audio.init));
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
                report(0, total, 0, "link expired, got a fresh playlist, continuing");
                continue;
              }
            } catch {}
          }
          throw e;
        }
      }
      if (r.audioRend && !r.audio) notes.push("The separate audio track could not be loaded, so this file may have no sound. Rescan and try again.");
      report(total, total, 0, "joining");
      await sleep(20);
      const vbytes = part.v.reduce((a, b) => a + b.length, 0) + (part.vi ? part.vi.length : 0);
      const abytes = part.a.reduce((a, b) => a + b.length, 0) + (part.ai ? part.ai.length : 0);
      const big = vbytes + abytes > 1_500_000_000; // skip the extra in-memory copy for huge files
      // a clock reset at a splice is only put right by the clean pass, which very large files skip
      const vs = toStream(part.v, part.vi, big ? null : vsegs);
      const as = asegs.length ? toStream(part.a, part.ai, big ? null : asegs) : null;
      const nm = names(jb, audioOnly ? "m4a" : "mp4");
      const outs = [];
      let via;
      const mergeFailed = (e, what) => {
        if (e.code === "ENCRYPTED") throw new EngineError("Encrypted stream (DRM): FetchAll does not download DRM or encrypted media.", "ENCRYPTED");
        log(j, what + e.message);
      };
      if (as && vs.kind === "fmp4" && as.kind === "fmp4" && !big) {
        try {
          const merged = M.mergeFmp4([M.concat(vs.chunks), M.concat(as.chunks)]);
          outs.push({ blob: new Blob([merged], { type: "video/mp4" }), path: nm.path("mp4") });
          via = "HLS video+audio merged to MP4";
        } catch (e) { mergeFailed(e, "merge failed: "); }
      }
      if (!outs.length && as) {
        // could not join: save both, give the exact command to join them
        const ve = vs.kind === "fmp4" ? "mp4" : vs.kind, ae = as.kind === "fmp4" ? "m4a" : as.kind;
        const vname = nm.stem + "." + ve, aname = nm.stem + ".audio." + ae;
        outs.push({ blob: new Blob(vs.chunks, { type: "video/mp4" }), path: nm.path(ve) });
        outs.push({ blob: new Blob(as.chunks, { type: as.kind === "mp3" ? "audio/mpeg" : "audio/mp4" }), path: U.savePath(s.saveFolder, nm.stem + ".audio", ae) });
        notes.push("Video and audio were saved as two files. Join them with: " + U.ffmpegMergeLocal(vname, aname, nm.stem + ".mp4"));
        via = "HLS (separate audio file)";
      }
      if (!outs.length) {
        let bytes = null;
        if (vs.kind === "fmp4" && !big) { try { bytes = M.mergeFmp4([M.concat(vs.chunks)]); } catch (e) { mergeFailed(e, "clean pass skipped: "); } }
        if (vs.kind === "mp3") {
          outs.push({ blob: new Blob(vs.chunks, { type: "audio/mpeg" }), path: nm.path("mp3") });
          via = "HLS audio to MP3";
        } else if (vs.kind === "ts") {
          outs.push({ blob: new Blob(vs.chunks, { type: "video/mp2t" }), path: nm.path("ts") });
          notes.push("Saved as .ts (MP4 remux not possible for this codec); plays in VLC. Convert: ffmpeg -i " + U.shellName(nm.stem + ".ts") + " -c copy " + U.shellName(nm.stem + ".mp4"));
          via = "HLS TS";
        } else {
          outs.push({ blob: new Blob(bytes ? [bytes] : vs.chunks, { type: audioOnly ? "audio/mp4" : "video/mp4" }), path: nm.path(audioOnly ? "m4a" : "mp4") });
          via = audioOnly ? "HLS audio to M4A" : "HLS to MP4";
        }
      }
      if (jb.dash) via = via.replace("HLS", "DASH");
      let first = null, size = 0;
      const written = [];
      for (const o of outs) {
        report(total, total, 0, "saving " + o.path.split("/").pop());
        const sv = await saveBlob(o.blob, o.path, j.signal);
        written.push(String(sv.path || o.path).split(/[\\/]/).pop());
        size += sv.size;
        if (!first) first = sv;
      }
      partials.delete(key);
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
      await sidecars(jb, nm.stem);
      return { outName: first.path || outs[0].path, size, downloadId: first.downloadId, via, notes, duration: Math.round(r.video.duration) || 0 };
    }

    async function downloadSubs(subs, stem, j, pageUrl, notes) {
      j = j || job(U.newId("s"));
      const s = settings();
      let n = 0;
      const used = new Set();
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
          } else if (/-->/.test(t.text)) vtt = H.mergeVtt([t.text]);
          if (!vtt) continue;
          let lang = U.safeName(sub.lang || sub.name || "subs", 20).replace(/\s+/g, "_");
          while (used.has(lang)) lang += "_";
          used.add(lang);
          await saveBlob(new Blob([vtt], { type: "text/vtt" }), U.savePath(s.saveFolder, stem + "." + lang, "vtt"));
          n++;
        } catch (e) { log(j, "subs " + (sub.lang || "") + ": " + e.message); }
      }
      return n;
    }
    async function sidecars(jb, stem) {
      const s = settings();
      if (!s.saveMeta) return;
      const nfo = [
        "title: " + (jb.filename || stem), "source: " + jb.mediaUrl, "page: " + (jb.pageUrl || ""),
        "quality: " + (jb.qualityLabel || ""), "saved: " + new Date().toISOString()
      ].join("\n");
      try { await saveBlob(new Blob([nfo], { type: "text/plain" }), U.savePath(s.saveFolder, stem, "nfo")); } catch {}
      if (U.isHttp(jb.poster)) {
        const ext = (U.pathExt(jb.poster).replace("jpeg", "jpg").match(/^(jpg|png|webp|gif|avif)$/) || ["jpg"])[0];
        try { await chrome.downloads.download({ url: jb.poster, filename: U.savePath(s.saveFolder, stem + "-poster", ext), conflictAction: "uniquify", saveAs: false }); } catch {}
      }
    }

    // ---------- progressive / any file ----------
    // The same file asked for by the extension itself, past the browser cache. null = not usable
    // (error, web page, unknown or very large size), so keep waiting for the browser's downloader.
    async function openDirect(url, j) {
      const ctl = new AbortController();
      j.signal.aborts.add(ctl);
      try {
        const r = await fetch(url, { cache: "no-store", credentials: "include", signal: ctl.signal });
        const len = +r.headers.get("content-length") || 0;
        if (r.status === 200 && r.body && len > 0 && len <= 1_500_000_000 && !/text\/html|application\/xhtml/i.test(r.headers.get("content-type") || "")) return { r, ctl, len };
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
          (id) => { if (over) chrome.downloads.cancel(id).then(() => chrome.downloads.erase({ id })).catch(() => {}); else end(resolve, { id }); },
          (e) => { if (!over) end(reject, e); });
      });
    }

    async function downloadDirect(jb, j, report) {
      const ext = jb.type === "file" ? (U.pathExt(jb.mediaUrl) || "") : U.extFor(jb.mediaUrl, jb.type);
      const nm = names(jb, ext);
      const arm = await bg({ kind: "dnr-arm", jobId: jb.jobId, urls: [jb.mediaUrl], pageUrl: jb.pageUrl });
      j.armed = arm.ok ? (arm.headers || []).join(",") : "failed";
      log(j, "header rules " + (arm.ok ? "armed" : "failed: " + arm.error));
      const opts = { url: jb.mediaUrl, conflictAction: "uniquify", saveAs: false };
      if (ext) opts.filename = nm.path(ext);
      report(0, 1, 0, "starting browser download");
      const started = await startDownload(opts, j, report, ext ? () => openDirect(jb.mediaUrl, j) : null);
      if (started.got) {
        log(j, "browser download did not start; fetching in the extension");
        const sv = await saveBlob(await readDirect(started.got, j, report), nm.path(ext), j.signal);
        await sidecars(jb, nm.stem);
        return { outName: sv.path || nm.path(ext), size: sv.size, downloadId: sv.downloadId, via: "direct, fetched by the extension", notes: [] };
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
            chrome.downloads.cancel(id).catch(() => {});
          }
        }
      });
      if (j.htmlPage) {
        try { await chrome.downloads.removeFile(id); } catch {} // a small page may have finished before the check
        try { await chrome.downloads.erase({ id }); } catch {}
        throw new EngineError("The server sent a web page instead of the media (expired link, login or error page). Nothing was saved.", "HTML");
      }
      if (st.state === "cancelled") throw cancelled();
      if (st.state !== "complete") throw new EngineError("download " + String(st.error).toLowerCase().replace(/_/g, " "), "DOWNLOAD_FAILED");
      await sidecars(jb, nm.stem);
      return { outName: st.item.filename, size: st.item.fileSize || st.item.bytesReceived || 0, downloadId: id, via: "direct", notes: [] };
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
      const ext = /webm/.test(type) ? "webm" : /^audio\//.test(type) ? U.extFor("", "audio", type) : "mp4";
      const sv = await saveBlob(new Blob(parts, { type: type || "video/mp4" }), names(jb, ext).path(ext), j.signal);
      return { outName: sv.path, size: sv.size, downloadId: sv.downloadId, via: "page blob", notes: [] };
    }

    // ---------- public: one download ----------
    // jb: {jobId?, type, mediaUrl, masterUrl?, audioUrl?, pageUrl, filename, frameId?, poster?, qualityLabel?, host?, subs?}
    // opts: {onProgress({done,total,bytes,note,pct}), onDownloadId(id)}
    async function download(jbIn, opts) {
      const jb = { ...jbIn, jobId: jbIn.jobId || U.newId("j") };
      const j = job(jb.jobId);
      j.signal.cancelled = false;
      // a retry reuses the job: forget what the last attempt learned
      j.htmlPage = false; j.mode = "ext"; j.frameId = null; j.armed = ""; j.log = [];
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
        const type = jb.type === "hls" || /\.m3u8(\?|#|$)/i.test(url) ? "hls" : jb.type === "dash" || /\.mpd(\?|#|$)/i.test(url) ? "dash" : jb.type;
        if (type === "dash") return await downloadHls(Object.assign(jb, { dash: true }), j, report);
        if (type === "hls") return await downloadHls(jb, j, report);
        return await downloadDirect(jb, j, report);
      } catch (e) {
        const err = e instanceof EngineError ? e : new EngineError(String(e && e.message || e), "FAILED");
        if (err.code === "CANCELLED") dropPartial(jb.mediaUrl); // cancelled on purpose: free the memory
        if (err.code !== "ENCRYPTED" && err.code !== "CANCELLED" && !err.ffmpeg && U.isHttp(jb.mediaUrl)) err.ffmpeg = ffmpeg(jb);
        err.diag = diag(jb.jobId, jb);
        log(j, "error " + err.code + " " + err.message);
        throw err;
      } finally {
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

    // ---------- public: probe a URL for the card UI ----------
    async function probe(url, pageUrl, frameId, type) {
      const j = job("probe:" + url);
      if (Number.isInteger(frameId)) j.frameId = frameId;
      try {
        if (type === "dash") {
          const x = await fetchText(url, j, pageUrl, "mpd");
          const m = D.parseMpd(x.text, x.finalUrl);
          if (!m) return { ok: false, error: "not a DASH manifest" };
          const heights = [...new Set(m.video.map((v) => v.h).filter(Boolean))].sort((a, b) => b - a);
          return { ok: true, kind: "dash", variants: [], heights, audio: m.video.length ? m.audio : [], encrypted: m.encrypted, duration: m.duration, live: m.live, subs: m.subs };
        }
        const t = await fetchText(url, j, pageUrl, true);
        const p = H.parsePlaylist(t.text, t.finalUrl);
        if (p.kind === "master") {
          let duration = 0, live = false;
          if (p.variants[0]) {
            try { const m = H.parsePlaylist((await fetchText(p.variants[0].url, j, pageUrl, true)).text, p.variants[0].url); if (m && m.kind === "media") { duration = m.duration; live = m.live; } } catch {}
          }
          bg({ kind: "link-variants", masterUrl: url, variantUrls: p.variants.map((v) => v.url).concat(p.audio.map((a) => a.url)), duration: Math.round(duration), height: p.variants[0] ? p.variants[0].h : 0 });
          return { ok: true, kind: "master", variants: p.variants, audio: p.audio, subs: p.subs, encrypted: p.encrypted, duration, live };
        }
        return { ok: true, kind: "media", variants: [{ url: t.finalUrl, h: 0, w: 0, bw: 0, label: "best", audioOnly: false }], audio: [], subs: [], encrypted: p.encrypted, duration: p.duration, live: p.live, init: !!p.init };
      } catch (e) { return { ok: false, error: e.message, code: e.code }; }
    }

    // ---------- public: queue runner ----------
    const batch = { running: false, paused: false, cancelled: false, done: 0, failed: 0, total: 0, active: new Map() };
    function itemToJob(it) {
      return {
        jobId: "q:" + it.id, queueId: it.id, type: it.type, mediaUrl: it.mediaUrl, masterUrl: it.masterUrl || (it.url !== it.mediaUrl ? it.url : ""),
        audioUrl: it.audioUrl || "", pageUrl: it.pageUrl, filename: it.filename, frameId: it.frameId, poster: it.poster,
        qualityLabel: it.qualityLabel, host: it.host
      };
    }
    async function runOne(it, onEvent) {
      const jb = itemToJob(it);
      batch.active.set(it.id, jb.jobId);
      let last = 0;
      const progress = (p) => {
        onEvent && onEvent({ type: "progress", id: it.id, progress: p });
        const now = Date.now();
        if (now - last > 700) { last = now; bg({ kind: "queue-progress", id: it.id, progress: p }); }
      };
      try {
        const res = await download(jb, { onProgress: progress, onDownloadId: (downloadId) => bg({ kind: "queue-progress", id: it.id, downloadId, progress: { done: 0, total: 0, note: "downloading" } }) });
        await bg({ kind: "queue-finish", id: it.id, ok: true, result: res, downloadId: res.downloadId });
        batch.done++;
        onEvent && onEvent({ type: "done", id: it.id, result: res });
      } catch (e) {
        if (e.code === "CANCELLED") await bg({ kind: "queue-finish", id: it.id, cancelled: true });
        else { batch.failed++; await bg({ kind: "queue-finish", id: it.id, ok: false, error: e.message }); }
        onEvent && onEvent({ type: e.code === "CANCELLED" ? "cancelled" : "error", id: it.id, error: e });
      } finally { batch.active.delete(it.id); }
    }
    // ids: only these; autostartOnly: items the context menu queued for this tab
    async function runQueue(opts) {
      opts = opts || {};
      if (batch.running) return { ok: false, error: "a batch is already running in this panel" };
      const s = settings();
      Object.assign(batch, { running: true, paused: false, cancelled: false, done: 0, failed: 0, total: opts.ids ? opts.ids.length : 0 });
      const conc = s.batchMode === "par" ? s.batchConc : 1;
      const onEvent = opts.onEvent;
      onEvent && onEvent({ type: "batch-start" });
      async function worker() {
        while (!batch.cancelled) {
          while (batch.paused && !batch.cancelled) await sleep(300);
          if (batch.cancelled) return;
          const c = await bg({ kind: "queue-claim", ids: opts.ids || null, autostartOnly: !!opts.autostartOnly, includeErrors: !!opts.includeErrors, max: 1 });
          const it = c.ok && c.items && c.items[0];
          if (!it) return;
          if (!opts.ids) batch.total++;
          await runOne(it, onEvent);
        }
      }
      await Promise.all(Array.from({ length: conc }, worker));
      batch.running = false;
      onEvent && onEvent({ type: "batch-end", done: batch.done, failed: batch.failed, cancelled: batch.cancelled });
      if (batch.done + batch.failed > 1) {
        try { chrome.notifications.create("fa-batch-" + Date.now(), { type: "basic", iconUrl: "icons/icon48.png", title: "FetchAll batch finished", message: `${batch.done} saved, ${batch.failed} failed${batch.cancelled ? " (cancelled)" : ""}.` }); } catch {}
      }
      return { ok: true, done: batch.done, failed: batch.failed };
    }
    function pauseQueue(p) { batch.paused = p === undefined ? !batch.paused : !!p; return batch.paused; }
    function cancelQueue() {
      batch.cancelled = true;
      for (const jobId of batch.active.values()) cancel(jobId);
    }

    // card downloads (not queued) still land in history
    async function downloadAndLog(jb, opts) {
      try {
        const res = await download(jb, opts);
        await bg({ kind: "history-add", entry: { url: jb.mediaUrl, masterUrl: jb.masterUrl, pageUrl: jb.pageUrl, filename: res.outName, type: jb.type, host: jb.host || U.hostOf(jb.pageUrl || jb.mediaUrl), size: res.size, via: res.via, notes: res.notes, status: "done", downloadId: res.downloadId } });
        return res;
      } catch (e) {
        if (e.code !== "CANCELLED") await bg({ kind: "history-add", entry: { url: jb.mediaUrl, pageUrl: jb.pageUrl, filename: jb.filename, type: jb.type, host: jb.host || U.hostOf(jb.pageUrl || jb.mediaUrl), status: "error", error: e.message } });
        throw e;
      }
    }
    function dropPartial(mediaUrl) {
      for (const k of partials.keys()) if (k.includes(":" + mediaUrl + "|")) partials.delete(k);
    }
    function hasPartial(jb) {
      for (const [k, p] of partials) if (k.includes(":" + jb.mediaUrl + "|")) return { done: p.v.filter(Boolean).length + p.a.filter(Boolean).length, total: p.v.length + p.a.length };
      return null;
    }

    return { download, downloadAndLog, cancel, probe, ffmpeg, diag, downloadSubs: (subs, stem, pageUrl) => downloadSubs(subs, stem, null, pageUrl), runQueue, pauseQueue, cancelQueue, batch, hasPartial, waitDownload };
  }

  FA.engine = { create, EngineError };
})(globalThis);
