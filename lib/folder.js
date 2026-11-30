// A folder the user picked once. Files written here never open the browser's
// "Save as" window, whatever the browser's download settings say.
(function (g) {
  const FA = (g.FA = g.FA || {});
  const KEY = "fetchall_folder"; // storage.local {name, at}: tells every page the choice changed
  const DB = "fetchall-folder";

  function db() {
    return new Promise((resolve, reject) => {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => r.result.createObjectStore("h");
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  async function tx(mode, run) {
    const d = await db();
    try {
      return await new Promise((resolve, reject) => {
        const t = d.transaction("h", mode);
        const req = run(t.objectStore("h"));
        t.oncomplete = () => resolve(req.result);
        t.onerror = t.onabort = () => reject(t.error);
      });
    } finally { d.close(); }
  }

  const get = () => tx("readonly", (s) => s.get("dir")).catch(() => null);
  async function set(handle) {
    await tx("readwrite", (s) => s.put(handle, "dir"));
    await touch(handle.name);
  }
  async function clear() {
    await tx("readwrite", (s) => s.delete("dir")).catch(() => {});
    await chrome.storage.local.remove(KEY);
  }
  const touch = (name) => chrome.storage.local.set({ [KEY]: { name, at: Date.now() } });
  // only pages can open the picker; the background can still write
  const canPick = () => typeof g.showDirectoryPicker === "function";

  // access: "none" (no folder chosen) | "granted" | "prompt" | "denied"
  async function state() {
    const handle = await get();
    if (!handle) return { handle: null, name: "", access: "none" };
    let access = "prompt";
    try { access = await handle.queryPermission({ mode: "readwrite" }); } catch {}
    return { handle, name: handle.name, access };
  }

  // The folder to write into now. After a browser restart it can need one click
  // again: `open` shows that page and we wait. An unanswered question is not
  // asked again for a while, so a long queue does not wait at every file.
  let askedAt = 0;
  async function ready({ open, signal } = {}) {
    let s = await state();
    if (s.access === "granted") { askedAt = 0; return s; }
    if (!s.handle || !open || (askedAt && Date.now() - askedAt > 90_000 && Date.now() - askedAt < 600_000)) return null;
    if (!askedAt || Date.now() - askedAt >= 600_000) askedAt = Date.now();
    try { await open(); } catch { return null; }
    while (Date.now() - askedAt < 90_000 && !(signal && signal.cancelled)) {
      await new Promise((r) => setTimeout(r, 800));
      s = await state();
      if (s.access === "granted") { askedAt = 0; return s; }
      if (!s.handle) return null;
    }
    return null;
  }

  // "FetchAll/Shows/a.mp4" is relative to Downloads; the chosen folder takes the
  // place of Downloads/FetchAll.
  function relative(filename, saveFolder) {
    const base = String(saveFolder || "").replace(/^\/+|\/+$/g, "");
    const path = String(filename || "").replace(/\\/g, "/");
    return base && path.toLowerCase().startsWith(base.toLowerCase() + "/") ? path.slice(base.length + 1) : path;
  }
  const split = (rel) => {
    const parts = rel.split("/").filter((p) => p && p !== "." && p !== "..");
    return { leaf: parts.pop() || "download", dirs: parts };
  };
  async function dirFor(root, dirs, create) {
    let d = root;
    for (const p of dirs) d = await d.getDirectoryHandle(p, { create });
    return d;
  }
  async function exists(dir, name) {
    try { await dir.getFileHandle(name); return true; } catch (e) { return e.name === "TypeMismatchError"; }
  }

  const taken = new Set(); // names being written right now
  // source: a Blob, or anything with getReader(). Returns {name, path, size}.
  async function write(root, rel, source, { overwrite, signal, onBytes } = {}) {
    const { leaf, dirs } = split(rel);
    const dir = await dirFor(root, dirs, true);
    const dot = leaf.lastIndexOf(".");
    const stem = dot > 0 ? leaf.slice(0, dot) : leaf, ext = dot > 0 ? leaf.slice(dot) : "";
    const key = (n) => (dirs.join("/") + "/" + n).toLowerCase();
    let name = leaf, existed = false;
    for (let k = 1; ; k++) {
      name = k === 1 ? leaf : `${stem} (${k - 1})${ext}`;
      if (taken.has(key(name))) continue;
      existed = await exists(dir, name);
      if ((overwrite || !existed) && !taken.has(key(name))) break; // checked again: another save may have taken it meanwhile
    }
    taken.add(key(name));
    let out, size = 0, made = false;
    try {
      const file = await dir.getFileHandle(name, { create: true });
      made = !existed;
      out = await file.createWritable(); // written aside, appears when closed
      const reader = (typeof source.getReader === "function" ? source : source.stream()).getReader();
      for (;;) {
        if (signal && signal.cancelled) { reader.cancel && reader.cancel(); throw new DOMException("cancelled", "AbortError"); }
        const { done, value } = await reader.read();
        if (done) break;
        await out.write(value);
        size += value.byteLength;
        if (onBytes) onBytes(size);
      }
      await out.close();
      return { name, path: [root.name, ...dirs, name].filter(Boolean).join("/"), size };
    } catch (e) {
      try { await out.abort(); } catch {}
      if (made) try { await dir.removeEntry(name); } catch {}
      throw e;
    } finally { taken.delete(key(name)); }
  }

  // a file of this name (matching `endings`) already in the folder
  async function find(root, rel, stem, endings) {
    const { dirs } = split(rel);
    try {
      const dir = await dirFor(root, dirs, false);
      const want = stem.toLowerCase() + ".";
      for await (const [name, h] of dir.entries()) {
        const low = name.toLowerCase();
        if (h.kind === "file" && low.startsWith(want) && endings.test(low.slice(want.length))) {
          return { name, path: [root.name, ...dirs, name].join("/"), size: (await h.getFile()).size };
        }
      }
    } catch {}
    return null;
  }

  // For things already in hand: writes into the folder when that is possible now,
  // else returns null and the caller uses the browser's downloads.
  async function save(filename, source) {
    const ext = (/\.([a-z0-9]+)$/i.exec(filename) || [])[1] || "";
    if (FA.words && FA.words.PROGRAM_EXT.test(ext)) return null; // keep the browser's safety checks
    try {
      const s = await state();
      if (s.access !== "granted") return null;
      const set = FA.util.sanitizeSettings((await chrome.storage.local.get("settings")).settings);
      return await write(s.handle, relative(filename, set.saveFolder), source, { overwrite: set.conflict === "overwrite" });
    } catch { return null; }
  }

  FA.folder = { save, KEY, get, set, clear, touch, canPick, state, ready, relative, write, find };
  if (typeof module !== "undefined" && module.exports) module.exports = FA.folder;
})(typeof globalThis !== "undefined" ? globalThis : this);
