// The one place the folder picker can open: a page of our own, not the framed panel.
(async function () {
  const F = FA.folder;
  const $ = (id) => document.getElementById(id);
  const say = (text) => { $("now").textContent = text; };

  async function paint(done) {
    const s = await F.state();
    $("allow").hidden = !(s.handle && s.access !== "granted");
    $("allow").textContent = `Allow saving into "${s.name}"`;
    $("stop").hidden = !s.handle;
    $("pick").textContent = s.handle ? "Choose another folder…" : "Choose folder…";
    if (!F.canPick()) {
      $("can").hidden = true;
      $("cannot").hidden = false;
      $("braveWay").hidden = !navigator.brave;
      // Firefox does not let an extension open its settings
      $("openSetting").hidden = /Firefox\//.test(navigator.userAgent);
      return;
    }
    if (!s.handle) say("No folder chosen yet.");
    else if (s.access === "granted") say(`${done ? "Done. " : ""}Files are saved into the folder "${s.name}". You can close this window.`);
    else say(`The folder "${s.name}" needs your permission again.`);
  }

  $("pick").onclick = async () => {
    try {
      const handle = await showDirectoryPicker({ mode: "readwrite", id: "fetchall" });
      if ((await handle.queryPermission({ mode: "readwrite" })) !== "granted") await handle.requestPermission({ mode: "readwrite" });
      await F.set(handle);
      await paint(true);
    } catch (e) {
      if (e.name !== "AbortError") say("That folder cannot be used: " + e.message);
    }
  };
  $("allow").onclick = async () => {
    const s = await F.state();
    if (s.handle && (await s.handle.requestPermission({ mode: "readwrite" })) === "granted") await F.touch(s.name);
    await paint(true);
  };
  $("stop").onclick = async () => { await F.clear(); await paint(); };
  $("openSetting").onclick = () => chrome.tabs.create({ url: "chrome://settings/downloads" });
  $("openFlag").onclick = () => chrome.tabs.create({ url: "chrome://flags/#file-system-access-api" });
  await paint();
})();
