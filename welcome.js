// First-run page: a bundled test video to check that saving works.
document.getElementById("saveTest").onclick = async () => {
  const out = document.getElementById("result");
  out.textContent = "Saving…";
  try {
    await chrome.downloads.download({ url: chrome.runtime.getURL("welcome/test.mp4"), filename: "FetchAll/FetchAll test video.mp4", saveAs: false, conflictAction: "uniquify" });
    out.textContent = "Saved to Downloads/FetchAll. Saving works.";
  } catch (e) { out.textContent = "Could not save: " + String(e.message || e); }
};
