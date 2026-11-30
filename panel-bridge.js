// FetchAll panel bridge: tells the page-side wrapper (drag bar) that the panel
// loaded, plus a short status line. Only progress text crosses to the page,
// and only to the origin that embeds us. Nothing is accepted back.
(function () {
  if (window.parent === window) return; // standalone tab
  // The embedding page's origin: from the browser, else what our own content script
  // put in the address. Without it only "ready" (which says nothing) is sent.
  let target = "";
  try { if (location.ancestorOrigins && location.ancestorOrigins.length) target = location.ancestorOrigins[0]; } catch {}
  if (!target) target = new URLSearchParams(location.hash.slice(1)).get("o") || "";
  if (!/^https?:\/\//.test(target)) target = "";
  const post = (msg) => { if (!target && msg.type !== "ready") return; try { parent.postMessage({ __fetchall: msg.type, ...msg }, target || "*"); } catch {} };
  post({ type: "ready" });
  let last = "";
  setInterval(() => {
    const on = document.querySelectorAll(".prog.on").length;
    let text = "";
    if (on) {
      const p = document.querySelector(".prog.on ~ .pct, .prog.on + .pct");
      text = (p && p.textContent.trim().slice(0, 120)) || on + " downloading";
    }
    if (text !== last) { last = text; post({ type: "status", text }); }
  }, 1000);
})();
