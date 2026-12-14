// Where received files are assembled.
//
// DiskSink writes every decrypted piece straight to the browser's private
// storage through a worker, so a 2 GB video needs only a few megabytes of
// memory. Essential on iPhones, where Safari can run out of memory. BlobSink
// keeps pieces in memory and is used for small transfers or when private
// storage isn't available.

const BLOB_FLUSH_BYTES = 32 * 1024 * 1024;
const DISK_THRESHOLD = 64 * 1024 * 1024;
const QUOTA_MARGIN = 64 * 1024 * 1024;
const MAX_IN_FLIGHT = 32 * 1024 * 1024;
const DIR_PREFIX = 'qd-';
const STALE_MS = 2 * 3600_000;

export class BlobSink {
  constructor(files) {
    this.kind = 'memory';
    this.files = files.map((meta) => ({ meta, blobs: [], parts: [], pending: 0 }));
  }

  write(fileIndex, bytes) {
    const f = this.files[fileIndex];
    f.parts.push(bytes);
    f.pending += bytes.length;
    if (f.pending >= BLOB_FLUSH_BYTES) {
      f.blobs.push(new Blob(f.parts));
      f.parts = [];
      f.pending = 0;
    }
  }

  async finish() {
    return this.files.map(({ meta, blobs, parts }) => ({
      ...meta,
      blob: new Blob([...blobs, ...parts], { type: meta.type || 'application/octet-stream' }),
    }));
  }

  dispose() {}
}

class WorkerClient {
  constructor() {
    this.worker = new Worker('/js/disk-worker.js');
    this.nextId = 1;
    this.pending = new Map();
    this.failure = null;
    this.worker.onmessage = ({ data }) => {
      const entry = this.pending.get(data.id);
      if (!entry) return;
      this.pending.delete(data.id);
      if (data.ok) entry.resolve(data);
      else entry.reject(new Error(data.error));
    };
    this.worker.onerror = (event) => {
      this.failure = new Error(event.message || 'Storage worker failed');
      for (const entry of this.pending.values()) entry.reject(this.failure);
      this.pending.clear();
    };
  }

  call(message, transfer = []) {
    if (this.failure) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...message, id }, transfer);
    });
  }

  terminate() {
    this.worker.terminate();
  }
}

async function rootDir() {
  return navigator.storage.getDirectory();
}

async function removeDir(name) {
  try {
    await (await rootDir()).removeEntry(name, { recursive: true });
  } catch {
    // already gone
  }
}

// Removes leftovers from earlier visits (files are kept only while the page
// showing them is open).
export async function cleanupOldDiskFiles(now = Date.now()) {
  if (!navigator.storage?.getDirectory) return;
  try {
    const root = await rootDir();
    for await (const [name] of root.entries()) {
      const created = Number(name.slice(DIR_PREFIX.length).split('-')[0]);
      if (name.startsWith(DIR_PREFIX) && (!Number.isFinite(created) || now - created > STALE_MS)) {
        await removeDir(name);
      }
    }
  } catch {
    // best effort
  }
}

export class DiskSink {
  constructor(files, worker, dir) {
    this.kind = 'disk';
    this.files = files;
    this.worker = worker;
    this.dir = dir;
    this.names = files.map((_, i) => `${i}.bin`);
    this.inFlight = 0;
    this.writes = Promise.resolve();
    this.error = null;
  }

  static async create(files) {
    const dir = `${DIR_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const worker = new WorkerClient();
    const sink = new DiskSink(files, worker, dir);
    try {
      await worker.call({ type: 'open', dir, names: sink.names });
      return sink;
    } catch (err) {
      worker.terminate();
      await removeDir(dir);
      throw err;
    }
  }

  // Waits only when the worker falls far behind, so memory stays bounded.
  async write(fileIndex, bytes) {
    if (this.error) throw this.error;
    const copy = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
    const size = copy.byteLength;
    this.inFlight += size;
    const done = this.worker.call({ type: 'write', index: fileIndex, buffer: copy.buffer }, [copy.buffer]).then(
      () => {
        this.inFlight -= size;
      },
      (err) => {
        this.error = err;
      },
    );
    this.writes = this.writes.then(() => done);
    while (this.inFlight > MAX_IN_FLIGHT && !this.error) await Promise.race([done, new Promise((r) => setTimeout(r, 50))]);
    if (this.error) throw this.error;
  }

  async finish() {
    await this.writes;
    if (this.error) throw this.error;
    await this.worker.call({ type: 'close' });
    this.worker.terminate();
    const dir = await (await rootDir()).getDirectoryHandle(this.dir);
    const out = [];
    for (const [i, meta] of this.files.entries()) {
      const stored = await (await dir.getFileHandle(this.names[i])).getFile();
      if (stored.size !== meta.size) throw new Error('Saving to this device’s storage failed. Try again.');
      // Re-wrap with the real name and type; the data stays on disk.
      out.push({ ...meta, blob: new File([stored], meta.name, { type: meta.type || 'application/octet-stream', lastModified: meta.lastModified }) });
    }
    return out;
  }

  dispose(delayMs = 120_000) {
    this.worker.terminate();
    setTimeout(() => removeDir(this.dir), delayMs);
  }
}

// Confirms this browser really writes to and reads back from private storage
// (some older Safari builds read back zero bytes) before trusting it with a file.
async function diskWorks() {
  let sink;
  try {
    const probe = new Uint8Array(4096).map((_, i) => i % 251);
    sink = await DiskSink.create([{ name: 'probe', size: probe.length, type: '' }]);
    await sink.write(0, probe.slice());
    const [file] = await sink.finish();
    const back = new Uint8Array(await file.blob.arrayBuffer());
    return back.length === probe.length && back.every((b, i) => b === probe[i]);
  } catch {
    return false;
  } finally {
    sink?.dispose(0);
  }
}

export async function chooseSink(manifest, { forceDisk = false } = {}) {
  const large = manifest.totalSize >= DISK_THRESHOLD;
  if ((large || forceDisk) && navigator.storage?.getDirectory && typeof Worker !== 'undefined') {
    try {
      const { quota = 0, usage = 0 } = (await navigator.storage.estimate?.()) || {};
      if (quota - usage >= manifest.totalSize + QUOTA_MARGIN) {
        await cleanupOldDiskFiles();
        if (await diskWorks()) return await DiskSink.create(manifest.files);
      }
    } catch {
      // fall back to memory
    }
  }
  return new BlobSink(manifest.files);
}
