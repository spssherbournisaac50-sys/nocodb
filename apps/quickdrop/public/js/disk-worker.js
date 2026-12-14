// Runs in a Web Worker: writes received (already decrypted) file pieces straight
// into the browser's private storage (the Origin Private File System), so even
// multi-gigabyte files never have to fit in memory. Sync access handles are
// only available inside workers, which is why this lives here.
//
// Older Safari versions returned promises from the sync-handle methods, so
// every call is awaited (awaiting a plain value is harmless).

let files = [];

async function open(dirName, names) {
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(dirName, { create: true });
  files = [];
  for (const name of names) {
    const handle = await dir.getFileHandle(name, { create: true });
    const access = await handle.createSyncAccessHandle();
    await access.truncate(0);
    files.push({ access, offset: 0 });
  }
}

async function write(index, buffer) {
  const file = files[index];
  const bytes = new Uint8Array(buffer);
  let done = 0;
  while (done < bytes.length) {
    const n = await file.access.write(bytes.subarray(done), { at: file.offset + done });
    if (!n) throw new Error('Storage write failed');
    done += n;
  }
  file.offset += bytes.length;
}

async function close() {
  for (const file of files) {
    await file.access.flush();
    await file.access.close();
  }
  files = [];
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'open') await open(data.dir, data.names);
    else if (data.type === 'write') await write(data.index, data.buffer);
    else if (data.type === 'close') await close();
    self.postMessage({ id: data.id, ok: true, bytes: data.buffer?.byteLength || 0 });
  } catch (err) {
    self.postMessage({ id: data.id, ok: false, error: String(err?.message || err) });
  }
};
