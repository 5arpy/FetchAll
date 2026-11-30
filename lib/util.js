// FetchAll shared helpers: names, titles, media classification, safe shell
// commands, library record vetting. Classic script: works in the service
// worker (importScripts), extension pages (<script>) and Node tests (require).
(function (root) {
  const FA = (root.FA = root.FA || {});

  const AUDIO_EXT = ["mp3", "m4a", "wav", "ogg", "oga", "aac", "opus", "flac"];
  const VIDEO_EXT = ["mp4", "m4v", "webm", "mov", "mkv", "ogv", "flv", "avi"];
  const SEGMENT_EXT = ["ts", "m2ts", "m4s", "cmfv", "cmfa", "m4f"];
  const IMAGE_EXT = ["jpg", "jpeg", "png", "gif", "webp", "avif", "svg", "bmp", "ico", "tif", "tiff", "heic"];
  const DOC_EXT = ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp", "rtf", "txt", "csv", "epub", "md", "json", "xml"];
  const ARCHIVE_EXT = ["zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz", "dmg", "iso", "apk", "exe", "msi", "deb", "rpm"];

  function hostOf(u) {
    try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; }
  }
  function isHttp(u) {
    return typeof u === "string" && /^https?:\/\//i.test(u);
  }
  function pathOf(u) {
    try { return new URL(u).pathname; } catch { return String(u || "").split(/[?#]/)[0]; }
  }
  function pathExt(u) {
    const m = pathOf(u).toLowerCase().match(/\.([a-z0-9]{2,5})$/);
    return m ? m[1] : "";
  }
  function baseName(u) {
    return pathOf(u).split("/").pop().toLowerCase();
  }

  // Numbered pieces fetched by a player script ("chunk_00012.aac",
  // "720p-000031.mp4"). Only trusted when the request came from XHR/fetch:
  // a <video src="episode-12.mp4"> is a real file.
  function looksLikeSegmentName(u) {
    const base = baseName(u);
    return /(^|[-_.])\d{1,7}\.(aac|mp3|ac3|ec3|mp4|m4a|m4v|webm|vtt|webvtt)$/.test(base) ||
      /^(init|seg|segment|chunk|frag|fragment|media)([-_.]?\d+)?([-_.][\w-]*)?\.[a-z0-9]+$/.test(base) ||
      /[-_.](seg|segment|chunk|frag|fragment)[-_]?\d+/.test(base) ||
      // packager names such as "...-video-init.mp4" and "...-1000k-s15.mp4"
      /[-_.]init\.(mp4|m4s|m4a|m4v|webm)$/.test(base) || /[-_]s\d{1,6}\.(mp4|m4a|m4v)$/.test(base);
  }

  // Decide what a URL / response is. `segment` marks pieces of a stream, which
  // must never be listed as videos of their own.
  //   opts.xhr: the request came from script (fetch/XHR), not a media element
  function classify(url, contentType, opts) {
    const ct = String(contentType || "").toLowerCase().split(";")[0].trim();
    const full = String(url || "");
    const ext = pathExt(full);
    const none = { type: null, segment: false };
    if (ct.startsWith("image/") || ct === "text/html" || ct === "text/css" || ct.includes("javascript")) return none;
    if (/mpegurl/.test(ct) || /\.m3u8(?=$|[?#&])/i.test(full)) return { type: "hls", segment: false };
    if (/dash\+xml/.test(ct) || /\.mpd(?=$|[?#&])/i.test(full)) return { type: "dash", segment: false };
    if (/mp2t|iso\.segment|text\/vtt/.test(ct) || SEGMENT_EXT.includes(ext) || ext === "vtt") return { type: null, segment: true };
    const mediaLike = VIDEO_EXT.includes(ext) || AUDIO_EXT.includes(ext) || /^(video|audio)\//.test(ct);
    if (mediaLike) {
      const base = baseName(full);
      // "segment-intro.mp4" in a player element is a real video: without a script request
      // the name needs a number (or to be just "init"/"seg") to count as a piece
      const piece = /^(init|seg|segment|chunk|frag|fragment)([-_.]?\d+)?([-_.][\w-]*)?\.[a-z0-9]+$/.test(base) &&
        ((opts && opts.xhr) || /^(init|seg|segment|chunk|frag|fragment)\./.test(base) || /\d/.test(base.replace(/\.[a-z0-9]+$/, "")));
      const strong = piece || /[-_.](seg|segment|chunk|frag|fragment)[-_]?\d+/.test(base);
      if (strong || (opts && opts.xhr && looksLikeSegmentName(full))) return { type: null, segment: true };
      // Range-addressed pieces (".../range/0-99999", "?range=0-99999", "bytes=")
      if (opts && opts.xhr && /[?&](range|bytes)=\d+-\d+/i.test(full)) return { type: null, segment: true };
    }
    if (ct.startsWith("audio/")) return { type: "audio", segment: false };
    if (ct.startsWith("video/")) return { type: ct.includes("webm") ? "webm" : "mp4", segment: false };
    if (ext === "webm") return { type: "webm", segment: false };
    if (AUDIO_EXT.includes(ext)) return { type: "audio", segment: false };
    if (VIDEO_EXT.includes(ext)) return { type: "mp4", segment: false };
    return none;
  }

  // Broad resource kind for the "page files" grabber.
  function kindOf(url, hint) {
    const ext = pathExt(url);
    if (hint === "image" || IMAGE_EXT.includes(ext) || /^data:image\//i.test(String(url))) return "image";
    if (hint === "video" || VIDEO_EXT.includes(ext) || ext === "m3u8" || ext === "mpd") return "video";
    if (hint === "audio" || AUDIO_EXT.includes(ext)) return "audio";
    if (DOC_EXT.includes(ext)) return "document";
    if (ARCHIVE_EXT.includes(ext)) return "archive";
    return "link";
  }

  // File extension for a progressive (single file) download.
  function extFor(url, type, contentType) {
    const ext = pathExt(url);
    if (VIDEO_EXT.includes(ext) || AUDIO_EXT.includes(ext)) return ext;
    const ct = String(contentType || "").toLowerCase().split(";")[0].trim();
    const map = {
      "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov", "video/x-matroska": "mkv",
      "video/ogg": "ogv", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/ogg": "ogg",
      "audio/wav": "wav", "audio/aac": "aac", "audio/webm": "webm", "audio/flac": "flac"
    };
    if (map[ct]) return map[ct];
    if (type === "webm") return "webm";
    return type === "audio" ? "mp3" : "mp4";
  }

  // ---------- where an address points ----------
  function isPrivate(url) {
    let h = "";
    try { h = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, ""); } catch { return false; }
    if (h === "localhost" || /\.(localhost|local|internal|lan|home\.arpa)$/.test(h)) return true;
    if (h.includes(":")) return h === "::1" || h === "::" || /^(fc|fd|fe[89ab])/.test(h) || h.startsWith("::ffff:");
    const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(h);
    if (!m) return false;
    const a = +m[1], b = +m[2];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  // a public web page naming something on this computer or the local network
  const leaksInward = (url, pageUrl) => isHttp(pageUrl) && isPrivate(url) && !isPrivate(pageUrl);
  // roughly "the same website": the same origin host, or the same last two (or three) labels
  function sameSite(a, b) {
    const x = hostOf(a), y = hostOf(b);
    if (!x || !y) return false;
    if (x === y) return true;
    if (/^[\d.]+$|:/.test(x + y)) return false;
    const site = (h) => { const p = h.split("."); const n = p.length > 2 && p[p.length - 2].length <= 3 && p[p.length - 1].length === 2 ? 3 : 2; return p.slice(-n).join("."); };
    return site(x) === site(y);
  }
  // The same file served by another host of one site (stream hosts rotate between CDNs).
  // Only a long path counts: a short one like /v/index.m3u8 says nothing about the content.
  function sameOnMirror(a, b) {
    try {
      const x = new URL(a), y = new URL(b);
      return x.pathname.length >= 60 && x.pathname === y.pathname && sameSite(a, b);
    } catch { return false; }
  }
  // Query parameters that grant access: removed from addresses that are kept or shared.
  const TOKEN_PARAM = /^(token|access_token|auth|authorization|sig|signature|sign|apikey|api_key|key|key-pair-id|policy|expires|expiry|exp|hdnts|hdnea|hdntl|session|sessionid|sid|jwt|hmac|md5|hash|secure|ticket|x-amz-.*|x-goog-.*)$/i;
  function stripTokens(url) {
    if (!isHttp(url)) return url || "";
    try {
      const u = new URL(url);
      u.username = ""; u.password = "";
      for (const k of [...u.searchParams.keys()]) if (TOKEN_PARAM.test(k)) u.searchParams.delete(k);
      return u.href;
    } catch { return url; }
  }
  function stripRecord(r) {
    const out = { ...r };
    for (const k of ["url", "mediaUrl", "masterUrl", "audioUrl", "pageUrl", "poster", "chaptersUrl"]) if (out[k]) out[k] = stripTokens(out[k]);
    return out;
  }

  // ---------- titles and file names ----------
  const flat = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  // host: the page's host, used to drop a trailing "- Name of this website"
  function cleanTitle(name, host) {
    let s = String(name || "").trim().replace(/\s+/g, " ");
    s = s.replace(/^file\s+\d+\s*[-–—|:]\s*/i, "");
    s = s.replace(/^File:\s*(?=\S+.*\.[a-z0-9]{2,5}\b)/i, "");
    s = s.replace(/\s*:\s*Free Download, Borrow,? and Streaming\b.*$/i, "");
    const h = flat(host);
    for (let i = 0; h && i < 3; i++) {
      const m = /^(.*\S)\s+[-–—|·]\s+([^-–—|·]{2,40})$/.exec(s);
      if (!m || m[1].length < 4) break;
      const words = m[2].toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
      const names = h.includes(flat(m[2])) || (words.length && words.every((w) => h.includes(w))) || /^(MDN|MDN Web Docs|Internet Archive|Wikimedia Commons)$/i.test(m[2]);
      if (!names) break;
      s = m[1];
    }
    return s.trim().slice(0, 180);
  }
  function isJunkTitle(s) {
    s = String(s || "").trim().replace(/\.mp4$/i, "");
    return !s || s.length < 4 ||
      /^(file\s+\d+.*|video|videos|watch|player|home|index|master|playlist|embed(\b.*)?|stream(ing)?)$/i.test(s);
  }
  function pickBestTitle(candidates, host) {
    const list = (candidates || []).map((c) => cleanTitle(c, host)).filter(Boolean);
    let best = "";
    for (const c of list) if (!isJunkTitle(c) && c.length > best.length) best = c;
    return best || list.sort((a, b) => b.length - a.length)[0] || "";
  }
  function stripMediaExt(name) {
    return String(name || "").replace(/\.(mp4|m4v|ts|webm|mkv|mov|ogv|flv|avi|m3u8|mpd|mp3|m4a|aac|wav|ogg|oga|opus|flac)$/i, "");
  }
  function nameFromUrl(url) {
    let last = pathOf(url).split("/").filter(Boolean).pop() || "video";
    try { last = decodeURIComponent(last); } catch { /* keep encoded */ }
    return stripMediaExt(last) || "video";
  }

  // One path component that every OS and chrome.downloads accept.
  const INVISIBLE = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g;
  function safeName(name, max) {
    let s = String(name == null ? "" : name)
      .replace(INVISIBLE, "")
      .replace(/[\\/:*?"<>|~]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const chars = Array.from(s).slice(0, max || 150);
    const utf8 = new TextEncoder();
    while (utf8.encode(chars.join("")).length > 200) chars.pop();
    s = chars.join("");
    s = s.replace(/^[.\s]+|[.\s]+$/g, "");
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(s)) s = "_" + s;
    return s || "video";
  }
  function safeFolder(folder) {
    return String(folder || "")
      .split(/[\\/]+/)
      .map((p) => p.trim())
      .filter((p) => p && p !== "." && p !== "..")
      .map((p) => safeName(p, 60))
      .slice(0, 4)
      .join("/");
  }
  // {title} {host} {date} {quality} {ext}-free stem; unknown tokens stay literal.
  function applyTemplate(template, vars) {
    const out = String(template || "{title}").replace(/\{(title|host|date|quality|time|season|episode)\}/g, (_, k) => String((vars && vars[k]) || ""));
    return safeName(out.replace(/\s*[-_ ]\s*$/, ""));
  }
  // Downloads-relative path: "<folder>/<stem>.<ext>"
  function savePath(folder, stem, ext) {
    const f = safeFolder(folder);
    const name = safeName(stripMediaExt(stem)) + (ext ? "." + ext : "");
    return f ? f + "/" + name : name;
  }

  // ---------- ffmpeg commands ----------
  // The URL, referer and title all come from the web page, and the user pastes
  // the result into a shell: nothing in them may break out of the quotes or be
  // expanded by bash, zsh, fish, PowerShell or cmd.
  function shellUrl(u) {
    let href = "";
    try { href = new URL(u).href; } catch { return '""'; }
    if (!/^https?:/i.test(href)) return '""';
    // new URL() already percent-encodes spaces, quotes and non-ASCII
    // (including typographic quotes PowerShell treats as delimiters).
    // cmd.exe expands %NAME%: a "%" that starts no real escape is written as
    // %25, which breaks up the name without changing a valid address.
    return '"' + href.replace(/%(?![0-9a-fA-F]{2})|%(?=[A-Za-z_()]{2,}%)/g, "%25").replace(/["$`\\!\s]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")) + '"';
  }
  function shellName(name) {
    let s = safeName(name).replace(/["$`%!'“”„‘’‚‛^&;()]/g, "");
    if (s.startsWith("-")) s = "_" + s;
    return '"' + (s || "video.mp4") + '"';
  }
  // o: {url, referer, outName, scale720, audioUrl}
  function ffmpegCommand(o) {
    const ref = isHttp(o.referer) ? `-referer ${shellUrl(o.referer)} ` : "";
    const inputs = `-i ${shellUrl(o.url)}` + (o.audioUrl ? ` ${ref}-i ${shellUrl(o.audioUrl)} -map 0:v:0 -map 1:a:0` : "");
    const codec = o.scale720 ? "-vf scale=-2:720 -c:a copy" : "-c copy";
    return `ffmpeg ${ref}${inputs} ${codec} ${shellName(o.outName || "video.mp4")}`;
  }
  // Merge two local files (video-only + audio-only) the extension saved.
  function ffmpegMergeLocal(videoName, audioName, outName) {
    return `ffmpeg -i ${shellName(videoName)} -i ${shellName(audioName)} -map 0:v:0 -map 1:a:0 -c copy ${shellName(outName)}`;
  }

  // ---------- formatting ----------
  function fmtDur(s) {
    if (!s || s <= 0 || !isFinite(s)) return "—";
    s = Math.round(s);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    const two = (n) => String(n).padStart(2, "0");
    return h ? `${h}:${two(m)}:${two(r)}` : `${m}:${two(r)}`;
  }
  function fmtSize(b) {
    if (!b || b <= 0) return "";
    if (b >= 1e9) return (b / 1e9).toFixed(2) + " GB";
    if (b >= 1e6) return (b / 1e6).toFixed(1) + " MB";
    return Math.max(1, Math.round(b / 1e3)) + " KB";
  }
  function escapeHtml(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function newId(prefix) {
    let rnd = "";
    try {
      const a = new Uint32Array(2);
      (root.crypto || globalThis.crypto).getRandomValues(a);
      rnd = a[0].toString(36) + a[1].toString(36);
    } catch { rnd = Math.random().toString(36).slice(2, 10); }
    return (prefix || "x") + Date.now().toString(36) + rnd.slice(0, 8);
  }
  // ---------- naming a whole batch ----------
  const NUMBERED = /(?:\b(?:episode|episodul|ep\.?|s\d{1,2}\s?e|\d{1,2}x|e)[\s._#-]*|\s[-–#]\s*)(\d{1,4})\b/i;
  const numberIn = (name) => { const m = NUMBERED.exec(name || ""); return m ? Number(m[1]) : null; };
  // what to offer: the shared name, and the numbers the names already carry
  function seriesGuess(names) {
    const first = String(names[0] || "");
    const base = first.replace(new RegExp(NUMBERED.source + ".*$", "i"), "").replace(/[\s\-–_:|.#]+$/, "") || first;
    const own = names.map(numberIn);
    const keep = own.every((n) => n !== null) && new Set(own).size === own.length;
    return { base, start: own[0] || 1, keep };
  }
  // "Show" + 7 -> "Show - 07"; a {n} in the name says where the number goes
  function seriesNames(names, { base, start = 1, keep = false } = {}) {
    const numbers = names.map((n, i) => (keep && numberIn(n) !== null ? numberIn(n) : start + i));
    const width = Math.max(2, String(Math.max(...numbers)).length);
    return numbers.map((n) => {
      const num = String(n).padStart(width, "0");
      const name = String(base || "").trim();
      return name.includes("{n}") ? name.split("{n}").join(num) : (name ? name + " - " : "") + num;
    });
  }

  function estBytes(bw, dur) { return (bw > 0 && dur > 0) ? Math.round((bw / 8) * dur) : 0; }

  // base64 for moving bytes through extension messaging (JSON-only channel).
  function bytesToB64(bytes) {
    let s = "";
    const CH = 0x8000;
    for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    return btoa(s);
  }
  function b64ToBytes(b64) {
    const s = atob(b64);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  // ---------- library records (also used to vet imported files) ----------
  const TYPES = ["hls", "dash", "mp4", "webm", "audio", "file"];
  const STATUSES = ["queued", "downloading", "done", "error"];
  const str = (v, n) => String(v == null ? "" : v).slice(0, n);
  const num = (v) => (Number.isFinite(+v) && +v > 0 ? +v : 0);
  // no control characters: these strings end up in info files and commands
  const http = (v) => (isHttp(v) && !/[\u0000-\u001f]/.test(v) ? str(v, 4096) : "");

  // which stream of a master was meant (needed again for retries and re-downloads)
  const picks = (r) => ({
    partial: !!r.partial,
    height: num(r.height), bandwidth: num(r.bandwidth), sepAudio: !!r.sepAudio,
    audioLang: str(r.audioLang, 40), audioName: str(r.audioName, 80), audioOnly: !!r.audioOnly,
    chaptersUrl: http(r.chaptersUrl), allAudio: !!r.allAudio
  });

  // `keep` keeps id/status (records we wrote ourselves); imports get fresh ids
  // and start queued.
  function sanitizeQueueItem(it, keep) {
    if (!it || typeof it !== "object" || !isHttp(it.mediaUrl || it.url)) return null;
    const mediaUrl = str(it.mediaUrl || it.url, 4096);
    const status = keep && STATUSES.includes(it.status) ? it.status : "queued";
    return {
      id: keep && /^[\w-]{1,40}$/.test(it.id || "") ? it.id : newId("q"),
      url: http(it.url) || mediaUrl,
      mediaUrl,
      masterUrl: http(it.masterUrl),
      audioUrl: http(it.audioUrl),
      pageUrl: http(it.pageUrl),
      filename: safeName(stripMediaExt(it.filename || nameFromUrl(mediaUrl))),
      type: TYPES.includes(it.type) ? it.type : (classify(mediaUrl).type || "mp4"),
      poster: http(it.poster),
      duration: num(it.duration),
      host: str(it.host, 200) || hostOf(it.pageUrl) || hostOf(mediaUrl),
      qualityLabel: str(it.qualityLabel, 80),
      ...picks(it),
      estSize: num(it.estSize),
      frameId: Number.isInteger(it.frameId) && it.frameId >= 0 ? it.frameId : null,
      tabId: keep && Number.isInteger(it.tabId) ? it.tabId : null,
      addedAt: num(it.addedAt) || Date.now(),
      status,
      error: status === "error" ? str(it.error, 200) : "",
      downloadId: keep && Number.isInteger(it.downloadId) ? it.downloadId : null,
      owner: keep && it.owner && typeof it.owner === "object" ? { panelId: str(it.owner.panelId, 60), tabId: Number.isInteger(it.owner.tabId) ? it.owner.tabId : -1 } : null,
      autostart: keep && Number.isInteger(it.autostart) ? it.autostart : null,
      interrupted: keep ? !!it.interrupted : false,
      hold: !!it.hold,
      private: keep ? !!it.private : false,
      from: num(it.from), to: num(it.to),
      tags: it.tags && typeof it.tags === "object" ? { title: str(it.tags.title, 300), artist: str(it.tags.artist, 200), album: str(it.tags.album, 200), track: str(it.tags.track, 8), cover: http(it.tags.cover) } : null,
      result: keep && it.result && typeof it.result === "object"
        ? { outName: str(it.result.outName, 300), size: num(it.result.size), via: str(it.result.via, 60), notes: Array.isArray(it.result.notes) ? it.result.notes.slice(0, 6).map((n) => str(n, 300)) : [] }
        : null
    };
  }
  // A finished download reports its full local path. Only the file's name is kept:
  // the rest is the user's private folder layout and would travel with exports.
  const fileOnly = (f, done) => {
    const s = String(f == null ? "" : f);
    return done || /^([a-z]:[\\/]|[\\/])/i.test(s) ? s.split(/[\\/]/).pop() : s;
  };
  // 3.x stored the path with its separators already turned into spaces
  const mangledPath = (f) => /^([A-Z] Users |(home|Users) \S+ .*Downloads |FetchAll )/.test(String(f || ""));
  function cleanOldName(h) {
    if (!h || !mangledPath(h.filename)) return h;
    const ext = (/\.[a-z0-9]{2,5}$/i.exec(h.filename) || [""])[0];
    return { ...h, filename: nameFromUrl(h.url) + ext };
  }
  function sanitizeHistory(h) {
    if (!h || typeof h !== "object" || !isHttp(h.url)) return null;
    return {
      id: /^[\w-]{1,40}$/.test(h.id || "") ? h.id : newId("h"),
      url: str(h.url, 4096),
      masterUrl: http(h.masterUrl),
      ...picks(h),
      pageUrl: http(h.pageUrl),
      filename: safeName(fileOnly(h.filename, h.status === "done")),
      type: TYPES.includes(h.type) ? h.type : (classify(h.url).type || "mp4"),
      host: str(h.host, 200),
      size: num(h.size),
      via: str(h.via, 60),
      status: h.status === "done" ? "done" : "error",
      error: str(h.error, 200),
      notes: Array.isArray(h.notes) ? h.notes.slice(0, 6).map((n) => str(n, 300)) : [],
      date: num(h.date) || Date.now(),
      downloadId: Number.isInteger(h.downloadId) ? h.downloadId : null,
      sha256: /^[0-9a-f]{64}$/.test(h.sha256 || "") ? h.sha256 : "",
      labels: (Array.isArray(h.labels) ? h.labels : []).slice(0, 10).map((t) => str(t, 30).trim()).filter(Boolean)
    };
  }
  const SETTINGS_DEFAULT = {
    autoHls: true, hideSmall: false, minDur: 0, template: "{title}", saveFolder: "FetchAll",
    batchMode: "seq", batchConc: 2, qualityCap: 0, clipMin: 0, saveSubs: false, saveMeta: false, stripTokens: false,
    theme: "auto", textSize: 100, simple: false, badge: true, notifyDone: true, conflict: "uniquify", folderRules: "",
    subFormat: "vtt", ownTab: false, speedLimit: 0, safeMode: false, clickToScan: false, offSites: "", onSites: "",
    clearOnStart: false, foldAds: true, siteQuality: true, checkUpdates: false
  };
  // "v3.4.0" -> "3.4.0"; anything that is not a plain version -> ""
  const releaseVersion = (tag) => (/^v?(\d{1,4}(?:\.\d{1,4}){0,3})$/i.exec(String(tag || "").trim()) || [])[1] || "";
  function newerVersion(latest, current) {
    const a = releaseVersion(latest).split("."), b = releaseVersion(current).split(".");
    if (!a[0]) return false;
    for (let i = 0; i < 4; i++) if ((+a[i] || 0) !== (+b[i] || 0)) return (+a[i] || 0) > (+b[i] || 0);
    return false;
  }
  function sanitizeSettings(s) {
    s = s && typeof s === "object" ? s : {};
    const d = SETTINGS_DEFAULT;
    const int = (v, lo, hi, def) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def; };
    return {
      autoHls: s.autoHls === undefined ? d.autoHls : !!s.autoHls,
      hideSmall: !!s.hideSmall,
      minDur: int(s.minDur, 0, 36000, 0),
      template: str(s.template || d.template, 120),
      saveFolder: s.saveFolder === undefined ? d.saveFolder : safeFolder(s.saveFolder),
      batchMode: s.batchMode === "par" ? "par" : "seq",
      batchConc: int(s.batchConc, 1, 5, 2),
      qualityCap: [0, 2160, 1440, 1080, 720, 480, 360].includes(+s.qualityCap) ? +s.qualityCap : 0,
      clipMin: int(s.clipMin, 0, 600, 0),
      saveSubs: !!s.saveSubs,
      saveMeta: !!s.saveMeta,
      stripTokens: !!s.stripTokens,
      theme: ["auto", "dark", "light", "contrast"].includes(s.theme) ? s.theme : d.theme,
      textSize: [100, 115, 130, 150].includes(+s.textSize) ? +s.textSize : d.textSize,
      simple: !!s.simple,
      badge: s.badge === undefined ? d.badge : !!s.badge,
      notifyDone: s.notifyDone === undefined ? d.notifyDone : !!s.notifyDone,
      conflict: ["uniquify", "overwrite", "skip"].includes(s.conflict) ? s.conflict : d.conflict,
      folderRules: str(s.folderRules, 2000),
      subFormat: ["vtt", "srt", "txt", "timed"].includes(s.subFormat) ? s.subFormat : d.subFormat,
      ownTab: !!s.ownTab,
      speedLimit: int(s.speedLimit, 0, 100000, 0),
      safeMode: !!s.safeMode,
      clickToScan: !!s.clickToScan,
      offSites: str(s.offSites, 5000),
      onSites: str(s.onSites, 5000),
      clearOnStart: !!s.clearOnStart,
      checkUpdates: !!s.checkUpdates,
      foldAds: s.foldAds === undefined ? d.foldAds : !!s.foldAds,
      siteQuality: s.siteQuality === undefined ? d.siteQuality : !!s.siteQuality
    };
  }

  // Query parameters that only prove access or defeat caches. Any other parameter may be
  // what tells one video from another (?id=12), so it counts.
  const ROTATING_PARAM = /^(t|st|ts|e|nonce|rnd|rand|cb|_|tkn|verify|wmsauthsign)$/i;
  function identity(url) {
    const s = String(url).split("#")[0], i = s.indexOf("?");
    if (i < 0) return s;
    const keep = s.slice(i + 1).split("&").filter((p) => { const k = p.split("=")[0]; return k && !TOKEN_PARAM.test(k) && !ROTATING_PARAM.test(k); }).sort();
    return s.slice(0, i) + (keep.length ? "?" + keep.join("&") : "");
  }
  // Short stable id of a segment list: addresses without access tokens, byte ranges, lengths.
  function fingerprint(segments) {
    let h = 2166136261;
    for (const s of segments) {
      const text = identity(s.url) + (s.range ? "@" + s.range.start + "-" + s.range.end : "") + "#" + (s.dur || 0) + "\n";
      for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    }
    return segments.length + "-" + (h >>> 0).toString(36);
  }

  const pieceName = (s) => String(s.url).split("?")[0].split("/").pop() + (s.range ? "@" + s.range.start + "-" + s.range.end : "") + "#" + (s.dur || 0);

  FA.util = {
    pieceName,
    fingerprint,
    AUDIO_EXT, VIDEO_EXT, IMAGE_EXT, DOC_EXT, ARCHIVE_EXT,
    hostOf, isHttp, pathOf, pathExt, classify, looksLikeSegmentName, kindOf, extFor,
    cleanTitle, isJunkTitle, pickBestTitle, nameFromUrl, stripMediaExt,
    safeName, safeFolder, applyTemplate, savePath, ffmpegCommand, ffmpegMergeLocal, shellUrl, shellName,
    cleanOldName, releaseVersion, newerVersion, isPrivate, leaksInward, sameSite, sameOnMirror, stripTokens, stripRecord, fmtDur, fmtSize, escapeHtml, newId, estBytes, numberIn, seriesGuess, seriesNames, bytesToB64, b64ToBytes,
    sanitizeQueueItem, sanitizeHistory, sanitizeSettings, SETTINGS_DEFAULT
  };
  if (typeof module !== "undefined" && module.exports) module.exports = FA.util;
})(globalThis);
