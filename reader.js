// A clean copy of an article for reading and printing. The text comes from a web
// page: it is written by lib/formats.js, which escapes everything and keeps only
// a short list of tags, and the extension's content policy blocks inline script.
(async function () {
  const F = self.FA.formats;
  document.getElementById("printBtn").onclick = () => window.print();
  const got = (await chrome.storage.session.get("fa_reader")).fa_reader;
  const doc = document.getElementById("docEl");
  if (!got) { doc.textContent = "Nothing to show. Open this from FetchAll: More, Save this page."; return; }
  const parsed = new DOMParser().parseFromString(F.readerHtml(got.meta, got.tree, { notes: got.notes, remoteImages: true }), "text/html");
  doc.replaceChildren(...[...parsed.body.childNodes].map((n) => document.importNode(n, true)));
  for (const img of doc.querySelectorAll("img")) img.referrerPolicy = "no-referrer";
  for (const a of doc.querySelectorAll("a")) a.rel = "noreferrer noopener";
  document.title = got.meta.title || "Reading copy";
})();
