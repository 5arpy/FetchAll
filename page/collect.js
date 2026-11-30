// FetchAll page reader, injected only when the user asks for a Files or More
// tool. Reads what the page shows; changes nothing except the marks the user
// asks for (point-and-pick, hide clutter, auto-scroll). Returns plain data.
(function () {
  if (window.__faPage) return;
  const abs = (u) => { try { return new URL(u, location.href).href; } catch { return ""; } };
  const absOr = (u) => (u ? abs(u) : "");
  const oneLine = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const q = (sel, root) => [...(root || document).querySelectorAll(sel)];
  const visible = (el) => { const s = getComputedStyle(el); return s.display !== "none" && s.visibility !== "hidden" && +s.opacity !== 0; };
  const meta = (...names) => {
    for (const n of names) {
      const m = document.querySelector(`meta[name="${n}" i], meta[property="${n}" i], meta[itemprop="${n}" i]`);
      if (m && m.content) return oneLine(m.content).slice(0, 500);
    }
    return "";
  };
  const ldBlocks = () => q('script[type="application/ld+json"]').slice(0, 20).map((s) => s.textContent.slice(0, 400000));
  const ldNodes = () => {
    const out = [];
    const walk = (o, d) => { if (!o || typeof o !== "object" || d > 4 || out.length > 200) return; if (Array.isArray(o)) return o.forEach((x) => walk(x, d + 1)); out.push(o); if (o["@graph"]) walk(o["@graph"], d + 1); };
    for (const b of ldBlocks()) { try { walk(JSON.parse(b), 0); } catch {} }
    return out;
  };

  // ---------- metadata ----------
  function pageMeta() {
    const ld = ldNodes().find((o) => /Article|Posting|CreativeWork|WebPage|Report|Recipe|Book/.test(String(o["@type"])) && (o.headline || o.name || o.author || o.datePublished)) || {};
    const names = (v) => [].concat(v || []).map((a) => oneLine(typeof a === "string" ? a : a && a.name)).filter((n) => n && !/^https?:/.test(n));
    let authors = q('meta[name="citation_author" i]').map((m) => oneLine(m.content)).filter(Boolean);
    if (!authors.length) authors = names(ld.author);
    if (!authors.length) authors = names(meta("author", "article:author", "dc.creator", "parsely-author"));
    if (!authors.length) authors = names(q('[rel="author"]').slice(0, 1).map((a) => a.textContent));
    const canon = document.querySelector('link[rel="canonical"]');
    let url = location.href;
    try { if (canon && new URL(canon.href).host === location.host) url = canon.href; } catch {}
    const h1 = q("h1").find(visible);
    const lic = document.querySelector('[rel~="license"][href]');
    const time = document.querySelector("article time[datetime], time[pubdate]");
    const icon = document.querySelector('link[rel~="icon" i], link[rel="apple-touch-icon" i]');
    return {
      title: (meta("citation_title", "og:title") || oneLine(ld.headline) || oneLine(h1 && h1.textContent) || oneLine(document.title)).slice(0, 300),
      authors: authors.slice(0, 30),
      author: authors.slice(0, 3).join(", "),
      site: meta("og:site_name") || location.hostname.replace(/^www\./, ""),
      publisher: meta("citation_publisher", "dc.publisher") || names(ld.publisher)[0] || "",
      published: meta("citation_publication_date", "citation_date", "article:published_time", "datePublished", "dc.date") || String(ld.datePublished || "") || (time ? time.getAttribute("datetime") : ""),
      url,
      pageUrl: location.href,
      lang: document.documentElement.lang || "",
      description: meta("description", "og:description").slice(0, 500),
      doi: meta("citation_doi", "dc.identifier.doi", "prism.doi").replace(/^(doi:|https?:\/\/(dx\.)?doi\.org\/)/i, ""),
      journal: meta("citation_journal_title", "prism.publicationName"),
      volume: meta("citation_volume"),
      issue: meta("citation_issue"),
      pages: [meta("citation_firstpage"), meta("citation_lastpage")].filter(Boolean).join("-"),
      pdf: absOr(meta("citation_pdf_url") || (document.querySelector('link[rel="alternate"][type="application/pdf"]') || {}).href),
      license: lic ? abs(lic.getAttribute("href")) : meta("dc.rights", "copyright") || (typeof ld.license === "string" ? ld.license : ""),
      licenseText: lic ? oneLine(lic.textContent || lic.title).slice(0, 120) : "",
      image: absOr(meta("og:image", "twitter:image")),
      icon: icon ? abs(icon.getAttribute("href")) : abs("/favicon.ico")
    };
  }

  // ---------- pay / sign-up screens: never saved around ----------
  const GATE_WORDS = /subscribe|subscription|paywall|sign ?up|sign ?in|log ?in|register|create (an |a free )?account|members? only|continue reading|unlock/i;
  function isGate(el) {
    if (el.querySelector && el.querySelector('input[type="password"]')) return true;
    const hint = `${el.id} ${typeof el.className === "string" ? el.className : ""}`;
    if (/pay-?wall|reg-?wall|subscribe-?wall|login-?wall|meter(ed)?-?wall/i.test(hint)) return true;
    const s = getComputedStyle(el);
    if (s.position !== "fixed" && s.position !== "sticky" && el.getAttribute("role") !== "dialog" && !el.matches("dialog")) return false;
    const r = el.getBoundingClientRect();
    return r.width * r.height > innerWidth * innerHeight * 0.3 && GATE_WORDS.test(el.textContent.slice(0, 3000));
  }
  function gated() {
    return q('[class*="paywall" i], [id*="paywall" i], [class*="regwall" i], [role="dialog"], dialog[open], body > div, body > section, body > aside').slice(0, 600).some((el) => {
      if (!visible(el)) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 200 || r.height < 80) return false;
      const hint = `${el.id} ${typeof el.className === "string" ? el.className : ""}`;
      if (/pay-?wall|reg-?wall/i.test(hint)) return GATE_WORDS.test(el.textContent.slice(0, 3000));
      const s = getComputedStyle(el);
      return (s.position === "fixed" || el.matches('dialog[open], [role="dialog"][aria-modal="true"]')) && r.width * r.height > innerWidth * innerHeight * 0.35 && GATE_WORDS.test(el.textContent.slice(0, 3000));
    });
  }

  // ---------- DOM -> article tree ----------
  const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "IFRAME", "OBJECT", "EMBED", "FORM", "BUTTON", "INPUT", "SELECT", "TEXTAREA", "NAV", "SVG", "CANVAS", "VIDEO", "AUDIO", "DIALOG"]);
  const JUNK = /(^|[-_ ])(comments?|share|sharing|social|related|recommended|promo|advert|ads?|sidebar|cookie|consent|newsletter|breadcrumbs?|toolbar|skip|popup|modal)([-_ ]|$)/i;
  const RENAME = { B: "strong", I: "em", STRIKE: "s", DEL: "s", TT: "code" };
  const KEEP = new Set(["H1", "H2", "H3", "H4", "H5", "H6", "P", "UL", "OL", "LI", "A", "STRONG", "EM", "CODE", "BLOCKQUOTE", "TABLE", "THEAD", "TBODY", "TFOOT", "TR", "TH", "TD", "CAPTION", "BR", "HR", "FIGURE", "FIGCAPTION", "SUP", "SUB", "DL", "DT", "DD", "MARK", "S", "U", "KBD", "DIV"]);
  function mathNode(m) {
    const ann = m.querySelector('annotation[encoding="application/x-tex"], annotation[encoding="TeX"]');
    const walk = (n) => {
      if (n.nodeType === 3) return n.textContent;
      if (n.nodeType !== 1 || /^annotation/i.test(n.localName)) return null;
      return { t: n.localName, c: [...n.childNodes].map(walk).filter((x) => x !== null) };
    };
    return { t: "math", a: { tex: oneLine((ann && ann.textContent) || m.getAttribute("alttext") || ""), block: m.getAttribute("display") === "block" }, c: [...m.children].map(walk).filter(Boolean) };
  }
  function toTree(root, opts) {
    const o = opts || {};
    let count = 0;
    const walk = (n, inPre) => {
      if (count++ > 40000) return null;
      if (n.nodeType === 3) { const t = inPre ? n.textContent : n.textContent.replace(/\s+/g, " "); return t || null; }
      if (n.nodeType !== 1) return null;
      const tag = n.tagName.toUpperCase();
      if (tag === "MATH") return mathNode(n);
      if (tag === "SCRIPT" && /^math\/tex/.test(n.type)) return { t: "math", a: { tex: n.textContent, block: /display/.test(n.type) }, c: [] };
      const cls = typeof n.className === "string" ? n.className : "";
      if (/(^| )(katex|mwe-math-element|MathJax\w*)( |$)/.test(cls)) { const m = n.querySelector("math"); return m ? mathNode(m) : null; }
      if (SKIP.has(tag)) return null;
      if (n !== root && !o.detached) {
        if (!visible(n) || n.getAttribute("aria-hidden") === "true" || n.hidden) return null;
        if (tag === "ASIDE" || tag === "FOOTER") return null;
        if (JUNK.test(cls + " " + n.id) && !/^(P|LI|PRE|CODE|TABLE|BODY|HTML|ARTICLE|MAIN)$/.test(tag) && linkDensity(n) > 0.25) return null;
      }
      if (tag === "IMG") {
        const src = abs(n.currentSrc || n.getAttribute("data-src") || n.getAttribute("src") || "");
        if (!src || (n.naturalWidth && n.naturalWidth <= 2)) return null;
        return { t: "img", a: { src: src.length < 2_000_000 ? src : "", alt: oneLine(n.alt).slice(0, 300) } };
      }
      if (tag === "PRE") {
        const code = n.querySelector("code");
        const lang = (`${n.className} ${code ? code.className : ""}`.match(/(?:language|lang|highlight-source)-([\w+-]+)/) || [])[1] || "";
        return { t: "pre", a: { lang }, c: [n.innerText || n.textContent] };
      }
      const c = [...n.childNodes].map((x) => walk(x, inPre)).filter((x) => x !== null);
      const name = RENAME[tag] || (KEEP.has(tag) ? tag.toLowerCase() : "");
      if (!name) return c.length === 1 ? c[0] : c.length ? { t: /^(SECTION|ARTICLE|MAIN|HEADER|DETAILS|SUMMARY|CENTER)$/.test(tag) ? "div" : "span", c } : null;
      if (!c.length && !/^(br|hr|td|th)$/.test(name)) return null;
      const node = { t: name, c };
      if (name === "a") { const h = n.getAttribute("href"); if (h) node.a = { href: abs(h) }; }
      if ((name === "td" || name === "th") && (n.colSpan > 1 || n.rowSpan > 1)) node.a = { colspan: n.colSpan, rowspan: n.rowSpan };
      return node;
    };
    const t = walk(root, false);
    if (!t) return [];
    return typeof t === "object" && /^(div|span)$/.test(t.t) ? t.c : [t];
  }
  const linkDensity = (el) => { const all = el.textContent.length || 1; return q("a", el).reduce((s, a) => s + a.textContent.length, 0) / all; };
  function mainElement() {
    const known = q('[itemprop="articleBody"], article, main, [role="main"]').filter((e) => visible(e) && e.textContent.trim().length > 200);
    const score = new Map();
    for (const p of q("p, pre, li").slice(0, 3000)) {
      const len = p.textContent.trim().length;
      if (len < 30 || !p.parentElement) continue;
      const w = len * (1 - linkDensity(p));
      score.set(p.parentElement, (score.get(p.parentElement) || 0) + w);
      const up = p.parentElement.parentElement;
      if (up) score.set(up, (score.get(up) || 0) + w / 2);
    }
    const best = [...score].sort((a, b) => b[1] - a[1])[0];
    if (known.length) {
      const k = known.sort((a, b) => b.textContent.length - a.textContent.length)[0];
      // a listing page has several articles: prefer the block that holds the text
      if (!best || k.contains(best[0]) || known.length === 1) return k;
    }
    return best ? best[0] : document.body;
  }
  // how: "article" (default), "selection", "picked", "page"
  function article(how) {
    if (gated()) return { error: "This page is showing a pay or sign-up screen. FetchAll does not save around those." };
    let tree;
    if (how === "selection") {
      const sel = getSelection();
      if (!sel || sel.isCollapsed) return { error: "Nothing is selected on the page." };
      const box = document.createElement("div");
      for (let i = 0; i < sel.rangeCount; i++) box.append(sel.getRangeAt(i).cloneContents());
      tree = toTree(box, { detached: true });
    } else if (how === "picked") {
      if (!state.picked || !state.picked.isConnected) return { error: "Point at a part of the page first." };
      tree = toTree(state.picked);
    } else tree = toTree(how === "page" ? document.body : mainElement());
    if (!tree.length) return { error: "No readable text found on this page." };
    return { meta: pageMeta(), tree };
  }

  // ---------- text, tables, code, equations, declared data ----------
  function tables() {
    const out = [];
    for (const t of q("table")) {
      if (!visible(t) || t.querySelector("table")) continue;
      const grid = [];
      [...t.rows].slice(0, 5000).forEach((tr, r) => {
        grid[r] = grid[r] || [];
        let col = 0;
        for (const cell of tr.cells) {
          while (grid[r][col] !== undefined) col++;
          const text = oneLine(cell.innerText || cell.textContent);
          for (let dy = 0; dy < Math.min(cell.rowSpan || 1, 200); dy++) {
            grid[r + dy] = grid[r + dy] || [];
            for (let dx = 0; dx < Math.min(cell.colSpan || 1, 100); dx++) grid[r + dy][col + dx] = dy || dx ? "" : text;
          }
          col += cell.colSpan || 1;
        }
      });
      const width = Math.max(0, ...grid.map((r) => r.length));
      if (grid.length < 2 || width < 2) continue;
      out.push({ caption: oneLine((t.caption && t.caption.textContent) || t.getAttribute("aria-label") || "").slice(0, 120), rows: grid.map((r) => Array.from({ length: width }, (_, i) => r[i] || "")) });
      if (out.length >= 60) break;
    }
    return out;
  }
  function codeBlocks() {
    return q("pre").filter(visible).slice(0, 200).map((p) => {
      const code = p.querySelector("code");
      return { lang: (`${p.className} ${code ? code.className : ""}`.match(/(?:language|lang|highlight-source)-([\w+-]+)/) || [])[1] || "", text: (p.innerText || p.textContent).slice(0, 500000) };
    }).filter((b) => b.text.trim());
  }
  function equations() {
    const out = [], seen = new Set();
    const add = (tex, mathml) => { const key = tex || mathml; if (key && !seen.has(key) && out.length < 300) { seen.add(key); out.push({ tex: String(tex || "").slice(0, 5000), mathml: String(mathml || "").slice(0, 20000) }); } };
    for (const m of q("math")) {
      const ann = m.querySelector('annotation[encoding="application/x-tex"], annotation[encoding="TeX"]');
      add(oneLine((ann && ann.textContent) || m.getAttribute("alttext") || ""), m.outerHTML);
    }
    for (const s of q('script[type^="math/tex"]')) add(oneLine(s.textContent), "");
    for (const i of q('img.tex, img[class*="math-fallback"]')) add(oneLine(i.alt), "");
    return out;
  }
  const selectionText = () => String(getSelection() || "").trim().slice(0, 20000);

  // ---------- files ----------
  const largest = (srcset) => {
    let top = "", topW = 0;
    // candidates are "url descriptor"; commas inside a URL are not followed by a space
    for (const part of String(srcset || "").split(/,\s+|,(?=https?:|\/)/)) {
      const [u, d] = part.trim().split(/\s+/);
      const w = parseFloat(d) || 1;
      if (u && w > topW) { top = u.replace(/,$/, ""); topW = w; }
    }
    return { url: top, w: topW };
  };
  const IMG_URL = /\.(jpe?g|png|gif|webp|avif|svg|bmp|tiff?)(?=$|[?#])/i;
  function files(opts) {
    const o = opts || {};
    const out = [], seen = new Map();
    const sel = getSelection();
    const inSel = (el) => !!(sel && !sel.isCollapsed && sel.containsNode(el, true));
    const push = (url, hint, extra) => {
      url = url ? abs(url) : "";
      if (!url || !/^(https?:|data:image\/)/i.test(url)) return;
      if (url.startsWith("data:") && url.length > 3_000_000) return;
      const old = seen.get(url);
      if (old) { if (!old.w && extra.w) { old.w = extra.w; old.h = extra.h; } if (!old.alt && extra.alt) old.alt = extra.alt; if (extra.selected) old.selected = true; return; }
      const item = { url, hint, ...extra };
      seen.set(url, item);
      out.push(item);
    };
    let bgSeen = 0, svg = 0;
    // one walk in page order, so numbering follows what the reader sees
    for (const el of q("img, picture source[srcset], video, audio, a[href], svg, canvas, div, section, header, span, figure, li").slice(0, 20000)) {
      const tag = el.tagName.toUpperCase();
      if (tag === "IMG") {
        const alt = oneLine(el.alt).slice(0, 200);
        const cur = el.currentSrc || el.src || el.getAttribute("data-src") || "";
        const big = largest(el.getAttribute("srcset") || el.getAttribute("data-srcset"));
        const link = el.closest("a[href]");
        // a wiki's "File:name.jpg" link opens a page, not the larger picture
        const full = link && IMG_URL.test(link.href) && !/\/wiki\/[^/]+:[^/]*$/.test(link.pathname || "") ? link.href : "";
        const small = big.url && abs(big.url) !== abs(cur);
        if (full && abs(full) !== abs(cur)) push(full, "image", { alt, full: true, thumb: abs(cur), selected: inSel(el) });
        if (small) push(big.url, "image", { alt, selected: inSel(el) });
        if (cur) push(cur, "image", { w: el.naturalWidth || 0, h: el.naturalHeight || 0, alt, smaller: !!(full || small), selected: inSel(el) });
      } else if (tag === "SOURCE") {
        push(largest(el.getAttribute("srcset")).url, "image", {});
      } else if (tag === "VIDEO" || tag === "AUDIO") {
        const kind = tag === "AUDIO" ? "audio" : "video";
        const src = el.currentSrc || el.src;
        if (src && !src.startsWith("blob:")) push(src, kind, {});
        for (const s of el.querySelectorAll("source[src]")) push(s.src, kind, {});
        if (el.poster) push(el.poster, "image", { alt: "poster" });
      } else if (tag === "A") {
        const text = oneLine(el.textContent || el.title || el.getAttribute("aria-label")).slice(0, 200);
        // inside an SVG drawing the address is an object, not a string
        push(typeof el.href === "string" ? el.href : el.getAttribute("href") || el.getAttribute("xlink:href") || "", "", { text, download: el.hasAttribute("download"), selected: inSel(el) });
      } else if (tag === "SVG") {
        const r = el.getBoundingClientRect();
        if (svg >= 100 || r.width < 32 || r.height < 32 || el.parentElement.closest("svg")) continue;
        const copy = el.cloneNode(true);
        for (const n of [copy, ...copy.querySelectorAll("*")]) {
          if (/^(script|foreignobject)$/i.test(n.localName)) { n.remove(); continue; }
          for (const a of [...n.attributes]) if (/^on/i.test(a.name) || (/href$/i.test(a.name) && !/^(#|data:image\/)/i.test(a.value))) n.removeAttribute(a.name);
        }
        copy.setAttribute("xmlns", "http://www.w3.org/2000/svg");
        if (!copy.getAttribute("width")) { copy.setAttribute("width", Math.round(r.width)); copy.setAttribute("height", Math.round(r.height)); }
        copy.style.color = getComputedStyle(el).color;
        const text = new XMLSerializer().serializeToString(copy);
        if (text.length > 500000) continue;
        svg++;
        push("data:image/svg+xml;charset=utf-8," + encodeURIComponent(text), "image", { w: Math.round(r.width), h: Math.round(r.height), alt: oneLine(el.getAttribute("aria-label") || (el.querySelector("title") || {}).textContent) || "inline drawing" });
      } else if (tag === "CANVAS") {
        if (el.width < 32 || el.height < 32) continue;
        try { push(el.toDataURL("image/png"), "image", { w: el.width, h: el.height, alt: "canvas" }); } catch { /* drawn from another site: the browser forbids reading it */ }
      } else if (bgSeen++ < 4000) {
        const r = el.getBoundingClientRect();
        if (r.width < 120 || r.height < 80) continue;
        const bg = getComputedStyle(el).backgroundImage;
        const m = bg && bg.match(/url\(["']?([^"')]+)["']?\)/);
        if (m) push(m[1], "image", { alt: "background" });
      }
    }
    const m = pageMeta();
    if (m.image) push(m.image, "image", { alt: "share image" });
    for (const l of q('link[rel~="icon" i], link[rel="apple-touch-icon" i]')) push(l.href, "image", { alt: "site icon" });
    if (m.pdf) push(m.pdf, "", { text: [m.authors[0], m.title].filter(Boolean).join(" - "), paper: true });
    return { frameUrl: location.href, title: document.title, license: m.license, licenseText: m.licenseText, author: m.author, items: out.slice(0, o.max || 3000) };
  }

  // ---------- load lazy images: the user starts and stops it ----------
  const state = { picked: null, picking: "", hidden: [], scroll: null, cards: null };
  function autoscroll(on) {
    clearInterval(state.scroll);
    state.scroll = null;
    if (!on) return { running: false };
    let steps = 0, still = 0, last = -1;
    state.scroll = setInterval(() => {
      const el = document.scrollingElement || document.documentElement;
      const before = el.scrollTop;
      el.scrollBy(0, Math.max(200, innerHeight * 0.8));
      still = el.scrollTop === before && el.scrollHeight === last ? still + 1 : 0;
      last = el.scrollHeight;
      if (still >= 4 || ++steps > 200) autoscroll(false);
    }, 500);
    return { running: true };
  }

  // the floating panel: an empty box (closed shadow root) directly under <html>
  const panelHost = (el) => el.tagName === "DIV" && el.parentElement === document.documentElement && !el.childElementCount && !el.textContent;

  // ---------- point and pick / hide clutter ----------
  let ui = null;
  function stopPick() {
    if (!ui) return;
    for (const [t, f] of ui.listeners) removeEventListener(t, f, true);
    ui.box.remove(); ui.bar.remove(); ui = null;
    state.picking = "";
  }
  const ours = (el) => !el || (ui && (el === ui.bar || el === ui.box)) || (el.tagName === "IFRAME" && /^(chrome|moz)-extension:/.test(el.src)) || panelHost(el) || el === document.body || el === document.documentElement;
  // mode: "part" (save it), "hide" (clutter), "card" (a list)
  function pick(mode) {
    stopPick();
    state.picking = mode;
    const box = document.createElement("div"), bar = document.createElement("div");
    box.style.cssText = "position:fixed;pointer-events:none;border:2px solid #1f9dff;background:rgba(31,157,255,.15);z-index:2147483646;display:none";
    bar.style.cssText = "position:fixed;left:50%;bottom:12px;transform:translateX(-50%);z-index:2147483646;background:#151a24;color:#fff;font:13px sans-serif;padding:8px 12px;border-radius:10px;box-shadow:0 2px 12px rgba(0,0,0,.4);cursor:pointer";
    bar.textContent = (mode === "hide" ? "Click things to hide them before saving." : mode === "card" ? "Click one item of the list." : "Click the part to save.") + " Esc or click here to finish.";
    document.documentElement.append(box, bar);
    const over = (e) => {
      const el = e.target;
      if (ours(el)) return (box.style.display = "none");
      const r = el.getBoundingClientRect();
      Object.assign(box.style, { display: "block", left: r.left + "px", top: r.top + "px", width: r.width + "px", height: r.height + "px" });
    };
    const click = (e) => {
      if (e.target === bar) { e.preventDefault(); e.stopPropagation(); return stopPick(); }
      if (ours(e.target)) return;
      e.preventDefault(); e.stopImmediatePropagation();
      const el = e.target;
      if (state.picking === "hide") {
        // nothing is hidden while a pay or sign-up screen is up, backdrops included
        let up = gated() ? null : el;
        for (let n = el; n && n !== document.body; n = n.parentElement) if (isGate(n)) up = null;
        if (!up) { bar.textContent = "That is a pay or sign-up screen: it stays. Esc to finish."; return; }
        state.hidden.push([el, el.style.display]);
        el.style.setProperty("display", "none", "important");
        box.style.display = "none";
      } else {
        if (state.picking === "card") state.cards = readCards(el);
        else state.picked = el;
        stopPick();
      }
    };
    const key = (e) => { if (e.key === "Escape") { e.preventDefault(); stopPick(); } };
    const block = (e) => { if (!ours(e.target)) { e.preventDefault(); e.stopImmediatePropagation(); } };
    ui = { box, bar, listeners: [["mouseover", over], ["click", click], ["keydown", key], ["mousedown", block], ["mouseup", block], ["pointerdown", block]] };
    for (const [t, f] of ui.listeners) addEventListener(t, f, true);
    return { ok: true };
  }
  function pickState() {
    return { picking: state.picking, picked: !!(state.picked && state.picked.isConnected), hidden: state.hidden.length, cards: state.cards };
  }
  function unhide() {
    for (const [el, d] of state.hidden.splice(0)) el.style.display = d;
    return pickState();
  }
  // Find the list around the clicked element and read one row per item.
  function readCards(el) {
    const sameKind = (n) => (n.parentElement ? [...n.parentElement.children].filter((c) => c.tagName === n.tagName && (!n.classList.length || [...n.classList].some((k) => c.classList.contains(k)))) : [n]);
    let item = el, group = sameKind(el);
    for (let n = el; n && n !== document.body; n = n.parentElement) {
      const g = sameKind(n);
      if (g.length >= 3 && n.children.length >= 1) { item = n; group = g; break; }
      if (g.length > group.length) { item = n; group = g; }
    }
    const columns = [];
    const rows = group.slice(0, 2000).map((card) => {
      const row = {};
      const put = (k, v) => {
        if (!v) return;
        let key = k;
        for (let i = 2; row[key] !== undefined; i++) key = `${k} ${i}`;
        row[key] = v.slice(0, 2000);
        if (!columns.includes(key)) columns.push(key);
      };
      const walk = (n) => {
        if (!visible(n)) return;
        const name = (n.classList && n.classList[0]) || n.tagName.toLowerCase();
        if (n.tagName === "A" && n.href) put(name + " link", n.href);
        if (n.tagName === "IMG") { put(name + " image", abs(n.currentSrc || n.src)); put(name + " alt", oneLine(n.alt)); }
        const own = oneLine([...n.childNodes].filter((c) => c.nodeType === 3).map((c) => c.textContent).join(" "));
        if (own) put(name, own);
        [...n.children].forEach(walk);
      };
      walk(card);
      return row;
    });
    const cols = columns.slice(0, 30);
    return { count: rows.length, tag: item.tagName.toLowerCase(), rows: [cols, ...rows.map((r) => cols.map((c) => r[c] || ""))] };
  }

  // ---------- one self-contained copy of the page ----------
  const cssText = (sheet, depth) => {
    const base = sheet.href || document.baseURI;
    const rules = [...sheet.cssRules];
    return rules.map((r) => {
      if (r.styleSheet && depth < 3) { try { return cssText(r.styleSheet, depth + 1); } catch { return ""; } }
      return r.cssText.replace(/url\(\s*(["']?)(?!data:|#)([^"')]+)\1\s*\)/g, (_, __, u) => { try { return `url("${new URL(u, base).href}")`; } catch { return "url()"; } });
    }).join("\n");
  };
  function snapshot(nonce) {
    const resources = [], sheets = [];
    const res = (u) => {
      const url = abs(u);
      if (/^data:/i.test(url)) return url;
      if (!/^https?:/i.test(url)) return "";
      let i = resources.indexOf(url);
      if (i < 0) i = resources.push(url) - 1;
      return `${nonce}${i};`;
    };
    for (const s of document.styleSheets) {
      if (s.disabled || (s.media && s.media.mediaText && !matchMedia(s.media.mediaText).matches && !/print/.test(s.media.mediaText))) continue;
      const media = (s.media && s.media.mediaText) || "";
      try { sheets.push({ css: cssText(s, 0), media }); } catch { if (s.href && /^https?:/.test(s.href)) sheets.push({ href: s.href, media }); }
    }
    const live = [document.documentElement, ...document.documentElement.querySelectorAll("*")];
    const root = document.documentElement.cloneNode(true);
    const copy = [root, ...root.querySelectorAll("*")];
    const drop = [];
    copy.forEach((el, i) => {
      const from = live[i], tag = el.localName;
      if (/^(script|noscript|template|object|embed|applet|base|style|portal)$/.test(tag) || (tag === "link" && !/icon/i.test(el.rel)) || (tag === "meta" && (el.httpEquiv || /csrf|token|nonce/i.test(el.name)))) return drop.push(el);
      if (panelHost(from) || (tag === "iframe" && /^(chrome|moz)-extension:/.test(from.src || ""))) return drop.push(el);
      if (tag === "input" && /^(hidden|password|file)$/i.test(el.type)) return drop.push(el);
      for (const a of [...el.attributes]) {
        const n = a.name.toLowerCase();
        if (n.startsWith("on") || n === "nonce" || n === "integrity" || n === "ping" || n === "srcdoc" || n === "action" || n === "formaction" || /token|csrf|session/.test(n) || /^\s*(javascript|vbscript):/i.test(a.value)) el.removeAttribute(a.name);
      }
      if (tag === "input" || tag === "textarea") { el.removeAttribute("value"); if (tag === "textarea") el.textContent = ""; }
      if (tag === "a" || tag === "area") { const h = el.getAttribute("href"); if (h && !h.startsWith("#")) el.setAttribute("href", /^(https?:|mailto:)/i.test(abs(h)) ? abs(h) : "#"); }
      else if (tag === "img") {
        const r = from.getBoundingClientRect();
        if (from.complete && from.naturalWidth <= 2 && from.naturalHeight <= 2 && r.width <= 2) return drop.push(el); // tracking pixel
        const src = res(from.currentSrc || from.src || from.getAttribute("data-src") || "");
        for (const a of ["srcset", "sizes", "loading", "data-src", "data-srcset", "crossorigin"]) el.removeAttribute(a);
        if (src) el.setAttribute("src", src); else el.removeAttribute("src");
      } else if (tag === "source") drop.push(el);
      else if (tag === "video" || tag === "audio") {
        el.removeAttribute("src"); el.removeAttribute("autoplay");
        if (el.getAttribute("poster")) el.setAttribute("poster", res(el.getAttribute("poster")));
      } else if (tag === "iframe") {
        const a = document.createElement("a");
        const u = abs(from.getAttribute("src") || "");
        if (/^https?:/i.test(u)) { a.href = u; a.textContent = "Embedded frame: " + u.slice(0, 120); el.replaceWith(a); } else drop.push(el);
      } else if (tag === "canvas") {
        try { const img = document.createElement("img"); img.src = from.toDataURL(); img.width = from.clientWidth; el.replaceWith(img); } catch {}
      } else if (tag === "link") { const h = res(el.getAttribute("href") || ""); if (h) el.setAttribute("href", h); else drop.push(el); }
      else if (tag === "image" || tag === "use") for (const k of ["href", "xlink:href"]) { const h = el.getAttribute(k); if (h && !h.startsWith("#")) el.removeAttribute(k); }
      const style = el.getAttribute("style");
      if (style && style.includes("url(")) el.setAttribute("style", style.replace(/url\(\s*(["']?)(?!data:|#)([^"')]+)\1\s*\)/g, (_, __, u) => `url("${res(u)}")`));
    });
    drop.forEach((el) => el.remove());
    if (!root.querySelector("head")) root.prepend(document.createElement("head"));
    return { html: root.outerHTML, sheets, resources, nonce, meta: pageMeta() };
  }

  window.__faPage = {
    meta: pageMeta, article, tables, code: codeBlocks, equations, ld: () => ({ blocks: ldBlocks(), meta: pageMeta() }),
    selection: () => ({ text: selectionText(), meta: pageMeta() }), files, autoscroll, pick, stopPick: () => { stopPick(); return pickState(); }, pickState, unhide, snapshot
  };
})();
