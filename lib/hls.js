// HLS playlist parsing (pure functions, unit-tested in tests/unit).
(function (root) {
  const FA = (root.FA = root.FA || {});

  function parseAttrs(line) {
    const out = {};
    const body = line.slice(line.indexOf(":") + 1);
    const rx = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
    let m;
    while ((m = rx.exec(body))) out[m[1]] = m[2].replace(/^"|"$/g, "");
    return out;
  }
  function resolve(ref, base) {
    try {
      const u = new URL(ref, base);
      return /^https?:$/.test(u.protocol) ? u.href : null;
    } catch { return null; }
  }
  function isPlaylist(text) {
    return /^﻿?\s*#EXTM3U/.test(String(text || ""));
  }
  // "length[@offset]" -> {start, end} (inclusive, ready for a Range header)
  function byteRange(spec, previousEnd) {
    const [len, off] = String(spec).split("@");
    const length = parseInt(len, 10);
    if (!(length > 0)) return null;
    const start = off !== undefined ? parseInt(off, 10) : previousEnd + 1;
    if (!(start >= 0)) return null;
    return { start, end: start + length - 1 };
  }
  function keyMethod(line) {
    const a = parseAttrs(line);
    const method = (a.METHOD || "").toUpperCase();
    return method && method !== "NONE" ? method : "";
  }

  function parseMaster(lines, base) {
    const variants = [], audio = [], subs = [];
    let encrypted = "";
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      if (ln.startsWith("#EXT-X-STREAM-INF")) {
        const a = parseAttrs(ln);
        let j = i + 1;
        while (j < lines.length && lines[j].startsWith("#")) j++;
        const url = j < lines.length ? resolve(lines[j], base) : null;
        if (!url) continue;
        const [w, h] = String(a.RESOLUTION || "").split("x").map((n) => parseInt(n, 10) || 0);
        const bw = parseInt(a["AVERAGE-BANDWIDTH"] || a.BANDWIDTH, 10) || 0;
        const codecs = a.CODECS || "";
        const audioOnly = !h && /mp4a|ac-3|ec-3|opus|mp3/i.test(codecs) && !/avc|hvc|hev|av01|vp0?9/i.test(codecs);
        variants.push({
          // an average bitrate gives a fair size; a bare BANDWIDTH is the peak and does not
          url, bw, avg: !!parseInt(a["AVERAGE-BANDWIDTH"], 10), w: w || 0, h: h || 0, codecs, audioOnly,
          label: h ? `${h}p` : bw ? `${Math.round(bw / 1000)} kbps` : "best",
          fps: parseFloat(a["FRAME-RATE"]) || 0,
          audioGroup: a.AUDIO || "", subsGroup: a.SUBTITLES || ""
        });
      } else if (ln.startsWith("#EXT-X-MEDIA:")) {
        const a = parseAttrs(ln);
        const url = a.URI ? resolve(a.URI, base) : null;
        if (!url) continue;
        const rec = {
          url, group: a["GROUP-ID"] || "", lang: a.LANGUAGE || "", name: a.NAME || "",
          isDefault: a.DEFAULT === "YES", autoselect: a.AUTOSELECT === "YES", forced: a.FORCED === "YES",
          described: /public\.accessibility\.describes-video/.test(a.CHARACTERISTICS || "")
        };
        if (a.TYPE === "AUDIO") audio.push(rec);
        else if (a.TYPE === "SUBTITLES") subs.push({ ...rec, lang: rec.lang || rec.name || "subs" });
      } else if (ln.startsWith("#EXT-X-SESSION-KEY")) {
        encrypted = keyMethod(ln) || encrypted;
      }
    }
    // Video first, best first; audio-only variants last.
    variants.sort((a, b) => (a.audioOnly - b.audioOnly) || (b.h - a.h) || (b.bw - a.bw));
    // Same height + same URL listed twice (codec variants keep both).
    const seen = new Set();
    const uniq = variants.filter((v) => (seen.has(v.url) ? false : (seen.add(v.url), true)));
    return { kind: "master", variants: uniq, audio, subs, encrypted };
  }

  function parseMedia(lines, base) {
    const segments = [];
    const MAX_SEGMENTS = 20000; // a playlist is page input: bounded, like DASH
    let init = null, multiMap = false, encrypted = "", ended = false, vod = false;
    let pendingDur = 0, pendingRange = null, gap = false, total = 0, discontinuities = 0, splice = false, truncated = false;
    const lastEnd = new Map();
    for (const ln of lines) {
      if (ln.startsWith("#EXTINF:")) {
        pendingDur = parseFloat(ln.slice(8)) || 0;
      } else if (ln.startsWith("#EXT-X-BYTERANGE:")) {
        pendingRange = ln.slice("#EXT-X-BYTERANGE:".length);
      } else if (ln.startsWith("#EXT-X-KEY") || ln.startsWith("#EXT-X-SESSION-KEY")) {
        // Once any segment is encrypted the stream is refused as a whole.
        encrypted = keyMethod(ln) || encrypted;
      } else if (ln.startsWith("#EXT-X-MAP")) {
        const a = parseAttrs(ln);
        const url = a.URI ? resolve(a.URI, base) : null;
        if (!url) continue;
        const next = { url, range: a.BYTERANGE ? byteRange(a.BYTERANGE, -1) : null };
        if (init && JSON.stringify(init) !== JSON.stringify(next)) multiMap = true;
        else init = next;
      } else if (ln.startsWith("#EXT-X-DISCONTINUITY") && !ln.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE")) {
        if (segments.length) { discontinuities++; splice = true; }
      } else if (ln.startsWith("#EXT-X-GAP")) {
        gap = true;
      } else if (ln.startsWith("#EXT-X-ENDLIST")) {
        ended = true;
      } else if (ln.startsWith("#EXT-X-PLAYLIST-TYPE:VOD")) {
        vod = true;
      } else if (!ln.startsWith("#")) {
        const url = resolve(ln, base);
        if (url) {
          let range = null;
          if (pendingRange) {
            range = byteRange(pendingRange, lastEnd.has(url) ? lastEnd.get(url) : -1);
            if (range) lastEnd.set(url, range.end);
          }
          if (!gap && segments.length >= MAX_SEGMENTS) truncated = true;
          if (!gap && segments.length < MAX_SEGMENTS) { segments.push(splice ? { url, dur: pendingDur, range, splice: true } : { url, dur: pendingDur, range }); splice = false; }
          total += pendingDur;
        }
        pendingDur = 0;
        pendingRange = null;
        gap = false;
      }
    }
    return { kind: "media", segments, init, multiMap, encrypted, truncated, live: !ended && !vod, duration: total, discontinuities };
  }

  // The same file whatever its query string says (hosts sign every request anew).
  const address = (u) => { try { const x = new URL(u); return x.host + x.pathname; } catch { return String(u || "").split(/[?#]/)[0]; } };

  // Which variant of a master a saved address stands for. A signing host hands out
  // new addresses with every copy of the master, so fall back from the exact address
  // to host+path, then to what the user picked (height, bandwidth). null = cannot tell.
  function matchVariant(variants, url, hint) {
    const list = variants || [];
    const exact = list.find((v) => v.url === url);
    if (exact) return exact;
    const same = list.filter((v) => address(v.url) === address(url));
    if (same.length === 1) return same[0];
    const pool = same.length ? same : list;
    const h = (hint && +hint.height) || 0, bw = (hint && +hint.bandwidth) || 0;
    if (h || bw) {
      let c = pool.filter((v) => (!h || v.h === h) && (!bw || v.bw === bw));
      if (!c.length && h) c = pool.filter((v) => v.h === h);
      if (c.length) return c[0];
    }
    if (same.length) {
      // several entries share the path and differ in the query: most equal parameters wins
      const params = (u) => { try { return [...new URL(u).searchParams].map(String); } catch { return []; } };
      const want = params(url);
      const ranked = same.map((v) => { const have = new Set(params(v.url)); return [want.filter((p) => have.has(p)).length, v]; }).sort((a, b) => b[0] - a[0]);
      if (ranked[0][0] > ranked[1][0]) return ranked[0][1];
    }
    return null;
  }

  // Returns null when the text is not a playlist at all.
  function parsePlaylist(text, baseUrl) {
    if (!isPlaylist(text)) return null;
    const lines = String(text).replace(/^﻿/, "").split("\n").map((s) => s.trim()).filter(Boolean);
    return lines.some((l) => l.startsWith("#EXT-X-STREAM-INF")) ? parseMaster(lines, baseUrl) : parseMedia(lines, baseUrl);
  }

  // Index of the best variant at or under `cap` pixels (variants are sorted best-first).
  function pickVariantIndex(variants, cap) {
    if (!variants || !variants.length) return 0;
    const video = variants.filter((v) => !v.audioOnly);
    if (!cap) return 0;
    const under = variants.findIndex((v) => !v.audioOnly && v.h > 0 && v.h <= cap);
    if (under >= 0) return under;
    const unknown = variants.findIndex((v) => !v.audioOnly && !v.h);
    if (unknown >= 0) return unknown;
    return Math.max(0, video.length - 1);
  }

  // The audio rendition that belongs to a variant: DEFAULT first, then
  // AUTOSELECT, then the first one in its group.
  function pickAudio(master, variant, preferLang) {
    if (!master || !variant || !variant.audioGroup) return null;
    const group = master.audio.filter((a) => a.group === variant.audioGroup);
    if (!group.length) return null;
    if (preferLang) {
      const l = group.find((a) => a.lang && a.lang.toLowerCase().startsWith(String(preferLang).toLowerCase()));
      if (l) return l;
    }
    return group.find((a) => a.isDefault) || group.find((a) => a.autoselect) || group[0];
  }

  // Segments covering the first `seconds`; the whole list when seconds is 0.
  function clipSegments(segments, seconds) {
    if (!(seconds > 0)) return segments;
    let acc = 0;
    for (let i = 0; i < segments.length; i++) {
      acc += segments[i].dur || 0;
      if (acc >= seconds) return segments.slice(0, i + 1);
    }
    return segments;
  }
  // The pieces that overlap from..to seconds (cut at piece boundaries; to = 0 means the end).
  function rangeSegments(segments, from, to) {
    if (!(from > 0) && !(to > 0)) return segments;
    let at = 0;
    return segments.filter((s) => {
      const start = at;
      at += s.dur || 0;
      return at > (from || 0) + 0.01 && (!(to > 0) || start < to - 0.01);
    });
  }

  const vttSeconds = (s) => String(s).split(":").reduce((a, p) => a * 60 + parseFloat(p), 0);
  function vttStamp(sec) {
    const ms = Math.max(0, Math.round(sec * 1000));
    const p = (n, w) => String(n).padStart(w, "0");
    return p(Math.floor(ms / 3600000), 2) + ":" + p(Math.floor(ms / 60000) % 60, 2) + ":" + p(Math.floor(ms / 1000) % 60, 2) + "." + p(ms % 1000, 3);
  }

  // Join segmented WebVTT: one header, no repeated cues.
  function mergeVtt(chunks) {
    const seen = new Set();
    const cues = [];
    let firstBase = null;
    for (const chunk of chunks || []) {
      const text = String(chunk || "").replace(/^﻿/, "").replace(/\r\n?/g, "\n");
      // X-TIMESTAMP-MAP places a segment's cue clock on the media timeline; shift relative to the first segment
      const map = /^X-TIMESTAMP-MAP=(.*)$/m.exec(text);
      let offset = 0;
      if (map) {
        const ts = /MPEGTS:(\d+)/.exec(map[1]), local = /LOCAL:([\d:.]+)/.exec(map[1]);
        if (ts && local) {
          const base = Number(ts[1]) / 90000 - vttSeconds(local[1]);
          if (firstBase === null) firstBase = base;
          offset = base - firstBase;
        }
      }
      for (const raw of text.split(/\n{2,}/)) {
        let block = raw.trim();
        if (!block || block.startsWith("WEBVTT") || block.startsWith("X-TIMESTAMP-MAP")) continue;
        if (Math.abs(offset) > 0.01) block = block.replace(/^([\d:.]+)([ \t]+-->[ \t]+)([\d:.]+)/m, (_m, a, arrow, b) => vttStamp(vttSeconds(a) + offset) + arrow + vttStamp(vttSeconds(b) + offset));
        if (seen.has(block)) continue;
        seen.add(block);
        cues.push(block);
      }
    }
    return cues.some((c) => c.includes("-->")) ? "WEBVTT\n\n" + cues.join("\n\n") + "\n" : "";
  }

  FA.hls = { parseAttrs, isPlaylist, parsePlaylist, pickVariantIndex, pickAudio, matchVariant, address, clipSegments, rangeSegments, mergeVtt, byteRange };
  if (typeof module !== "undefined" && module.exports) module.exports = FA.hls;
})(globalThis);
