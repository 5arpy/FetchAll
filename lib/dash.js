// Plain (unencrypted, on-demand) DASH manifests -> the same segment lists the HLS
// engine downloads. Anything with ContentProtection is reported as encrypted and
// refused by the caller; live and multi-period manifests are refused too.
(function (root) {
  "use strict";
  const FA = (root.FA = root.FA || {});

  // ---------- a small XML reader (enough for MPD, no DOM needed) ----------
  const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
    if (e[0] !== "#") return ENT[e] || m;
    const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
  });
  const local = (n) => n.slice(n.indexOf(":") + 1);
  function parseXml(text) {
    const top = { name: "", attrs: {}, kids: [], text: "" };
    const stack = [top];
    const rx = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<[?!][^>]*>|<\/([^\s>]+)\s*>|<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
    let m;
    while ((m = rx.exec(text))) {
      const node = stack[stack.length - 1];
      if (m[1] !== undefined) node.text += m[1];
      else if (m[2] !== undefined) { if (stack.length > 1) stack.pop(); }
      else if (m[3] !== undefined) {
        const el = { name: local(m[3]), attrs: {}, kids: [], text: "" };
        const ax = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
        let a;
        while ((a = ax.exec(m[4]))) el.attrs[local(a[1])] = decode(a[2] !== undefined ? a[2] : a[3]);
        node.kids.push(el);
        if (!m[5]) stack.push(el);
      } else if (m[6] !== undefined) node.text += decode(m[6]);
    }
    return top.kids[0] || null;
  }
  const kids = (el, name) => (el ? el.kids.filter((k) => k.name === name) : []);
  const kid = (el, name) => kids(el, name)[0] || null;
  const has = (el, name) => el.name === name || el.kids.some((k) => has(k, name));

  // ---------- MPD ----------
  function seconds(iso) {
    const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/.exec(String(iso || ""));
    return m ? (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0) : 0;
  }
  function join(base, el) {
    const b = kid(el, "BaseURL");
    if (!b || !b.text.trim()) return base;
    try { return new URL(b.text.trim(), base).href; } catch { return base; }
  }
  const range = (s) => {
    const m = /^(\d+)-(\d+)$/.exec(s || "");
    return m ? { start: +m[1], end: +m[2] } : null;
  };
  function fill(template, vars) {
    return template.replace(/\$(\w*)(?:%0(\d+)d)?\$/g, (all, name, width) => {
      if (!name) return "$";
      if (vars[name] === undefined) return all;
      return width ? String(vars[name]).padStart(+width, "0") : String(vars[name]);
    });
  }
  const MAX_SEGMENTS = 20000;

  // levels: [AdaptationSet, Representation] (the Period may carry defaults too)
  function segmentsFor(levels, base, rep, periodSec) {
    const merged = (name) => {
      const found = levels.map((l) => kid(l, name)).filter(Boolean);
      if (!found.length) return null;
      const out = { attrs: Object.assign({}, ...found.map((f) => f.attrs)), kids: [] };
      for (const f of found) for (const k of f.kids) out.kids = out.kids.filter((x) => x.name !== k.name || x.from === f).concat([Object.assign(k, { from: f })]);
      return out;
    };
    const abs = (u) => {
      const x = new URL(u, base);
      if (x.protocol !== "http:" && x.protocol !== "https:") throw new Error("manifest names a non-web address");
      return x.href;
    };
    const tpl = merged("SegmentTemplate");
    if (tpl && tpl.attrs.media) {
      const a = tpl.attrs;
      const scale = +a.timescale || 1;
      const first = a.startNumber !== undefined ? +a.startNumber : 1;
      const vars = { RepresentationID: rep.id, Bandwidth: rep.bw };
      const segments = [];
      const add = (number, time, dur) => {
        if (segments.length >= MAX_SEGMENTS) throw new Error("too many segments");
        segments.push({ url: abs(fill(a.media, { ...vars, Number: number, Time: time })), dur: dur / scale, range: null });
      };
      const timeline = kid(tpl, "SegmentTimeline");
      if (timeline) {
        const S = kids(timeline, "S");
        let t = 0, n = first;
        S.forEach((s, i) => {
          if (s.attrs.t !== undefined) t = +s.attrs.t;
          const d = +s.attrs.d;
          if (!(d > 0)) return;
          let r = +s.attrs.r || 0;
          if (r < 0) {
            const next = S[i + 1] && S[i + 1].attrs.t !== undefined ? +S[i + 1].attrs.t : (+a.presentationTimeOffset || 0) + periodSec * scale;
            r = Math.max(0, Math.ceil((next - t) / d) - 1);
          }
          for (let k = 0; k <= r; k++) { add(n++, t, d); t += d; }
        });
      } else {
        const d = +a.duration;
        if (!(d > 0) || !(periodSec > 0)) return null;
        const count = Math.ceil((periodSec * scale) / d - 0.001);
        for (let k = 0; k < count; k++) add(first + k, k * d, Math.min(d, periodSec * scale - k * d));
      }
      const init = a.initialization ? { url: abs(fill(a.initialization, vars)), range: null } : null;
      return { init, segments };
    }
    const list = merged("SegmentList");
    if (list && kid(list, "SegmentURL")) {
      const dur = (+list.attrs.duration || 0) / (+list.attrs.timescale || 1);
      const i = kid(list, "Initialization");
      const init = i ? { url: abs(i.attrs.sourceURL || base), range: range(i.attrs.range) } : null;
      const segments = kids(list, "SegmentURL").slice(0, MAX_SEGMENTS).map((s) => ({ url: abs(s.attrs.media || base), dur, range: range(s.attrs.mediaRange) }));
      return { init, segments };
    }
    // one file per representation (SegmentBase or bare BaseURL): fetch it whole
    return levels.some((l) => kid(l, "BaseURL")) ? { init: null, segments: [{ url: abs(base), dur: periodSec, range: null }] } : null;
  }

  // -> { encrypted, live, periods, duration, video: [rep], audio: [rep] } or null if not an MPD
  function parseMpd(text, url) {
    const mpd = parseXml(String(text || ""));
    if (!mpd || mpd.name !== "MPD") return null;
    const out = { encrypted: "", live: mpd.attrs.type === "dynamic", periods: kids(mpd, "Period").length, duration: seconds(mpd.attrs.mediaPresentationDuration), video: [], audio: [], subs: [], skipped: { video: false, audio: false }, files: [] };
    if (has(mpd, "ContentProtection")) { out.encrypted = "ContentProtection"; return out; }
    if (out.live || out.periods !== 1) return out;
    const period = kid(mpd, "Period");
    const periodSec = seconds(period.attrs.duration) || out.duration;
    out.duration = periodSec;
    const base = join(join(url, mpd), period);
    for (const set of kids(period, "AdaptationSet")) {
      const setBase = join(base, set);
      for (const r of kids(set, "Representation")) {
        // a file named for one representation, usable or not: never a video of its own
        if (kid(r, "BaseURL")) out.files.push(join(setBase, r));
        const a = { ...set.attrs, ...r.attrs };
        const mime = String(a.mimeType || "").toLowerCase();
        const kind = String(set.attrs.contentType || mime.split("/")[0]).toLowerCase() || (a.width ? "video" : "audio");
        if (mime === "text/vtt") {
          const file = kid(r, "BaseURL") && join(setBase, r);
          if (file && /^https?:/i.test(file)) out.subs.push({ url: file, lang: a.lang || "", name: a.lang || "", group: "" });
          continue;
        }
        if (kind !== "video" && kind !== "audio") continue;
        if (mime && !/\/(mp4|iso\.segment)$/.test(mime)) { out.skipped[kind] = true; continue; } // only MP4 pieces can be joined
        const rep = { id: a.id || "", bw: +a.bandwidth || 0, w: +a.width || 0, h: +a.height || 0, lang: a.lang || "", main: kids(set, "Role").some((x) => x.attrs.value === "main") };
        const sg = segmentsFor([period, set, r], join(setBase, r), rep, periodSec);
        if (!sg || !sg.segments.length) { out.skipped[kind] = true; continue; }
        out[kind].push({ ...rep, ...sg });
      }
    }
    return out;
  }

  // Best representation within the quality cap; the lowest one if all are above it.
  function pickVideo(list, cap) {
    const sorted = list.slice().sort((a, b) => b.h - a.h || b.bw - a.bw);
    const limit = parseInt(cap, 10);
    return (limit > 0 && sorted.find((v) => v.h <= limit)) || (limit > 0 ? sorted[sorted.length - 1] : sorted[0]) || null;
  }
  const pickAudio = (list) => list.slice().sort((a, b) => (b.main - a.main) || b.bw - a.bw)[0] || null;

  FA.dash = { parseMpd, pickVideo, pickAudio, parseXml, seconds };
  if (typeof module !== "undefined" && module.exports) module.exports = FA.dash;
})(globalThis);
