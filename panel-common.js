// Shared by the Files and More views: saving what the panel builds, reading
// resources the user asked for, and the self-contained page copy.
(function () {
  const FA = window.FA, U = FA.util, F = FA.formats;
  const P = () => FA.panel; // set by popup.js

  const status = (t) => { P().statusEl.textContent = t || ""; };
  async function page(op, ...args) {
    const r = await P().bg({ kind: "x-page", op, args });
    if (!r.ok) throw new Error(r.error);
    if (r.data && r.data.error) throw new Error(r.data.error);
    return r.data;
  }
  // the tab's own address: a page without media has none in the media list
  let tab = { url: "", incognito: false };
  async function refreshTab() { const r = await P().bg({ kind: "x-tab" }); if (r.ok) tab = r; return tab; }
  const pageUrl = () => tab.url || P().page.mainUrl || P().page.url || "";
  const host = () => U.hostOf(pageUrl()) || "page";
  const today = () => new Date().toISOString().slice(0, 10);
  const stemFor = (title, url) => U.applyTemplate(P().settings.template, { title: U.cleanTitle(title || U.hostOf(url) || "page"), host: U.hostOf(url), date: today(), time: new Date().toTimeString().slice(0, 5).replace(":", "-") });

  // No cookies: a file that needs the site's session fails here and says so.
  async function fetchBytes(url, max) {
    // the address comes from the page: a public one may not reach into this computer or network
    if (U.leaksInward(url, pageUrl())) throw new Error("refused: a local network address");
    const r = await fetch(url, { credentials: "omit" });
    if (r.url && U.leaksInward(r.url, pageUrl())) { if (r.body) r.body.cancel().catch(() => {}); throw new Error("refused: a local network address"); }
    if (!r.ok) throw new Error("HTTP " + r.status);
    const limit = max || 100_000_000;
    if (+r.headers.get("content-length") > limit) throw new Error("too large");
    const chunks = [];
    let n = 0;
    const reader = r.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > limit) { reader.cancel().catch(() => {}); throw new Error("too large"); }
      chunks.push(value);
    }
    const data = new Uint8Array(n);
    let at = 0;
    for (const c of chunks) { data.set(c, at); at += c.length; }
    return { data, type: (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase(), status: r.status, headers: [...r.headers] };
  }
  // run fn over list, a few at a time
  async function pool(list, n, fn) {
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (i < list.length) { const k = i++; await fn(list[k], k); } }));
  }
  const dataUri = (data, type) => "data:" + (/^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : "application/octet-stream") + ";base64," + U.bytesToB64(data);

  let infoFiles = false;
  // Save something the panel built. Returns the Downloads-relative name.
  async function save(stem, ext, parts, type, about) {
    const blob = new Blob([].concat(parts), { type: type || "text/plain;charset=utf-8" });
    const filename = U.savePath([P().settings.saveFolder, (about && about.folder) || ""].filter(Boolean).join("/"), stem, ext);
    const put = async (b, name) => {
      if (FA.folder && (await FA.folder.save(name, b))) return;
      const url = URL.createObjectURL(b);
      try { return await chrome.downloads.download({ url, filename: name, saveAs: false, conflictAction: "uniquify" }); }
      finally { setTimeout(() => URL.revokeObjectURL(url), 60000); }
    };
    await put(blob, filename);
    const sha = blob.size < 300_000_000 ? await F.sha256(new Uint8Array(await blob.arrayBuffer())) : "";
    const record = { url: U.stripTokens((about && about.url) || (await refreshTab()).url || pageUrl()), title: (about && about.title) || stem, kind: (about && about.kind) || ext, filename, size: blob.size, sha256: sha, time: Date.now() };
    if (infoFiles) await put(new Blob([JSON.stringify({ title: record.title, source: record.url, saved: new Date(record.time).toISOString(), sha256: sha, licence: (about && about.licence) || "not declared by the page" }, null, 2)], { type: "application/json" }), filename + ".json");
    if (!(await refreshTab()).incognito) await P().bg({ kind: "x-store", list: "log", put: record });
    return filename;
  }

  // A question inside the panel (dialogs from a framed panel are unreliable).
  function confirmBar(where, message, yes) {
    return new Promise((resolve) => {
      const { el, btn } = P();
      const done = (v) => { box.remove(); resolve(v); };
      const box = el("div", { class: "x-confirm", role: "alertdialog", "aria-label": "Please confirm" }, [
        el("span", { text: message }),
        el("div", { class: "row" }, [btn(yes || "Continue", yes || "Continue", () => done(true), "x-yes"), btn("Cancel", "Cancel", () => done(false), "x-no")])
      ]);
      where.append(box);
      const back = document.activeElement;
      box.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); done(false); if (back && back.isConnected) back.focus(); } });
      box.querySelector(".x-no").focus();
    });
  }

  // ---------- self-contained page ----------
  const KEEPABLE = /^(image|font|audio\/|video\/)|^application\/(font|x-font|vnd\.ms-fontobject|octet-stream)/;
  async function selfContained(snap, progress) {
    const { nonce, resources, meta } = snap;
    const ref = (u) => { let i = resources.indexOf(u); if (i < 0) i = resources.push(u) - 1; return `${nonce}${i};`; };
    const styles = [];
    // addresses inside a sheet are relative to the sheet
    const rebase = (css, base) => css.replace(/url\(\s*(["']?)(?!data:|#)([^"')]+)\1\s*\)/g, (_, __, u) => { try { return `url("${new URL(u, base).href}")`; } catch { return "url()"; } });
    let imports = 0, lost = 0;
    // @import is replaced by the sheet it names (a saved page loads nothing later)
    const inline = async (css, base, depth) => {
      let out = "", last = 0;
      for (const m of css.matchAll(/@import\s+(?:url\(\s*)?["']?([^"')\s;]+)["']?\s*\)?([^;]*);/g)) {
        out += css.slice(last, m.index);
        last = m.index + m[0].length;
        try {
          if (depth > 2 || ++imports > 40) throw new Error("too many imports");
          const at = new URL(m[1], base).href;
          const sub = await inline(rebase(new TextDecoder().decode((await fetchBytes(at, 3_000_000)).data), at), at, depth + 1);
          const media = m[2].trim();
          out += /^[\w\s(),:.\/-]+$/.test(media) && !/^(layer|supports)/.test(media) ? `@media ${media}{${sub}}` : sub;
        } catch { lost++; }
      }
      return out + css.slice(last);
    };
    for (const s of snap.sheets) {
      let css = s.css || "";
      if (s.href) {
        try { css = new TextDecoder().decode((await fetchBytes(s.href, 3_000_000)).data); } catch { lost++; continue; }
        css = rebase(css, s.href);
      }
      css = (await inline(css, s.href || meta.pageUrl, 0)).replace(/url\(\s*"(https?:[^"]+)"\s*\)/g, (_, u) => `url("${ref(u)}")`);
      styles.push(`<style${s.media ? ` media="${F.esc(s.media)}"` : ""}>${css.replace(/<\/(style)/gi, "<\\/$1")}</style>`);
    }
    const got = new Array(resources.length).fill("");
    let total = 0, missed = Math.max(0, resources.length - 600) + lost;
    await pool(resources.slice(0, 600), 6, async (url, i) => {
      if (total > 80_000_000) { missed++; return; }
      try {
        const r = await fetchBytes(url, 12_000_000);
        const type = r.type || "application/octet-stream";
        if (!KEEPABLE.test(type) && !/\.(woff2?|ttf|otf|png|jpe?g|gif|webp|svg|avif|ico)(\?|$)/i.test(url)) { missed++; return; }
        total += r.data.length;
        got[i] = dataUri(r.data, type);
      } catch { missed++; }
      if (progress) progress(i + 1, resources.length);
    });
    const fill = (s) => s.replace(new RegExp(nonce + "(\\d+);", "g"), (_, i) => got[+i] || "data:,");
    const head = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${F.SAVED_CSP}"><meta name="fetchall-source" content="${F.esc(U.stripTokens(F.stripTracking(meta.pageUrl)))}"><meta name="fetchall-saved" content="${new Date().toISOString()}">`;
    let html = snap.html.replace(/<meta\s+charset=[^>]*>/gi, "");
    html = html.replace(/<head(\s[^>]*)?>/i, (m) => m + head);
    html = html.replace(/<\/head>/i, () => styles.join("\n") + "</head>");
    return { html: "<!doctype html>\n" + fill(html), missed };
  }

  // Pictures of article trees, for EPUB and reader copies.
  const imageUrls = (tree, out) => {
    for (const n of [].concat(tree || [])) {
      if (!n || typeof n === "string") continue;
      if (n.t === "img" && n.a && /^(https?:|data:image\/)/i.test(n.a.src || "")) out.add(n.a.src);
      imageUrls(n.c, out);
    }
    return out;
  };
  async function images(trees) {
    const urls = [...trees.reduce((s, t) => imageUrls(t, s), new Set())].slice(0, 300);
    const map = new Map();
    let total = 0, n = 0;
    await pool(urls, 6, async (url) => {
      if (total > 80_000_000) return;
      try {
        const r = await fetchBytes(url, 12_000_000);
        const ext = ({ "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/svg+xml": "svg", "image/avif": "avif" })[r.type];
        if (!ext) return;
        total += r.data.length;
        map.set(url, { name: `i${++n}.${ext}`, type: r.type, data: r.data });
      } catch {}
    });
    return map;
  }
  const embed = (tree, map) => [].concat(tree || []).map((n) => {
    if (typeof n === "string") return n;
    if (n.t === "img" && map.has(n.a && n.a.src)) { const im = map.get(n.a.src); return { ...n, a: { ...n.a, src: dataUri(im.data, im.type) } }; }
    return n.c ? { ...n, c: embed(n.c, map) } : n;
  });

  FA.common = { status, page, host, pageUrl, refreshTab, today, stemFor, fetchBytes, pool, dataUri, save, confirmBar, selfContained, images, embed, get infoFiles() { return infoFiles; }, set infoFiles(v) { infoFiles = !!v; } };
})();
