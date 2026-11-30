// Names a video after what the page shows NOW. Single-page sites keep the first
// page's og:title (or even the whole title) after you switch episode.
(function (g) {
  const EP = /\b(?:episode|ep\.?|s\d{1,2}\s?e)\s*0*(\d{1,4})\b/i;
  const epOf = (s) => { const m = EP.exec(s || ""); return m ? Number(m[1]) : null; };
  const KEYS = ["title", "ogTitle", "h1"];
  const where = (u) => {
    try {
      const x = new URL(u);
      for (const k of ["t", "time", "start", "ts"]) x.searchParams.delete(k);
      return x.pathname + "?" + x.searchParams + (/[\/=]/.test(x.hash) ? x.hash : "");
    } catch { return u || ""; }
  };

  // first: { url, title, ogTitle, h1, activeEp } as first seen; now: the same, current.
  function fresh(first, now) {
    const out = { title: now.title || "", ogTitle: now.ogTitle || "", h1: now.h1 || "" };
    if (!first) return out;
    const switched = where(first.url) !== where(now.url) || !!(now.activeEp && first.activeEp && now.activeEp !== first.activeEp);
    const titleEp = epOf(out.title), ogEp = epOf(out.ogTitle);
    const disagree = out.title !== first.title && titleEp !== null && ogEp !== null && titleEp !== ogEp;
    if (!switched && !disagree) return out;

    // Whatever changed since the first look is the current one.
    const changed = KEYS.filter((k) => out[k] && out[k] !== first[k]);
    if (changed.length) for (const k of KEYS) if (!changed.includes(k)) out[k] = "";

    // The names may not have moved on at all: then trust the highlighted episode.
    const want = switched ? now.activeEp : null;
    if (!want) return out;
    const names = [out.title, out.h1, out.ogTitle].filter(Boolean);
    if (names.some((n) => epOf(n) === want)) {
      for (const k of KEYS) if (epOf(out[k]) !== want) out[k] = "";
      return out;
    }
    const base = names.find((n) => epOf(n) !== null) || names[0] || "";
    const name = epOf(base) !== null
      ? base.replace(EP, (m, num) => {
          const head = m.slice(0, m.length - num.length).replace(/0+$/, "");
          const width = m.length - head.length;
          return head + String(want).padStart(width, "0");
        })
      : (base ? base + " - " : "") + "Episode " + want;
    return { title: name, ogTitle: "", h1: "" };
  }

  // The episode the page highlights, only inside something that looks like an episode list.
  function activeEpisode(doc) {
    const found = new Set();
    const marked = doc.querySelectorAll('[aria-current="true"], [aria-current="page"], .active, .current, .selected, .is-active, .playing');
    for (const el of Array.from(marked).slice(0, 60)) {
      const own = el.getAttribute("data-episode") || el.getAttribute("data-ep") || el.getAttribute("data-episode-number");
      let n = /^\d{1,4}$/.test(own || "") ? Number(own) : null;
      if (n === null && el.closest('[class*="episode" i], [id*="episode" i], [class*="ep-" i], [id*="ep-" i], [class*="eps" i]')) {
        const text = (el.textContent || "").trim().replace(/\s+/g, " ");
        const m = text.length <= 60 && /^(?:episode|ep\.?)?\s*0*(\d{1,4})\b/i.exec(text);
        const num = el.getAttribute("data-number");
        n = /^\d{1,4}$/.test(num || "") ? Number(num) : m ? Number(m[1]) : null;
      }
      if (n) found.add(n);
    }
    return found.size === 1 ? [...found][0] : null;
  }

  g.FATitle = { fresh, activeEpisode, epOf };
  if (typeof module !== "undefined" && module.exports) module.exports = g.FATitle;
})(typeof globalThis !== "undefined" ? globalThis : this);
