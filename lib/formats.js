// FetchAll formats: pure builders for the Files and More tools (ZIP, CSV,
// Markdown, reader HTML, EPUB, citations, calendar, WARC, diff, link tidying).
// No DOM, no network. Every input comes from a web page and is treated as hostile.
(function (root) {
  const FA = (root.FA = root.FA || {});
  const U = FA.util || (typeof require === "function" ? require("./util.js") : null);
  const enc = new TextEncoder();
  const bytes = (x) => (typeof x === "string" ? enc.encode(x) : x);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const xml = (s) => esc(String(s == null ? "" : s).replace(/[^\t\n\r -퟿-�\u{10000}-\u{10FFFF}]/gu, ""));
  const oneLine = (s) => String(s == null ? "" : s).replace(/\s+/g, " ").trim();

  // ---------- ZIP (stored, UTF-8 names, no zip64) ----------
  const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  function crc32(b) { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
  // One safe relative path inside an archive.
  function zipPath(name) {
    return String(name).split(/[\\/]+/).filter((p) => p && p !== "." && p !== "..").map((p) => (p === "mimetype" ? p : U.safeName(p, 120))).slice(0, 6).join("/") || "file";
  }
  function uniqueName(name, used) {
    const dot = name.lastIndexOf("."), slash = name.lastIndexOf("/");
    const stem = dot > slash + 1 ? name.slice(0, dot) : name, ext = dot > slash + 1 ? name.slice(dot) : "";
    let out = name;
    for (let k = 2; used.has(out.toLowerCase()); k++) out = `${stem} (${k})${ext}`;
    used.add(out.toLowerCase());
    return out;
  }
  // files: [{name, data: string|Uint8Array}] -> array of Uint8Array parts (for new Blob)
  function zipParts(files, now) {
    const d = now || new Date();
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const parts = [], central = [], used = new Set();
    let offset = 0;
    const record = (size, fields) => {
      const b = new Uint8Array(size), v = new DataView(b.buffer);
      let p = 0;
      for (const [len, val] of fields) { if (len === 2) v.setUint16(p, val, true); else v.setUint32(p, val >>> 0, true); p += len; }
      return b;
    };
    if (files.length > 65000) throw new Error("too many files for one ZIP");
    for (const f of files) {
      const name = enc.encode(uniqueName(zipPath(f.name), used));
      const data = bytes(f.data), crc = crc32(data), n = data.length;
      const local = record(30, [[4, 0x04034b50], [2, 20], [2, 0x800], [2, 0], [2, time], [2, date], [4, crc], [4, n], [4, n], [2, name.length], [2, 0]]);
      const cen = record(46, [[4, 0x02014b50], [2, 20], [2, 20], [2, 0x800], [2, 0], [2, time], [2, date], [4, crc], [4, n], [4, n], [2, name.length], [2, 0], [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]]);
      parts.push(local, name, data);
      central.push(cen, name);
      offset += 30 + name.length + n;
      if (offset > 0xfff00000) throw new Error("too large for one ZIP (4 GB)");
    }
    const size = central.reduce((a, b) => a + b.length, 0);
    const end = record(22, [[4, 0x06054b50], [2, 0], [2, 0], [2, files.length], [2, files.length], [4, size], [4, offset], [2, 0]]);
    return parts.concat(central, [end]);
  }

  // ---------- CSV / Markdown tables ----------
  // A leading = + - @ would run as a formula in a spreadsheet.
  function csvCell(v) {
    let s = String(v == null ? "" : v);
    if (/^[=+\-@\t\r]/.test(s) && !/^[+-]?\d[\d.,\s%]*$/.test(s)) s = "'" + s;
    return /[",\r\n;]/.test(s) || s !== s.trim() ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  const toCsv = (rows) => rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
  const mdCell = (v) => mdText(oneLine(v)).replace(/\|/g, "\\|");
  function mdTable(rows) {
    if (!rows.length) return "";
    const n = Math.max(...rows.map((r) => r.length));
    const line = (r) => "| " + Array.from({ length: n }, (_, i) => mdCell(r[i])).join(" | ") + " |";
    return [line(rows[0]), "|" + " --- |".repeat(n), ...rows.slice(1).map(line)].join("\n") + "\n";
  }

  // ---------- links ----------
  const TRACKING = /^(utm_[a-z_]+|fbclid|gclid|gclsrc|dclid|wbraid|gbraid|msclkid|yclid|twclid|ttclid|igshid|igsh|mc_cid|mc_eid|mkt_tok|_hsenc|_hsmi|hsctatracking|vero_id|oly_enc_id|oly_anon_id|ref_src|ref_url|spm|scm|_ga|_gl|cmpid|wt_mc|piwik_[a-z_]+|pk_[a-z_]+|s_cid|icid|ncid)$/i;
  function stripTracking(url) {
    let u;
    try { u = new URL(url); } catch { return url; }
    if (!/^https?:$/.test(u.protocol) || !u.search) return url;
    // keep the untouched pairs byte for byte: re-encoding can break signed links
    const pairs = u.search.slice(1).split("&");
    const kept = pairs.filter((p) => { let k = p.split("=")[0]; try { k = decodeURIComponent(k); } catch {} return p && !TRACKING.test(k); });
    if (kept.length === pairs.length) return url;
    return u.origin + u.pathname + (kept.length ? "?" + kept.join("&") : "") + u.hash;
  }
  const siteOf = (host) => {
    const p = String(host).split(".");
    if (p.length <= 2 || /^[\d.]+$/.test(host)) return host;
    const two = p[p.length - 2].length <= 3 && p[p.length - 1].length === 2; // example.co.uk
    return p.slice(two ? -3 : -2).join(".");
  };
  // "file" (a downloadable thing), "internal" or "external"
  function linkGroup(url, pageUrl) {
    if (U.kindOf(url) !== "link") return "file";
    return siteOf(U.hostOf(url)) === siteOf(U.hostOf(pageUrl)) ? "internal" : "external";
  }
  const mdText = (s) => String(s == null ? "" : s).replace(/([\\`*_[\]<>])/g, "\\$1");
  const mdUrl = (u) => String(u).replace(/[()\s<>]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0"));
  // items: [{url, text}]
  function formatLinks(items, format) {
    if (format === "markdown") return items.map((i) => `- [${mdText(oneLine(i.text) || i.url)}](${mdUrl(i.url)})`).join("\n");
    if (format === "csv") return toCsv([["title", "url"], ...items.map((i) => [oneLine(i.text), i.url])]);
    return items.map((i) => i.url).join("\n");
  }
  // Addresses pasted as free text, one or many per line.
  function parseUrlList(text) {
    const found = String(text || "").match(/https?:\/\/[^\s<>"'`]+/gi) || [];
    return [...new Set(found.map((u) => u.replace(/[),.;\]]+$/, "")).filter((u) => { try { new URL(u); return true; } catch { return false; } }))].slice(0, 300);
  }
  // Same picture offered in several sizes: ".../a-300x200.jpg", "?w=300"
  function repeatKey(url) {
    if (/^data:/i.test(url)) return url;
    let u;
    try { u = new URL(url); } catch { return url; }
    const path = u.pathname.replace(/[-_](\d{2,5}x\d{2,5}|\d{2,5}w|small|medium|large|thumb|thumbnail|scaled)(?=\.[a-z0-9]+$)/i, "").replace(/@[234]x(?=\.[a-z0-9]+$)/i, "");
    const q = [...u.searchParams].filter(([k]) => !/^(w|h|width|height|size|resize|fit|crop|quality|q|dpr|auto|fm|format)$/i.test(k)).map((p) => p.join("=")).sort().join("&");
    return u.origin + path + "?" + q;
  }
  function textFragment(url, quote) {
    const part = (s) => encodeURIComponent(s).replace(/-/g, "%2D");
    const words = oneLine(quote).split(" ").filter(Boolean);
    if (!words.length) return url;
    const base = String(url).split("#")[0];
    if (words.length <= 10) return `${base}#:~:text=${part(words.join(" "))}`;
    return `${base}#:~:text=${part(words.slice(0, 5).join(" "))},${part(words.slice(-5).join(" "))}`;
  }

  // ---------- file safety ----------
  const RISKY = /\.(exe|msi|msix|appx|bat|cmd|com|scr|pif|cpl|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|hta|jar|apk|xapk|dmg|pkg|app|deb|rpm|appimage|sh|bash|zsh|command|run|bin|reg|lnk|inf|iso|img|vhd|vhdx|docm|xlsm|pptm|xll|dll|sys|msc|gadget|jnlp|py|pl|rb)$/i;
  const isRisky = (name) => RISKY.test(String(name).split(/[?#]/)[0].trim().replace(/[. ]+$/, ""));
  // What the first bytes say the file is ("" when unknown).
  function sniff(b) {
    const at = (s, o = 0) => [...s].every((c, i) => b[o + i] === c.charCodeAt(0));
    if (at("%PDF")) return "pdf";
    if (b[0] === 0x89 && at("PNG", 1)) return "png";
    if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
    if (at("GIF8")) return "gif";
    if (at("RIFF") && at("WEBP", 8)) return "webp";
    if (at("RIFF") && at("WAVE", 8)) return "wav";
    if (at("ftypavif", 4) || at("ftypavis", 4)) return "avif";
    if (at("ftyp", 4)) return "mp4";
    if (at("PK\u0003\u0004")) return "zip";
    if (at("Rar!")) return "rar";
    if (at("7z") && b[2] === 0xbc) return "7z";
    if (b[0] === 0x1f && b[1] === 0x8b) return "gz";
    if (at("MZ")) return "exe";
    if (b[0] === 0x7f && at("ELF", 1)) return "elf";
    if (at("ID3") || (b[0] === 0xff && (b[1] & 0xe6) === 0xe2)) return "mp3";
    if (at("OggS")) return "ogg";
    if (at("fLaC")) return "flac";
    if (b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0) return "ole";
    if (at("#!")) return "script";
    const head = String.fromCharCode(...b.slice(0, 256)).replace(/^ï»¿/, "").trimStart().toLowerCase();
    if (/^(<!doctype html|<html|<head|<body)/.test(head) || /^<!--[\s\S]*<html/.test(head)) return "html";
    if (/^(<\?xml[\s\S]*)?<svg/.test(head)) return "svg";
    return "";
  }
  const FAMILY = { jpg: "jpg", jpeg: "jpg", png: "png", gif: "gif", webp: "webp", avif: "avif", pdf: "pdf", zip: "zip", docx: "zip", xlsx: "zip", pptx: "zip", odt: "zip", ods: "zip", odp: "zip", epub: "zip", jar: "zip", apk: "zip", xapk: "zip", msix: "zip", appx: "zip", cbz: "zip", doc: "ole", xls: "ole", ppt: "ole", msi: "ole", exe: "exe", dll: "exe", scr: "exe", rar: "rar", "7z": "7z", gz: "gz", tgz: "gz", mp4: "mp4", m4a: "mp4", m4v: "mp4", mov: "mp4", mp3: "mp3", wav: "wav", ogg: "ogg", oga: "ogg", opus: "ogg", flac: "flac", html: "html", htm: "html", svg: "svg" };
  // "" when fine, otherwise a plain-words warning
  function mismatch(name, head) {
    const ext = (String(name).toLowerCase().match(/\.([a-z0-9]{1,8})$/) || [])[1] || "";
    const real = sniff(head);
    if (!real) return "";
    if ((real === "exe" || real === "elf" || real === "script") && !isRisky(name)) return `is really a program (${real}), not .${ext || "?"}`;
    if (real === "html" && ext !== "html" && ext !== "htm") return "is really a web page (often an error or sign-in page)";
    const want = FAMILY[ext];
    if (want && want !== real && !(want === "mp3" && real === "mp4")) return `is named .${ext} but looks like ${real}`;
    return "";
  }
  // Release pages: how well does a file name fit this computer? <=0 means not for it.
  function assetScore(name, os, arch) {
    const n = String(name).toLowerCase();
    if (/\.(sha\d*|sig|asc|md5|txt|json|pem|sbom|blockmap)$|checksum/.test(n)) return -100;
    const osRx = { windows: /win(dows|32|64)?(?![a-z])|\.(exe|msi|msix)$/, mac: /mac(os)?(?![a-z])|osx|darwin|\.(dmg|pkg)$/, linux: /linux|\.(appimage|deb|rpm|flatpak)$/, android: /android|\.apk$/ };
    const mine = osRx[os] && osRx[os].test(n.replace(/darwin/g, os === "windows" ? "mac" : "darwin"));
    if (!mine) return Object.entries(osRx).some(([k, rx]) => k !== os && rx.test(n)) ? -50 : 0;
    let score = 10;
    const arm = /arm64|aarch64/.test(n), x64 = /x86[_-]?64|x64|amd64|win64/.test(n), x86 = /(i[3-6]86|x86(?![_-]?64)|win32|32[- ]?bit)/.test(n);
    if (arch === "arm64") score += arm ? 5 : /universal/.test(n) ? 4 : x64 || x86 ? -3 : 0;
    else score += x64 ? 5 : arm ? -20 : x86 ? -2 : 0;
    if (/\.(exe|msi|dmg|appimage|deb|apk)$/.test(n)) score += 2;
    if (/portable|debug|symbols|source/.test(n)) score -= 2;
    return score;
  }

  // ---------- article tree ----------
  // node: string | {t: tag, a: {...}, c: [nodes]}. Only these tags are ever written.
  const BLOCK = new Set(["h1", "h2", "h3", "h4", "h5", "h6", "p", "div", "ul", "ol", "li", "blockquote", "pre", "table", "figure", "figcaption", "hr", "dl", "dt", "dd"]);
  const HTML_TAGS = new Set([...BLOCK, "thead", "tbody", "tfoot", "tr", "th", "td", "caption", "a", "img", "strong", "em", "code", "br", "sup", "sub", "mark", "span", "s", "u", "kbd"]);
  const MATH_TAGS = new Set(["math", "mrow", "mi", "mn", "mo", "ms", "mtext", "mspace", "msup", "msub", "msubsup", "mfrac", "msqrt", "mroot", "mover", "munder", "munderover", "mtable", "mtr", "mtd", "mfenced", "mstyle", "mpadded", "mphantom", "mmultiscripts", "mprescripts", "none", "semantics"]);
  const safeLink = (u) => (/^(https?:|mailto:|#)/i.test(String(u || "")) ? String(u) : "");
  const safeSrc = (u) => (/^(https?:\/\/|data:image\/(png|jpe?g|gif|webp|avif|svg\+xml)[;,])/i.test(String(u || "")) ? String(u) : "");
  const kids = (n) => (n && n.c) || [];
  const textOf = (n) => (typeof n === "string" ? n : n && n.t === "br" ? "\n" : n && n.t === "img" ? (n.a && n.a.alt) || "" : kids(n).map(textOf).join(""));

  function toXhtml(node, opts) {
    const o = opts || {};
    if (typeof node === "string") return xml(node);
    if (!node) return "";
    const tag = String(node.t || "").toLowerCase(), a = node.a || {};
    if (tag === "math") {
      if (!kids(node).length) return `<code class="tex">${xml(a.tex)}</code>`;
      const m = (n) => (typeof n === "string" ? xml(n) : MATH_TAGS.has(n.t) ? `<${n.t}>${kids(n).map(m).join("")}</${n.t}>` : kids(n).map(m).join(""));
      return `<math xmlns="http://www.w3.org/1998/Math/MathML"${a.block ? ' display="block"' : ""}>${kids(node).map(m).join("")}</math>`;
    }
    const inner = kids(node).map((c) => toXhtml(c, o)).join("");
    if (!HTML_TAGS.has(tag)) return inner;
    if (tag === "br" || tag === "hr") return `<${tag}/>`;
    if (tag === "img") {
      const src = o.src ? o.src(a.src) : safeSrc(a.src);
      return src ? `<img src="${xml(src)}" alt="${xml(a.alt)}"/>` : xml(a.alt ? "[image: " + a.alt + "]" : "");
    }
    let attrs = "";
    if (tag === "a" && safeLink(a.href)) attrs += ` href="${xml(safeLink(a.href))}"`;
    for (const k of ["colspan", "rowspan"]) if ((tag === "td" || tag === "th") && +a[k] > 1) attrs += ` ${k}="${Math.min(+a[k], 100) | 0}"`;
    return `<${tag}${attrs}>${inner}</${tag}>` + (BLOCK.has(tag) || tag === "tr" ? "\n" : "");
  }

  function tableRows(node) {
    const rows = [];
    const walk = (n) => {
      if (!n || typeof n === "string") return;
      if (n.t === "tr") return rows.push(kids(n).filter((c) => c && (c.t === "td" || c.t === "th")).map((c) => oneLine(textOf(c))));
      kids(n).forEach(walk);
    };
    walk(node);
    return rows;
  }

  function toMarkdown(tree) {
    const inline = (n) => {
      if (typeof n === "string") return mdText(n.replace(/\s+/g, " "));
      const a = n.a || {};
      const inner = () => kids(n).map(inline).join("");
      const wrap = (m) => { const s = inner(); return s.trim() ? `${/^\s/.test(s) ? " " : ""}${m}${s.trim()}${m}${/\s$/.test(s) ? " " : ""}` : s; };
      switch (n.t) {
        case "strong": return wrap("**");
        case "em": return wrap("*");
        case "mark": return wrap("==");
        case "code": case "kbd": { const s = textOf(n); const f = s.includes("`") ? "``" : "`"; return s ? f + s.replace(/\n/g, " ") + f : ""; }
        case "br": return "  \n";
        case "a": { const s = inner(); const h = safeLink(a.href); return h && s.trim() ? `[${s.trim()}](${mdUrl(h)})` : s; }
        case "img": { const src = safeSrc(a.src); return src && !src.startsWith("data:") ? `![${mdText(a.alt || "")}](${mdUrl(src)})` : mdText(a.alt || ""); }
        case "math": return a.block ? `\n\n$$\n${a.tex || textOf(n)}\n$$\n\n` : `$${a.tex || textOf(n)}$`;
        case "sup": return `<sup>${inner()}</sup>`;
        case "sub": return `<sub>${inner()}</sub>`;
        default: return BLOCK.has(n.t) ? "\n\n" + block(n) + "\n\n" : inner();
      }
    };
    const flow = (list) => {
      const out = [];
      let run = "";
      const flush = () => { const s = run.replace(/[ \t]+\n(?!\n)/g, (m) => (m.startsWith("  ") ? "  \n" : "\n")).trim(); if (s) out.push(s); run = ""; };
      for (const c of list) {
        if (typeof c !== "string" && BLOCK.has(c.t)) { flush(); const b = block(c); if (b) out.push(b); }
        else run += inline(c);
      }
      flush();
      return out.join("\n\n");
    };
    const block = (n) => {
      switch (n.t) {
        case "h1": case "h2": case "h3": case "h4": case "h5": case "h6": return "#".repeat(+n.t[1]) + " " + oneLine(kids(n).map(inline).join(""));
        case "hr": return "---";
        case "pre": {
          const code = textOf(n).replace(/\n+$/, "");
          const fence = "`".repeat(Math.max(3, ...(code.match(/`+/g) || []).map((s) => s.length + 1)));
          return `${fence}${(n.a && /^[\w+-]{1,20}$/.test(n.a.lang || "") && n.a.lang) || ""}\n${code}\n${fence}`;
        }
        case "blockquote": return flow(kids(n)).split("\n").map((l) => "> " + l).join("\n");
        case "ul": case "ol": {
          let i = 0;
          return kids(n).filter((c) => c && c.t === "li").map((li) => {
            const mark = n.t === "ol" ? `${++i}. ` : "- ";
            return mark + flow(kids(li)).replace(/\n\n(?=\s*([-*]|\d+\.) )/g, "\n").replace(/\n/g, "\n" + " ".repeat(mark.length));
          }).join("\n");
        }
        case "table": return mdTable(tableRows(n)).trim();
        case "dt": return "**" + oneLine(kids(n).map(inline).join("")) + "**";
        default: return flow(kids(n));
      }
    };
    return flow([].concat(tree || [])).replace(/\n{3,}/g, "\n\n").trim() + "\n";
  }

  // Plain text: paragraphs kept, no markup.
  function toText(tree) {
    let out = "";
    const walk = (n) => {
      if (typeof n === "string") { out += n.replace(/\s+/g, " "); return; }
      if (n.t === "br") { out += "\n"; return; }
      if (n.t === "pre") { out += "\n\n" + textOf(n) + "\n\n"; return; }
      if (n.t === "table") { out += "\n\n" + tableRows(n).map((r) => r.join("\t")).join("\n") + "\n\n"; return; }
      if (n.t === "img") return;
      if (n.t === "math") { out += (n.a && n.a.tex) || textOf(n); return; }
      const block = BLOCK.has(n.t);
      if (block) out += n.t === "li" ? "\n- " : "\n\n";
      kids(n).forEach(walk);
      if (block && n.t !== "li") out += "\n\n";
    };
    [].concat(tree || []).forEach(walk);
    return out.replace(/[ \t]+\n/g, "\n").replace(/\n[ \t]+/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/ {2,}/g, " ").trim() + "\n";
  }

  // Wrap the user's highlighted passages in <mark> (first text node that holds each).
  function applyHighlights(tree, quotes) {
    const left = (quotes || []).map(oneLine).filter((q) => q.length > 2);
    const walk = (n) => {
      if (typeof n === "string") {
        const i = left.findIndex((q) => n.includes(q));
        if (i < 0) return n;
        const q = left.splice(i, 1)[0], at = n.indexOf(q);
        return { t: "span", c: [n.slice(0, at), { t: "mark", c: [q] }, n.slice(at + q.length)] };
      }
      return { ...n, c: kids(n).map(walk) };
    };
    return [].concat(tree || []).map(walk);
  }

  const metaLine = (m) => [m.author, m.published && String(m.published).slice(0, 10), m.site].filter(Boolean).join(" · ");
  function markdownDoc(meta, tree) {
    const front = ["title", "author", "published", "source", "saved"].map((k) => {
      const v = k === "source" ? meta.url : meta[k];
      return v ? `${k}: ${JSON.stringify(oneLine(v))}` : "";
    }).filter(Boolean);
    const md = toMarkdown(tree);
    return `---\n${front.join("\n")}\n---\n\n${md.startsWith("# ") ? "" : "# " + mdText(oneLine(meta.title || "Saved page")) + "\n\n"}${md}`;
  }
  const READER_CSS = "body{max-width:44em;margin:2em auto;padding:0 1em;font:17px/1.6 Georgia,serif;color:#1c1c1c;background:#fff}img{max-width:100%;height:auto}pre{overflow:auto;background:#f4f4f4;padding:.8em;font-size:.85em}code{font-family:Consolas,monospace}table{border-collapse:collapse}td,th{border:1px solid #bbb;padding:.3em .6em;vertical-align:top}blockquote{border-left:3px solid #ccc;margin-left:0;padding-left:1em;color:#444}.by{color:#666;font-size:.85em}h1,h2,h3{line-height:1.25}@media print{body{margin:0;max-width:none}a{color:inherit}}";
  // The saved copy can load nothing from the network and run nothing.
  const SAVED_CSP = "default-src 'none'; img-src data:; media-src data:; font-src data:; style-src 'unsafe-inline'";
  function readerHtml(meta, tree, opts) {
    const o = opts || {};
    const notes = (o.notes || []).length ? `<hr/><h2>Your highlights and notes</h2>\n<ul>${o.notes.map((n) => `<li>${n.quote ? `<blockquote>${esc(n.quote)}</blockquote>` : ""}${esc(n.note || "")}</li>`).join("\n")}</ul>` : "";
    const heading = tree && tree[0] && tree[0].t === "h1" ? "" : `<h1>${esc(meta.title || "Saved page")}</h1>\n`;
    return `<!doctype html>\n<html lang="${esc(/^[a-z]{2,3}(-\w+)?$/i.test(meta.lang || "") ? meta.lang : "en")}"><head><meta charset="utf-8">\n<meta http-equiv="Content-Security-Policy" content="${o.remoteImages ? SAVED_CSP.replace("img-src data:", "img-src data: https: http:") : SAVED_CSP}">\n<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(meta.title || "Saved page")}</title><style>${READER_CSS}</style></head><body>\n${heading}<p class="by">${esc(metaLine(meta))}${safeLink(meta.url) ? `<br>Saved ${esc(String(meta.saved || "").slice(0, 10))} from <a href="${esc(meta.url)}">${esc(meta.url)}</a>` : ""}</p>\n${[].concat(tree || []).map((n) => toXhtml(n)).join("")}\n${notes}\n</body></html>\n`;
  }

  // ---------- EPUB 3 ----------
  // chapters: [{meta, tree}], images: Map src -> {name, type, data}
  function epubParts(title, chapters, images, now) {
    // the same name the ZIP will use, so the pages and the manifest point at real entries
    const imgs = new Map([...(images || [])].map(([u, im]) => [u, { ...im, name: zipPath(String(im.name).replace(/[\\/]+/g, "_")) }]));
    const stamp = (now || new Date()).toISOString().replace(/\.\d+Z$/, "Z");
    const id = "urn:fetchall:" + crc32(enc.encode(title + stamp)).toString(16) + "-" + chapters.length;
    const page = (t, body) => `<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>${xml(t)}</title></head><body>\n${body}\n</body></html>`;
    const files = [
      { name: "mimetype", data: "application/epub+zip" },
      { name: "META-INF/container.xml", data: '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>' }
    ];
    const items = [], spine = [], nav = [];
    chapters.forEach((ch, i) => {
      const file = `c${i + 1}.xhtml`, t = oneLine(ch.meta.title) || `Chapter ${i + 1}`;
      const src = (u) => (imgs.has(u) ? "img/" + imgs.get(u).name : "");
      const head = ch.tree && ch.tree[0] && ch.tree[0].t === "h1" ? "" : `<h1>${xml(t)}</h1>`;
      const body = `${head}<p>${xml(metaLine(ch.meta))}${safeLink(ch.meta.url) ? ` <a href="${xml(ch.meta.url)}">Source</a>` : ""}</p>\n` + ch.tree.map((n) => toXhtml(n, { src })).join("");
      const mathProp = body.includes("<math ") ? ' properties="mathml"' : "";
      files.push({ name: "OEBPS/" + file, data: page(t, body) });
      items.push(`<item id="c${i + 1}" href="${file}" media-type="application/xhtml+xml"${mathProp}/>`);
      spine.push(`<itemref idref="c${i + 1}"/>`);
      nav.push(`<li><a href="${file}">${xml(t)}</a></li>`);
    });
    let n = 0;
    for (const im of imgs.values()) {
      files.push({ name: "OEBPS/img/" + im.name, data: im.data });
      items.push(`<item id="i${++n}" href="img/${xml(im.name)}" media-type="${xml(im.type)}"/>`);
    }
    files.push({ name: "OEBPS/nav.xhtml", data: page("Contents", `<nav epub:type="toc"><h1>Contents</h1><ol>${nav.join("")}</ol></nav>`) });
    const author = oneLine((chapters[0] && chapters[0].meta.author) || "");
    files.push({
      name: "OEBPS/content.opf",
      data: `<?xml version="1.0" encoding="utf-8"?>\n<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">${xml(id)}</dc:identifier><dc:title>${xml(title)}</dc:title><dc:language>${xml((chapters[0] && chapters[0].meta.lang) || "en")}</dc:language>${author ? `<dc:creator>${xml(author)}</dc:creator>` : ""}<meta property="dcterms:modified">${stamp}</meta></metadata>\n<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>${items.join("")}</manifest><spine>${spine.join("")}</spine></package>`
    });
    return zipParts(files, now);
  }

  // ---------- citations ----------
  // m: {title, authors[], site, publisher, published, url, accessed, doi, journal, volume, issue, pages}
  function splitName(name) {
    const s = oneLine(name);
    if (s.includes(",")) { const [family, ...rest] = s.split(","); return { family: family.trim(), given: rest.join(",").trim() }; }
    const p = s.split(" ");
    return p.length < 2 ? { family: s, given: "" } : { family: p[p.length - 1], given: p.slice(0, -1).join(" ") };
  }
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  function dateParts(v) {
    const m = String(v || "").match(/^(\d{4})(?:[-/](\d{1,2})(?:[-/](\d{1,2}))?)?/);
    if (m) return { y: +m[1], m: +m[2] || 0, d: +m[3] || 0 };
    const d = new Date(v || NaN);
    return isNaN(d) ? null : { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() };
  }
  const longDate = (v) => { const d = dateParts(v); return d ? [d.d || "", d.m ? MONTHS[d.m - 1] : "", d.y].filter(Boolean).join(" ") : ""; };
  function cite(style, m) {
    const names = (m.authors || []).map(splitName).filter((a) => a.family);
    const d = dateParts(m.published), title = oneLine(m.title) || "Untitled", url = m.doi ? "https://doi.org/" + m.doi : m.url;
    const initials = (g) => g.split(/[\s.-]+/).filter(Boolean).map((x) => x[0].toUpperCase() + ".").join(" ");
    const list = (parts, and) => (parts.length < 2 ? parts[0] || "" : parts.slice(0, -1).join(", ") + (and === "&" ? ", & " : ", and ") + parts[parts.length - 1]);
    const dot = (s) => (s && !/[.?!]$/.test(s) ? s + "." : s);
    const container = m.journal || m.site || "";
    const loc = [m.volume && m.volume + (m.issue ? `(${m.issue})` : ""), m.pages].filter(Boolean).join(", ");
    if (style === "apa") {
      const who = list(names.map((a) => (a.given ? `${a.family}, ${initials(a.given)}` : a.family)), "&");
      const when = d ? `(${d.y}${d.m ? ", " + MONTHS[d.m - 1] + (d.d ? " " + d.d : "") : ""}).` : "(n.d.).";
      const head = who ? `${dot(who)} ${when} ${dot(title)}` : `${dot(title)} ${when}`;
      return [head, container && dot([container, loc].filter(Boolean).join(", ")), url].filter(Boolean).join(" ");
    }
    if (style === "mla" || style === "chicago") {
      const first = names[0], full = (a) => [a.given, a.family].filter(Boolean).join(" ");
      let who = "";
      if (first) {
        who = first.given ? `${first.family}, ${first.given}` : first.family;
        if (names.length === 2) who += ", and " + full(names[1]);
        else if (names.length > 2) who += style === "mla" || names.length > 10 ? ", et al" : ", " + list(names.slice(1).map(full));
      }
      if (style === "mla") return [dot(who), `"${dot(title)}"`, dot([container, m.volume && "vol. " + m.volume, m.issue && "no. " + m.issue, longDate(m.published), m.pages && "pp. " + m.pages, url].filter(Boolean).join(", ")), `Accessed ${longDate(m.accessed)}.`].filter(Boolean).join(" ");
      const when = d && d.m ? `${MONTHS[d.m - 1]}${d.d ? " " + d.d : ""}, ${d.y}` : d ? String(d.y) : "";
      return [dot(who), `"${dot(title)}"`, dot([container, loc, when || "accessed " + longDate(m.accessed)].filter(Boolean).join(", ")), url && dot(url)].filter(Boolean).join(" ");
    }
    if (style === "bibtex") {
      const key = ((names[0] && names[0].family) || title.split(" ")[0]).normalize("NFKD").replace(/[^a-z0-9]/gi, "").toLowerCase() + (d ? d.y : "");
      const b = (s) => String(s).replace(/[\\{}]/g, "").replace(/([&%#_$])/g, "\\$1");
      const f = [["author", names.map((a) => (a.given ? `${a.family}, ${a.given}` : `{${a.family}}`)).join(" and ")], ["title", title], ["journal", m.journal], ["howpublished", m.journal ? "" : m.site], ["publisher", m.publisher], ["year", d && d.y], ["month", d && d.m], ["volume", m.volume], ["number", m.issue], ["pages", m.pages && String(m.pages).replace(/(\d)-(\d)/, "$1--$2")], ["doi", m.doi], ["url", m.url], ["urldate", String(m.accessed || "").slice(0, 10)]];
      return `@${m.journal ? "article" : "misc"}{${key || "ref"},\n` + f.filter((x) => x[1]).map(([k, v]) => `  ${k} = {${k === "url" || k === "doi" ? String(v).replace(/[{}\s]/g, "") : k === "author" ? v : b(v)}}`).join(",\n") + "\n}\n";
    }
    if (style === "ris") {
      const pages = String(m.pages || "").split(/\s*[-–]+\s*/);
      const lines = [["TY", m.journal ? "JOUR" : "ELEC"], ...names.map((a) => ["AU", a.given ? `${a.family}, ${a.given}` : a.family]), ["TI", title], ["T2", container], ["PB", m.publisher], ["PY", d && d.y], ["DA", d && d.m ? `${d.y}/${String(d.m).padStart(2, "0")}/${d.d ? String(d.d).padStart(2, "0") : ""}` : ""], ["VL", m.volume], ["IS", m.issue], ["SP", pages[0]], ["EP", pages[1]], ["DO", m.doi], ["UR", m.url], ["Y2", String(m.accessed || "").slice(0, 10).replace(/-/g, "/")]];
      return lines.filter((x) => x[1]).map(([k, v]) => `${k}  - ${oneLine(v)}`).join("\r\n") + "\r\nER  - \r\n";
    }
    return "";
  }

  // ---------- declared page data (JSON-LD) ----------
  const arr = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
  function ldItems(blocks) {
    const out = [];
    const walk = (o, depth) => {
      if (!o || typeof o !== "object" || depth > 5 || out.length > 500) return;
      if (Array.isArray(o)) return o.forEach((x) => walk(x, depth + 1));
      if (o["@type"]) out.push(o);
      for (const k of ["@graph", "itemListElement", "item", "mainEntity", "subEvent"]) if (o[k]) walk(o[k], depth + 1);
    };
    for (const b of blocks || []) { try { walk(typeof b === "string" ? JSON.parse(b) : b, 0); } catch {} }
    return out;
  }
  const isType = (o, rx) => arr(o["@type"]).some((t) => rx.test(String(t)));
  const plain = (v) => oneLine(String(v == null ? "" : typeof v === "object" ? v.name || v.text || "" : v).replace(/<[^>]*>/g, " "));
  const events = (items) => items.filter((o) => isType(o, /Event$/) && o.startDate);
  function icsDate(v) {
    const s = String(v || "").trim();
    let m = s.match(/^(\d{4})-(\d\d)-(\d\d)$/);
    if (m) return { prop: ";VALUE=DATE", val: m[1] + m[2] + m[3] };
    m = s.match(/^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.\d+)?)?(Z|[+-]\d\d:?\d\d)?$/);
    if (!m) return null;
    if (!m[7]) return { prop: "", val: `${m[1]}${m[2]}${m[3]}T${m[4]}${m[5]}${m[6] || "00"}` };
    const d = new Date(s.replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
    return isNaN(d) ? null : { prop: "", val: d.toISOString().replace(/[-:]|\.\d+/g, "") };
  }
  function toIcs(list, pageUrl, now) {
    const t = (v) => plain(v).replace(/([\\;,])/g, "\\$1").replace(/\r?\n/g, "\\n");
    const fold = (line) => line.replace(/(.{60})(?=.)/gu, "$1\r\n ");
    const out = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//FetchAll//EN"];
    const stamp = (now || new Date()).toISOString().replace(/[-:]|\.\d+/g, "");
    list.forEach((e, i) => {
      const start = icsDate(e.startDate), end = icsDate(e.endDate);
      if (!start) return;
      const where = arr(e.location)[0];
      const address = where && where.address;
      const place = where ? [plain(where), typeof address === "object" && address ? ["streetAddress", "addressLocality", "addressCountry"].map((k) => plain(address[k])).filter(Boolean).join(" ") : plain(address)].filter(Boolean).join(", ") : "";
      out.push("BEGIN:VEVENT", `UID:${crc32(enc.encode(pageUrl + e.startDate + plain(e.name))).toString(16)}-${i}@fetchall`, "DTSTAMP:" + stamp, `DTSTART${start.prop}:${start.val}`);
      if (end) out.push(`DTEND${end.prop}:${end.val}`);
      out.push("SUMMARY:" + t(e.name || "Event"));
      if (place) out.push("LOCATION:" + t(place));
      // paragraphs stay apart, and the cut never splits an escape
      if (e.description) out.push("DESCRIPTION:" + String(e.description).slice(0, 1500).split(/\r?\n/).map((l) => t(l)).filter(Boolean).join("\\n"));
      const url = typeof e.url === "string" && /^https?:/i.test(e.url) ? e.url : pageUrl;
      if (url) out.push("URL:" + String(url).replace(/\s/g, "%20"));
      out.push("END:VEVENT");
    });
    out.push("END:VCALENDAR");
    return out.map(fold).join("\r\n") + "\r\n";
  }
  function recipes(items) { return items.filter((o) => isType(o, /^Recipe$/)); }
  function recipeText(r, url) {
    const steps = [];
    const walk = (s) => {
      for (const x of arr(s)) {
        if (typeof x === "string") steps.push(plain(x));
        else if (x && x.itemListElement) { if (x.name) steps.push("## " + plain(x.name)); walk(x.itemListElement); }
        else if (x) steps.push(plain(x.text || x.name));
      }
    };
    walk(r.recipeInstructions);
    const time = (v) => { const m = String(v || "").match(/^PT?(?:(\d+)H)?(?:(\d+)M)?/i); return m && (m[1] || m[2]) ? [m[1] && m[1] + " h", m[2] && m[2] + " min"].filter(Boolean).join(" ") : ""; };
    let n = 0;
    const facts = [["Serves", plain(arr(r.recipeYield)[0])], ["Preparation", time(r.prepTime)], ["Cooking", time(r.cookTime)], ["Total", time(r.totalTime)]].filter((x) => x[1]);
    return [`# ${mdText(plain(r.name) || "Recipe")}`, "", ...facts.map(([k, v]) => `- ${k}: ${mdText(v)}`), "", "## Ingredients", "", ...arr(r.recipeIngredient || r.ingredients).map((i) => "- " + mdText(plain(i))), "", "## Steps", "", ...steps.filter(Boolean).map((s) => (s.startsWith("## ") ? "\n### " + mdText(s.slice(3)) : `${++n}. ${mdText(s)}`)), "", url ? "Source: " + url : ""].join("\n").replace(/\n{3,}/g, "\n\n");
  }

  // ---------- WARC 1.1 ----------
  // records: [{url, status, headers: [[k,v]], body: Uint8Array, date}]
  // index (optional): filled with where each response sits, for a WACZ
  function warcParts(records, now, newUuid, index) {
    let at = 0;
    const uuid = newUuid || (() => (root.crypto || globalThis.crypto).randomUUID());
    const iso = (d) => new Date(d || now || Date.now()).toISOString().replace(/\.\d+Z$/, "Z");
    const clean = (s) => String(s).replace(/[\r\n]+/g, " ");
    const parts = [];
    const add = (type, extra, block) => {
      const head = ["WARC/1.1", "WARC-Type: " + type, `WARC-Record-ID: <urn:uuid:${uuid()}>`, ...extra, "Content-Length: " + block.length].join("\r\n") + "\r\n\r\n";
      const h = enc.encode(head);
      parts.push(h, block, enc.encode("\r\n\r\n"));
      const where = { offset: at, length: h.length + block.length + 4 };
      at += where.length;
      return where;
    };
    add("warcinfo", ["WARC-Date: " + iso(), "Content-Type: application/warc-fields"], enc.encode("software: FetchAll\r\nformat: WARC File Format 1.1\r\ndescription: resources fetched again by the extension when the page was saved\r\n"));
    for (const r of records) {
      const http = [`HTTP/1.1 ${r.status | 0} OK`, ...(r.headers || []).filter(([k]) => !/^(content-encoding|content-length|transfer-encoding|set-cookie)$/i.test(k)).map(([k, v]) => `${clean(k)}: ${clean(v)}`), "Content-Length: " + r.body.length].join("\r\n") + "\r\n\r\n";
      const h = enc.encode(http), block = new Uint8Array(h.length + r.body.length);
      block.set(h); block.set(r.body, h.length);
      const where = add("response", ["WARC-Date: " + iso(r.date), "WARC-Target-URI: " + clean(r.url).replace(/\s/g, "%20"), "Content-Type: application/http; msgtype=response"], block);
      if (index) index.push({ ...where, record: r, date: iso(r.date) });
    }
    return parts;
  }

  // ---------- WACZ: the WARC with an index, a page list and checksums, in one ZIP ----------
  // The sort key replay tools use: host labels reversed, then path and query.
  function surt(url) {
    const u = new URL(url);
    return u.hostname.split(".").reverse().join(",") + (u.port ? ":" + u.port : "") + ")" + (u.pathname + u.search).toLowerCase();
  }
  async function waczFiles(records, page, now) {
    const index = [];
    const chunks = warcParts(records, now, undefined, index);
    const warc = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    chunks.reduce((at, c) => { warc.set(c, at); return at + c.length; }, 0);
    const lines = [];
    for (const e of index) {
      const r = e.record, mime = ((r.headers || []).find(([k]) => /^content-type$/i.test(k)) || ["", ""])[1].split(";")[0].trim();
      lines.push(`${surt(r.url)} ${e.date.replace(/\D/g, "").slice(0, 14)} ` + JSON.stringify({ url: r.url, mime, status: String(r.status | 0), digest: "sha256:" + await sha256(r.body), length: String(e.length), offset: String(e.offset), filename: "data.warc" }));
    }
    const when = (index[0] && index[0].date) || new Date(now || Date.now()).toISOString();
    const files = [
      { name: "archive/data.warc", data: warc },
      { name: "indexes/index.cdxj", data: enc.encode(lines.sort().join("\n") + "\n") },
      { name: "pages/pages.jsonl", data: enc.encode(JSON.stringify({ format: "json-pages-1.0", id: "pages", title: "Pages" }) + "\n" + JSON.stringify({ id: "page-1", url: page.url, ts: when, title: page.title || page.url }) + "\n") }
    ];
    const resources = [];
    for (const f of files) resources.push({ name: f.name.split("/").pop(), path: f.name, hash: "sha256:" + await sha256(f.data), bytes: f.data.length });
    files.push({ name: "datapackage.json", data: enc.encode(JSON.stringify({ profile: "data-package", wacz_version: "1.1.1", software: "FetchAll", created: when, title: page.title || page.url, mainPageUrl: page.url, mainPageDate: when, resources }, null, 2)) });
    return files;
  }

  // ---------- compare two saves ----------
  const SAVE_LINES = 6000; // a comparison table of this size still fits
  // Visible text of a saved HTML/Markdown file, as lines (no DOM needed).
  function saveLines(text) {
    let s = String(text || "");
    if (/<(!doctype|html|body)\b/i.test(s)) s = s.replace(/<(script|style|head)\b[\s\S]*?<\/\1>/gi, "").replace(/<\/?(p|div|h\d|li|tr|br|pre|ul|ol|table|section|article)\b[^>]*>/gi, "\n").replace(/<[^>]*>/g, "").replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: " " }[e]));
    return s.split(/\r?\n/).map(oneLine).filter((l) => l && !/^(saved:|Saved \d{4})/.test(l)).slice(0, SAVE_LINES + 1);
  }
  // Longest common subsequence diff: [["-"|"+"|" ", line]]
  function diffLines(a, b) {
    const n = a.length, m = b.length, w = m + 1, t = new Uint16Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i * w + j] = a[i] === b[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
    const out = [];
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) { out.push([" ", a[i]]); i++; j++; }
      else if (t[(i + 1) * w + j] >= t[i * w + j + 1]) out.push(["-", a[i++]]);
      else out.push(["+", b[j++]]);
    }
    while (i < n) out.push(["-", a[i++]]);
    while (j < m) out.push(["+", b[j++]]);
    return out;
  }

  async function sha256(data) {
    const h = await (root.crypto || globalThis.crypto).subtle.digest("SHA-256", bytes(data));
    return [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, "0")).join("");
  }
  // SHA-256 of a file of any size, one slice at a time (crypto.subtle wants it all at once)
  function sha256Stream() {
    const K = new Uint32Array(64), H = new Uint32Array(8), W = new Uint32Array(64), block = new Uint8Array(64);
    for (let n = 2, i = 0; i < 64; n++) {
      let prime = true;
      for (let d = 2; d * d <= n; d++) if (n % d === 0) { prime = false; break; }
      if (!prime) continue;
      if (i < 8) H[i] = (Math.sqrt(n) % 1) * 4294967296;
      K[i++] = (Math.cbrt(n) % 1) * 4294967296;
    }
    let held = 0, length = 0;
    const rot = (x, n) => (x >>> n) | (x << (32 - n));
    const compress = (d, at) => {
      for (let i = 0; i < 16; i++, at += 4) W[i] = (d[at] << 24) | (d[at + 1] << 16) | (d[at + 2] << 8) | d[at + 3];
      for (let i = 16; i < 64; i++) {
        const a = W[i - 15], b = W[i - 2];
        W[i] = (rot(b, 17) ^ rot(b, 19) ^ (b >>> 10)) + W[i - 7] + (rot(a, 7) ^ rot(a, 18) ^ (a >>> 3)) + W[i - 16];
      }
      let [a, b, c, d2, e, f, g, h] = H;
      for (let i = 0; i < 64; i++) {
        const t1 = (h + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + W[i]) | 0;
        const t2 = ((rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        h = g; g = f; f = e; e = (d2 + t1) | 0; d2 = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      H[0] += a; H[1] += b; H[2] += c; H[3] += d2; H[4] += e; H[5] += f; H[6] += g; H[7] += h;
    };
    const add = (data) => {
      let i = 0;
      length += data.length;
      if (held) {
        i = Math.min(64 - held, data.length);
        block.set(data.subarray(0, i), held);
        held += i;
        if (held < 64) return;
        compress(block, 0);
        held = 0;
      }
      for (; i + 64 <= data.length; i += 64) compress(data, i);
      if (i < data.length) { block.set(data.subarray(i)); held = data.length - i; }
    };
    const done = () => {
      const bits = length * 8;
      const tail = new Uint8Array((held < 56 ? 64 : 128) - held);
      tail[0] = 0x80;
      const v = new DataView(tail.buffer);
      v.setUint32(tail.length - 8, Math.floor(bits / 4294967296));
      v.setUint32(tail.length - 4, bits >>> 0);
      add(tail);
      return [...H].map((x) => x.toString(16).padStart(8, "0")).join("");
    };
    return { add, done };
  }
  async function sha256Blob(blob, onProgress) {
    const h = sha256Stream(), STEP = 4 << 20;
    for (let at = 0; at < blob.size; at += STEP) {
      h.add(new Uint8Array(await blob.slice(at, at + STEP).arrayBuffer()));
      if (onProgress) onProgress(Math.min(100, Math.round(((at + STEP) / blob.size) * 100)));
    }
    return h.done();
  }
  // A picture as 64 bits: is each of 8 x 8 points brighter than its right neighbour?
  // gray: 9 x 8 brightness values. Small differences mean the same picture again.
  function dHash(gray) {
    let bits = "";
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) bits += gray[y * 9 + x] > gray[y * 9 + x + 1] ? "1" : "0";
    return bits;
  }
  const bitsApart = (a, b) => { let n = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) n++; return n; };
  // list: [{key, bits, ratio, area}] -> the keys to hide, keeping the largest of each group
  function lookAlikes(list) {
    const kept = [], hide = [];
    for (const x of [...list].sort((a, b) => b.area - a.area)) {
      // a flat picture has no pattern to compare
      const flat = /^(0+|1+)$/.test(x.bits);
      if (!flat && kept.some((k) => bitsApart(k.bits, x.bits) <= 4 && Math.abs(k.ratio - x.ratio) < 0.05)) hide.push(x.key);
      else kept.push(x);
    }
    return hide;
  }
  const numbered = (i, total, name) => String(i + 1).padStart(Math.max(2, String(total).length), "0") + " " + name;

  FA.formats = { esc, oneLine, crc32, zipParts, zipPath, uniqueName, csvCell, toCsv, mdTable, stripTracking, linkGroup, formatLinks, parseUrlList, repeatKey, textFragment, isRisky, sniff, mismatch, assetScore, textOf, tableRows, toXhtml, toMarkdown, toText, applyHighlights, markdownDoc, readerHtml, SAVED_CSP, READER_CSS, epubParts, splitName, cite, ldItems, events, toIcs, recipes, recipeText, warcParts, waczFiles, surt, saveLines, diffLines, sha256, sha256Stream, sha256Blob, dHash, lookAlikes, SAVE_LINES, numbered, safeLink, safeSrc };
  if (typeof module !== "undefined" && module.exports) module.exports = FA.formats;
})(globalThis);
