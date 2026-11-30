// FetchAll panel bridge: tells the page-side wrapper (drag bar) that the panel
// loaded, plus a short status line. Only progress text crosses to the page,
// and only to the origin that embeds us. Nothing is accepted back.
(function () {
  if (window.parent === window) return; // standalone tab
  let target = "*";
  try { if (location.ancestorOrigins && location.ancestorOrigins.length) target = location.ancestorOrigins[0]; } catch {}
  const post = (msg) => { try { parent.postMessage({ __fetchall: msg.type, ...msg }, target); } catch {} };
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
