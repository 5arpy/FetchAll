// Names a video after what the page shows NOW. Single-page sites keep the first
// page's og:title (or even the whole title) after you switch episode.
(function (g) {
  // "Episode 8", "Ep.8", "E08", "S02E08", "1x08", and the word in a few languages
  const WORD = "episode|episod(?:ul|io)?|épisode|folge|cap[ií]tulo|ep\\.?|s\\d{1,2}\\s?e|\\d{1,2}x(?=\\d)|e(?=\\d)";
  const EP = new RegExp("(?<![\\p{L}\\d])(?:" + WORD + ")[\\s:#._-]*0*(\\d{1,4})(?![\\p{L}\\d])", "iu");
  const epOf = (s) => { const m = EP.exec(s || ""); return m ? Number(m[1]) : null; };
  const KEYS = ["title", "ogTitle", "h1"];
  const where = (u) => {
    try {
      const x = new URL(u);
      for (const k of ["t", "time", "start", "ts"]) x.searchParams.delete(k);
      return x.pathname + "?" + x.searchParams + (/[\/=]/.test(x.hash) ? x.hash : "");
    } catch { return u || ""; }
  };

  // a title that moved on to another episode (and not a clock or a "(3) new" counter)
  const plain = (s) => String(s || "").replace(/^\s*[([]\d+\+?[)\]]\s*/, "");
  function movedOn(a, b) {
    const x = plain(a), y = plain(b);
    if (!x || !y || x === y) return false;
    const was = epOf(x), is = epOf(y);
    if (is !== null && was !== is) return true;
    return !/\d:\d\d/.test(x + y) && /\d/.test(x) && x.replace(/\d+/g, "#") === y.replace(/\d+/g, "#");
  }
  // The address tells the episode only if its number matched the first name's.
  function urlEpisode(first, now) {
    const ep = epOf(first.title) || epOf(first.h1) || epOf(first.ogTitle) || first.activeEp;
    const a = where(first.url).match(/\d+/g) || [], b = where(now.url).match(/\d+/g) || [];
    if (!ep || a.length !== b.length) return null;
    const diff = a.map((n, i) => (n === b[i] ? -1 : i)).filter((i) => i >= 0);
    return diff.length === 1 && Number(a[diff[0]]) === ep && b[diff[0]].length <= 4 ? Number(b[diff[0]]) : null;
  }
  // the same name for another episode: "Show Episode 07" -> "Show Episode 08"
  function withEpisode(name, want) {
    if (!want) return name || "";
    if (epOf(name) === want) return name;
    if (epOf(name) === null) return (name ? name + " - " : "") + "Episode " + want;
    return name.replace(EP, (m, num) => {
      const head = m.slice(0, m.length - num.length).replace(/0+$/, "");
      return head + String(want).padStart(m.length - head.length, "0");
    });
  }

  // first: { url, title, ogTitle, h1, activeEp } as first seen; now: the same,
  // current, plus picked: the episode the user clicked or the page newly marked.
  function fresh(first, now) {
    const out = { title: now.title || "", ogTitle: now.ogTitle || "", h1: now.h1 || "" };
    if (!first) return out;
    const picked = now.picked || null;
    const switched = where(first.url) !== where(now.url) || !!picked || !!(now.activeEp && first.activeEp && now.activeEp !== first.activeEp);
    const moved = KEYS.filter((k) => movedOn(first[k], out[k]));
    if (!switched && !moved.length) return out;

    // Whatever changed since the first look is the current one.
    const changed = KEYS.filter((k) => out[k] && out[k] !== first[k]);
    if (changed.length) for (const k of KEYS) if (!changed.includes(k)) out[k] = "";
    // a name that moved to another episode by itself needs no guessing
    const said = moved.map((k) => epOf(out[k])).find((n) => n !== null);
    if (said !== undefined && (!picked || moved.some((k) => epOf(out[k]) === picked))) {
      for (const k of KEYS) if (out[k] && epOf(out[k]) !== null && epOf(out[k]) !== (picked || said)) out[k] = "";
      return out;
    }

    // The names may not have moved on at all: then trust the clicked or highlighted
    // episode, or the number in the address.
    const want = picked || (switched ? (now.activeEp !== first.activeEp && now.activeEp) || urlEpisode(first, now) || now.activeEp : null);
    if (!want) return out;
    const names = [out.title, out.h1, out.ogTitle].filter(Boolean);
    if (names.some((n) => epOf(n) === want)) {
      for (const k of KEYS) if (epOf(out[k]) !== want) out[k] = "";
      return out;
    }
    const all = names.concat(first.title, first.h1, first.ogTitle).filter(Boolean);
    const base = names.find((n) => epOf(n) !== null) || names[0] || all[0] || "";
    return { title: withEpisode(base, want), ogTitle: "", h1: "" };
  }

  const LIST = '[class*="episod" i], [id*="episod" i], [class*="ep-" i], [id*="ep-" i], [class*="eps" i], [id*="eps" i], [class*="playlist" i]';
  const PAGER = '[class*="paginat" i], [class*="pager" i], [class*="page-link" i], [class*="page-item" i]';
  const DATA = ["data-episode", "data-ep", "data-episode-number", "data-episode-num"];
  // the episode number an element of an episode list stands for
  function numberOf(el) {
    for (const k of DATA) {
      const v = el.getAttribute(k);
      if (/^\d{1,4}$/.test(v || "")) return Number(v) || null;
    }
    if (el.closest(PAGER)) return null;
    const text = (el.textContent || el.getAttribute("title") || "").trim().replace(/\s+/g, " ");
    if (text.length > 80 || /^\d+\s*[-–]\s*\d+$/.test(text)) return null; // "1-100" is a range tab
    const said = /^(?:episode|episod(?:ul|io)?|épisode|folge|cap[ií]tulo|ep\.?)\s*0*(\d{1,4})(?![\p{L}\d])/iu.exec(text);
    if (said) return Number(said[1]) || null;
    if (!el.closest(LIST)) return null;
    const own = el.getAttribute("data-number");
    if (/^\d{1,4}$/.test(own || "")) return Number(own) || null;
    const m = /^0*(\d{1,4})(?![\p{L}\d:])/u.exec(text);
    return m ? Number(m[1]) || null : null;
  }
  // The episode the page highlights, only inside something that looks like an episode list.
  function activeEpisode(doc) {
    const found = new Set();
    const marked = doc.querySelectorAll('[aria-current="true"], [aria-current="page"], [aria-selected="true"], [data-active="true"], [class~="on"], [class*="active" i], [class*="current" i], [class*="selected" i], [class*="playing" i]');
    for (const el of Array.from(marked).slice(0, 200)) {
      if (!DATA.some((k) => el.hasAttribute(k)) && !el.closest(LIST)) continue;
      const n = numberOf(el);
      if (n) found.add(n);
    }
    return found.size === 1 ? [...found][0] : null;
  }
  // what a click (or a choice in a list box) picked, if it was an episode
  function pickedEpisode(target) {
    let el = target && target.nodeType === 1 ? target : target && target.parentElement;
    if (el && el.tagName === "SELECT") {
      const o = el.options[el.selectedIndex];
      const list = /ep/i.test(el.id + " " + el.name + " " + el.className) || el.closest(LIST);
      const m = o && /^(?:\D{0,12}?)0*(\d{1,4})(?![\p{L}\d])/u.exec(o.textContent.trim());
      return o && (numberOf(o) || (list && m ? Number(m[1]) : null)) || null;
    }
    for (let i = 0; i < 4 && el; i++, el = el.parentElement) {
      if (el.matches('a, button, li, [role="button"], [role="option"], [role="tab"], [data-episode], [data-ep], [data-number]') && el.childElementCount <= 6) {
        const n = numberOf(el);
        if (n) return n;
      }
    }
    return null;
  }

  g.FATitle = { fresh, activeEpisode, pickedEpisode, withEpisode, epOf };
  if (typeof module !== "undefined" && module.exports) module.exports = g.FATitle;
})(typeof globalThis !== "undefined" ? globalThis : this);
