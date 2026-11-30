// A local list of what the extension's own pages asked the network for, so
// anyone can check it. Kept in memory of the browser session only; query
// strings are never written down. Loaded before the code that makes requests.
(function (root) {
  const FA = (root.FA = root.FA || {});
  const KEY = "fa_netlog", CAP = 300;
  let waiting = [], timer = null;
  const address = (u) => { try { const x = new URL(u, root.location && root.location.href); return /^https?:$/.test(x.protocol) ? x.host + x.pathname.replace(/[^/]{40,}/g, "…").slice(0, 120) : ""; } catch { return ""; } };
  async function flush() {
    timer = null;
    const add = waiting;
    waiting = [];
    try {
      const old = (await chrome.storage.session.get(KEY))[KEY] || [];
      await chrome.storage.session.set({ [KEY]: old.concat(add).slice(-CAP) });
    } catch {}
  }
  function note(how, url) {
    const a = address(url);
    if (!a) return;
    waiting.push({ t: Date.now(), how, a });
    if (waiting.length > CAP) waiting.shift();
    if (!timer) timer = setTimeout(flush, 1000);
  }
  const real = root.fetch && root.fetch.bind(root);
  if (real) root.fetch = (input, opts) => { note((opts && opts.method) || "GET", typeof input === "string" ? input : (input && (input.url || input.href)) || ""); return real(input, opts); };
  try {
    const download = chrome.downloads.download.bind(chrome.downloads);
    chrome.downloads.download = (o, ...rest) => { note("download", o && o.url); return download(o, ...rest); };
  } catch {}
  FA.netlog = { async read() { return (await chrome.storage.session.get(KEY))[KEY] || []; } };
})(globalThis);
