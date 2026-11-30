// Pieces of a stream being downloaded. They go to the extension's private file
// area on disk (so a long video does not have to fit in memory, and an
// unfinished download can continue after the panel or browser restarts). Where
// that area is missing or full they stay in memory, as before.
(function (root) {
  "use strict";
  const FA = (root.FA = root.FA || {});
  const TOP = "fa-parts";
  const KEEP_MS = 3 * 24 * 3600 * 1000;

  const hash = (text) => {
    let a = 2166136261, b = 5381;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      a = Math.imul(a ^ c, 16777619);
      b = (Math.imul(b, 33) + c) | 0;
    }
    return (a >>> 0).toString(36) + "-" + (b >>> 0).toString(36) + "-" + text.length.toString(36);
  };

  async function top() {
    const dir = await root.navigator.storage.getDirectory();
    return dir.getDirectoryHandle(TOP, { create: true });
  }

  // One panel at a time may use a download's folder. -> release() or null if taken.
  function lock(name) {
    const locks = root.navigator && root.navigator.locks;
    if (!locks) return Promise.resolve(() => {});
    return new Promise((resolve) => {
      locks.request("fa-parts:" + name, { ifAvailable: true }, (held) => {
        if (!held) return resolve(null);
        return new Promise((release) => resolve(release));
      }).catch(() => resolve(null));
    });
  }

  // key identifies one download: same pieces, same quality -> same folder.
  async function open(key) {
    const name = hash(key);
    let dir = null, release = null;
    try {
      release = await lock(name);
      if (release) dir = await (await top()).getDirectoryHandle(name, { create: true });
    } catch { dir = null; }
    const memory = (bytes) => new Blob([bytes]);
    return {
      get onDisk() { return !!dir; },
      // pieces left by an earlier attempt: array of Blob or undefined
      // (put takes the bytes over: their memory is freed at once, not at the next collection)
      async load(prefix, count) {
        const out = new Array(count);
        if (!dir) return out;
        try {
          for (let i = 0; i < count; i++) {
            let h = null;
            try { h = await dir.getFileHandle(prefix + i); } catch { continue; }
            const f = await h.getFile();
            if (f.size) out[i] = f; // a write that never finished leaves an empty file
          }
        } catch {}
        return out;
      },
      async one(file) { return (await this.load(file, 1))[0]; },
      async put(file, bytes) {
        let kept = null;
        if (dir) {
          try {
            const h = await dir.getFileHandle(file, { create: true });
            const w = await h.createWritable();
            await w.write(bytes);
            await w.close();
            kept = await h.getFile();
          } catch { kept = null; }
        }
        if (!kept) kept = memory(bytes);
        try { bytes.buffer.transfer(0); } catch {} // an older browser frees it later
        return kept;
      },
      // single pieces are stored as "<name>0"
      close() { if (release) { release(); release = null; } },
      async remove() {
        try { if (dir) await (await top()).removeEntry(name, { recursive: true }); } catch {}
        dir = null;
        this.close();
      }
    };
  }

  async function drop(key) {
    try { await (await top()).removeEntry(hash(key), { recursive: true }); } catch {}
  }

  // Forget unfinished downloads nobody has touched for a few days.
  async function sweep(maxAge) {
    try {
      const parts = await top();
      const old = [];
      for await (const [name, handle] of parts.entries()) {
        if (handle.kind !== "directory") continue;
        let newest = 0;
        for await (const h of handle.values()) {
          if (h.kind !== "file") continue;
          newest = Math.max(newest, (await h.getFile()).lastModified);
          if (newest > Date.now() - (maxAge === undefined ? KEEP_MS : maxAge)) break;
        }
        if (newest <= Date.now() - (maxAge === undefined ? KEEP_MS : maxAge)) old.push(name);
      }
      for (const name of old) {
        const release = await lock(name);
        if (!release) continue;
        try { await parts.removeEntry(name, { recursive: true }); } catch {}
        release();
      }
      return old.length;
    } catch { return 0; }
  }

  // Removes every unfinished download except one another panel is writing right now.
  // -> how many were left for that reason
  async function wipe() {
    try {
      const parts = await top();
      const names = [];
      for await (const [name] of parts.entries()) names.push(name);
      let busy = 0;
      for (const name of names) {
        const release = await lock(name);
        if (!release) { busy++; continue; }
        try { await parts.removeEntry(name, { recursive: true }); } catch {}
        release();
      }
      return busy;
    } catch { return 0; }
  }

  // what unfinished downloads hold on disk right now
  async function used() {
    try {
      let bytes = 0;
      for await (const handle of (await top()).values()) {
        if (handle.kind !== "directory") continue;
        for await (const h of handle.values()) if (h.kind === "file") bytes += (await h.getFile()).size;
      }
      return bytes;
    } catch { return 0; }
  }

  // bytes the browser says are still free for us, or 0 when it will not say
  async function free() {
    try {
      const e = await root.navigator.storage.estimate();
      return Math.max(0, (e.quota || 0) - (e.usage || 0));
    } catch { return 0; }
  }

  FA.store = { open, drop, sweep, wipe, free, used };
})(globalThis);
