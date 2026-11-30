// Small pure helpers: plain-language errors, names, folders, subtitles, tags.
// No DOM, no chrome APIs: unit-tested in tests/unit/words.test.js.
(function (root) {
  const FA = (root.FA = root.FA || {});

  // ---------- errors in plain words, with one thing to try ----------
  // first match wins: [test on "CODE message", plain title, one thing to try]
  const ERRORS = [
    [/^ENCRYPTED|drm/i, "This video is encrypted or protected (DRM).", "FetchAll never downloads protected video."],
    [/^HTML|web page instead/i, "The site sent a web page instead of the file.", "The link has probably expired: reload the page, press Play, then download again."],
    [/^PROGRAM|program or script/i, "The site sent a program, not a video.", "Nothing was saved. Do not trust this link."],
    [/^PIECE|one piece of a stream/i, "This is only one piece of a stream.", "Use the card marked Stream for this page instead."],
    [/^NO_AUDIO/i, "The sound could not be fetched, so nothing was saved.", "Reload the page, press Play, then download again."],
    [/^DISK|disk space/i, "There is not enough free disk space.", "Free some space or choose a smaller quality."],
    [/^REFUSED|local network/i, "FetchAll refused an address on your own computer or network.", "Public pages are not allowed to point downloads there."],
    [/sign-in header/i, "This stream wants a sign-in header, which FetchAll does not copy.", "Download it from the site's own download button, if it has one."],
    [/HTTP 40[13]\b|^FORBIDDEN|refused/i, "The site would not hand over the file.", "Reload the page, press Play for a few seconds, then try again."],
    [/HTTP 40[4]|HTTP 410|does not exist/i, "The file is no longer there.", "Reload the page and press Play to get a fresh link."],
    [/HTTP 429|throttl/i, "The site asks to slow down.", "Wait a few minutes, then press Retry."],
    [/HTTP 5\d\d/i, "The site has a problem right now.", "Try again in a few minutes."],
    [/^NETWORK|network|stalled|connection stopped|failed to fetch/i, "The connection dropped.", "Check your internet connection, then press Retry."],
    [/never started|SERVER_|USER_|FILE_|interrupted/i, "The browser did not finish the download.", "Check the browser's downloads page, then press Retry."],
    [/^UNSUPPORTED|not supported|^DASH/i, "FetchAll cannot save this kind of stream.", "Use Copy ffmpeg command, if you have ffmpeg."],
    [/^BLOB|memory/i, "This player keeps the video in its own memory.", "Download the card marked Stream instead."]
  ];
  function explain(code, message) {
    const hay = String(code || "") + " " + String(message || "");
    for (const [rx, title, tryThis] of ERRORS) {
      // the code must start the string for ^CODE tests; message tests run anywhere
      if (rx.test(hay)) return { title, tryThis, detail: String(message || "") };
    }
    return { title: "The download failed.", tryThis: "Reload the page, press Play, then try again.", detail: String(message || "") };
  }
  // failures that are worth trying again by themselves
  const retryLater = (code, message) => /^(NETWORK|THROTTLED)$/.test(code || "") || /segment network|stalled|connection stopped|HTTP (429|50\d)|NETWORK_|SERVER_FAILED/i.test(String(message || ""));

  // ---------- season / episode ----------
  const pad = (n) => String(n).padStart(2, "0");
  function episodeOf(title) {
    const t = String(title || "");
    let m = /\bS(\d{1,2})\s*[.\-_ ]?\s*E(\d{1,4})\b/i.exec(t) || /\bseason\s*(\d{1,2})\b[^\d]{0,20}?\bep(?:isode|\.)?\s*(\d{1,4})\b/i.exec(t) || /\b(\d{1,2})x(\d{2,3})\b/.exec(t);
    if (m) return { season: pad(+m[1]), episode: pad(+m[2]) };
    m = /\bep(?:isode|\.)?\s*#?(\d{1,4})\b/i.exec(t);
    return { season: "", episode: m ? pad(+m[1]) : "" };
  }

  // ---------- folder rules ----------
  // lines "video = Videos", "audio = Music", "example.com = Work/Example"
  const KINDS = ["video", "audio", "subtitle", "image", "document", "archive"];
  function kindOfExt(ext) {
    const e = String(ext || "").toLowerCase();
    if (/^(mp4|webm|mkv|mov|m4v|ts|ogv|flv|avi)$/.test(e)) return "video";
    if (/^(mp3|m4a|aac|ogg|opus|wav|flac)$/.test(e)) return "audio";
    if (/^(vtt|srt|txt)$/.test(e)) return "subtitle";
    if (/^(jpg|jpeg|png|gif|webp|avif|svg)$/.test(e)) return "image";
    if (/^(pdf|docx?|xlsx?|pptx?|epub|odt|csv|md|html)$/.test(e)) return "document";
    if (/^(zip|rar|7z|gz|tar)$/.test(e)) return "archive";
    return "";
  }
  function parseRules(text) {
    return String(text || "").split(/\r?\n/).slice(0, 40).map((line) => {
      const at = line.indexOf("=");
      if (at < 1) return null;
      const key = line.slice(0, at).trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
      const folder = line.slice(at + 1).trim();
      return key && folder ? { key: key.replace(/s$/, KINDS.includes(key.replace(/s$/, "")) ? "" : "s"), folder } : null;
    }).filter(Boolean);
  }
  // site rules win over type rules
  function folderFor(rulesText, host, ext) {
    const rules = parseRules(rulesText);
    const h = String(host || "").toLowerCase().replace(/:\d+$/, "");
    const site = rules.find((r) => r.key.includes(".") && (h === r.key || h.endsWith("." + r.key)));
    if (site) return site.folder;
    const kind = kindOfExt(ext);
    const type = rules.find((r) => r.key === kind);
    return type ? type.folder : "";
  }

  // ---------- sites left alone ----------
  // a guess from the address only: banking, payment and health sites start switched off
  const SENSITIVE = /(^|[.-])([a-z]*bank(ing)?|paypal|revolut|creditunion|brokerage|nhs|mychart|patientportal|healthportal|medicare)([.-]|$)|(^|\.)(wise|patient|clinic|hospital)(\.|$)/i;
  const hostList = (text) => String(text || "").toLowerCase().split(/[\s,]+/).map((s) => s.replace(/^https?:\/\//, "").replace(/\/.*$/, "")).filter(Boolean).slice(0, 300);
  const inList = (host, list) => list.some((h) => host === h || host.endsWith("." + h));
  // "" = on; otherwise why it is off
  function siteOff(host, settings) {
    const h = String(host || "").toLowerCase().replace(/:\d+$/, "");
    if (!h) return "";
    const s = settings || {};
    if (inList(h, hostList(s.offSites))) return "you";
    if (inList(h, hostList(s.onSites))) return "";
    return SENSITIVE.test(h) ? "sensitive" : "";
  }

  // ---------- ads and previews ----------
  // folded away, never removed
  function looksLikeAd(v) {
    const u = String((v && v.url) || "");
    if (/(^|[/.])(ads?|adserver|advert[a-z]*|preroll|vast|bumper|doubleclick|adsystem)([/._-]|$)/i.test(u.replace(/\?.*$/, ""))) return true;
    const d = +(v && v.duration) || 0;
    return (d > 0 && d <= 7) || /(^|[/_-])(preview|teaser|thumbnail|sprite|hover)([/._-]|$)/i.test(u.replace(/\?.*$/, ""));
  }

  // ---------- subtitles ----------
  const seconds = (s) => String(s).replace(",", ".").split(":").reduce((a, p) => a * 60 + parseFloat(p), 0) || 0;
  function parseCues(vtt) {
    const out = [];
    for (const block of String(vtt || "").replace(/\r\n?/g, "\n").split(/\n{2,}/)) {
      const lines = block.split("\n");
      const at = lines.findIndex((l) => l.includes("-->"));
      if (at < 0) continue;
      const [from, to] = lines[at].split("-->");
      const text = lines.slice(at + 1).join("\n").replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").trim();
      if (text) out.push({ start: seconds(from.trim()), end: seconds(to.trim().split(/\s+/)[0]), text });
    }
    return out;
  }
  function stamp(sec, sep) {
    const ms = Math.max(0, Math.round(sec * 1000));
    return pad(Math.floor(ms / 3600000)) + ":" + pad(Math.floor(ms / 60000) % 60) + ":" + pad(Math.floor(ms / 1000) % 60) + sep + String(ms % 1000).padStart(3, "0");
  }
  const shortTime = (sec) => { const s = Math.floor(sec); return (s >= 3600 ? Math.floor(s / 3600) + ":" + pad(Math.floor(s / 60) % 60) : Math.floor(s / 60)) + ":" + pad(s % 60); };
  const toSrt = (cues) => cues.map((c, i) => `${i + 1}\n${stamp(c.start, ",")} --> ${stamp(c.end, ",")}\n${c.text}\n`).join("\n");
  // plain text; rolling captions repeat lines, so a line is written once in a row
  function toTranscript(cues, times) {
    const out = [];
    let last = "";
    for (const c of cues) {
      for (const line of c.text.split("\n")) {
        const t = line.trim();
        if (!t || t === last) continue;
        last = t;
        out.push(times ? `[${shortTime(c.start)}] ${t}` : t);
      }
    }
    return out.join("\n") + "\n";
  }
  // "format": vtt | srt | txt | timed
  function convertSubs(vtt, format) {
    if (format === "srt") return { text: toSrt(parseCues(vtt)), ext: "srt", type: "application/x-subrip" };
    if (format === "txt" || format === "timed") return { text: toTranscript(parseCues(vtt), format === "timed"), ext: "txt", type: "text/plain;charset=utf-8" };
    return { text: vtt, ext: "vtt", type: "text/vtt" };
  }
  // "1:02:03", "62:03" or "75" -> seconds; "" or junk -> 0
  const parseTime = (s) => (/^\s*\d+(:\d{1,2}){0,2}(\.\d+)?\s*$/.test(String(s)) ? seconds(String(s).trim()) : 0);

  // ---------- size estimate as a range ----------
  function sizeRange(bytes, fmt) {
    if (!(bytes > 0)) return "";
    const a = fmt(bytes * 0.85), b = fmt(bytes * 1.1);
    return a === b ? "about " + a : "about " + a + " to " + b;
  }

  // ---------- ID3v2.3 tag for MP3 ----------
  function id3(tags) {
    const frames = [];
    const frame = (id, body) => {
      const head = new Uint8Array(10);
      for (let i = 0; i < 4; i++) head[i] = id.charCodeAt(i);
      new DataView(head.buffer).setUint32(4, body.length);
      frames.push(head, body);
    };
    const utf16 = (s) => {
      const out = new Uint8Array(2 + s.length * 2);
      out[0] = 0xff; out[1] = 0xfe;
      for (let i = 0; i < s.length; i++) { out[2 + i * 2] = s.charCodeAt(i) & 255; out[3 + i * 2] = s.charCodeAt(i) >> 8; }
      return out;
    };
    const join = (parts) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length; } return out; };
    for (const [id, value] of [["TIT2", tags.title], ["TPE1", tags.artist], ["TALB", tags.album], ["TRCK", tags.track]]) {
      const v = String(value || "").slice(0, 300);
      if (v) frame(id, join([Uint8Array.of(1), utf16(v)]));
    }
    const c = tags.cover;
    if (c && c.data && c.data.length < 2_000_000 && /^image\/(jpeg|png)$/.test(c.type)) {
      const mime = Uint8Array.from(c.type, (ch) => ch.charCodeAt(0));
      frame("APIC", join([Uint8Array.of(0), mime, Uint8Array.of(0, 3, 0), c.data]));
    }
    if (!frames.length) return new Uint8Array(0);
    const body = join(frames);
    const head = Uint8Array.of(0x49, 0x44, 0x33, 3, 0, 0, (body.length >> 21) & 127, (body.length >> 14) & 127, (body.length >> 7) & 127, body.length & 127);
    return join([head, body]);
  }

  // ---------- is the file what its name says? ----------
  const MAGIC = {
    pdf: (h) => h.startsWith("%PDF"), zip: (h) => h.startsWith("PK"), docx: (h) => h.startsWith("PK"), xlsx: (h) => h.startsWith("PK"), pptx: (h) => h.startsWith("PK"), epub: (h) => h.startsWith("PK"),
    png: (h) => h.startsWith("\x89PNG"), jpg: (h) => h.startsWith("\xff\xd8"), jpeg: (h) => h.startsWith("\xff\xd8"), gif: (h) => h.startsWith("GIF8"),
    mp4: (h) => /^....(ftyp|moov|mdat|free|styp|moof|wide|skip)/s.test(h), m4a: (h) => /^....(ftyp|moov|mdat|free)/s.test(h),
    webm: (h) => h.startsWith("\x1a\x45\xdf\xa3"), mp3: (h) => h.startsWith("ID3") || (h.charCodeAt(0) === 0xff && (h.charCodeAt(1) & 0xe0) === 0xe0)
  };
  // "" when fine or unknown; otherwise a sentence
  function nameMismatch(ext, head) {
    const test = MAGIC[String(ext || "").toLowerCase()];
    if (!test || !head || head.length < 12) return "";
    const h = String.fromCharCode(...head.subarray(0, 16));
    if (test(h)) return "";
    if (h.startsWith("MZ")) return "Warning: this file is named ." + ext + " but is a program. Do not open it.";
    return "Warning: the content does not look like a ." + ext + " file.";
  }
  const PROGRAM_EXT = /^(exe|msi|bat|cmd|com|scr|ps1|vbs|js|jse|wsf|hta|lnk|reg|jar|apk|app|dmg|pkg|deb|rpm|sh|appimage)$/i;

  // ---------- podcast feeds (RSS and Atom) without a DOM, for the background check ----------
  const FEED_CAP = 20;
  const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  const unentity = (s) => s.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (all, e) => {
    if (e[0] !== "#") return ENT[e.toLowerCase()];
    const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
  });
  function feedItems(xml) {
    const out = [];
    const title = (block) => {
      const m = /<title(?:\s[^>]*)?>\s*(?:<!\[CDATA\[([\s\S]*?)\]\]>|([\s\S]*?))\s*<\/title>/i.exec(block);
      return m ? (m[1] !== undefined ? m[1] : unentity(m[2])).trim().slice(0, 200) : "";
    };
    for (const m of String(xml).matchAll(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi)) {
      const block = m[0];
      const tag = m[1].toLowerCase() === "item" ? /<enclosure\b[^>]*>/i.exec(block) : /<link\b[^>]*\brel=["']enclosure["'][^>]*>/i.exec(block);
      const url = tag && /\s(?:url|href)=["']([^"']+)["']/i.exec(tag[0]);
      if (!url) continue;
      out.push({ url: unentity(url[1]), title: title(block) });
      if (out.length >= 300) break;
    }
    return out;
  }

  FA.words = { feedItems, FEED_CAP, explain, retryLater, episodeOf, kindOfExt, parseRules, folderFor, siteOff, hostList, looksLikeAd, parseCues, toSrt, toTranscript, convertSubs, shortTime, parseTime, sizeRange, id3, nameMismatch, PROGRAM_EXT };
  if (typeof module !== "undefined" && module.exports) module.exports = FA.words;
})(globalThis);
