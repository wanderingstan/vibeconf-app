// on-device-model.js: the one way this app runs a model on the machine.
//
// Every on-device model (Whistle speech-to-text, the speaker-embedding model
// for telling voices apart) runs the same way:
//
//   1. Its files (engine + weights) are pinned to immutable URLs and SHA-256
//      checked, downloaded once on first use into userData, never bundled, so
//      the app download doesn't grow for people who never use the feature.
//   2. It runs in ONE worker thread, in WASM: no native addon to sign or
//      notarize, the same on Mac, Windows and Linux, and it never blocks the
//      main process. Requests queue in the worker.
//   3. The worker source is an eval'd string, so it loads the same way from an
//      asar. It talks a tiny protocol: it posts {type:'ready'} once loaded,
//      {type:'fatal', message} if loading fails, and answers each request
//      {id, ...} with {type:'result', id, ...} or {type:'error', id, message}.
//
// A model module supplies its artifact list and worker source and maps the
// results; this file does the downloading, verifying, worker lifecycle, request
// bookkeeping and failure handling for all of them.

const { Worker } = require('node:worker_threads');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** A stable id for a pinned artifact set: changes whenever any pin changes. */
function artifactSetId(artifacts) {
  return createHash('sha256').update(JSON.stringify(artifacts)).digest('hex').slice(0, 16);
}

/**
 * Download + verify `artifacts` into <root>/<artifactSetId>/. Resolves the directory.
 * @param {string} root
 * @param {{name: string, url: string, sha256: string}[]} artifacts
 */
async function prepareArtifacts(root, artifacts, { progress = () => {}, fetchImpl = fetch, label = 'model' } = {}) {
  const dir = path.join(root, artifactSetId(artifacts));
  fs.mkdirSync(dir, { recursive: true });
  for (const a of artifacts) {
    const dest = path.join(dir, a.name);
    try {
      if (sha256(fs.readFileSync(dest)) === a.sha256) continue;
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
    progress(`Downloading ${label}: ${a.name}`);
    const res = await fetchImpl(a.url);
    if (!res.ok) throw new Error(`${label} download failed (${res.status}): ${a.name}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (sha256(bytes) !== a.sha256) throw new Error(`${label} checksum mismatch: ${a.name}`);
    const tmp = `${dest}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, dest); // a partial download never becomes the artifact
    } finally { fs.rmSync(tmp, { force: true }); }
  }
  return dir;
}

class WorkerEngine {
  /**
   * @param {object} o
   * @param {string} o.root           where artifacts are cached
   * @param {object[]} o.artifacts    pinned files (see prepareArtifacts)
   * @param {string} o.workerSource   eval'd worker body (see the protocol above)
   * @param {string} o.label          for logs and errors, e.g. 'Whistle'
   * @param {(dir: string) => any} [o.workerData]  what the worker gets; default the artifact dir
   * @param {Function} [o.log]
   * @param {Function} [o.fetchImpl]  for tests
   */
  constructor({ root, artifacts, workerSource, label, workerData = (dir) => dir, log = () => {}, fetchImpl }) {
    this.root = root;
    this.artifacts = artifacts;
    this.workerSource = workerSource;
    this.label = label;
    this.workerData = workerData;
    this.log = log;
    this.fetchImpl = fetchImpl;
    this._worker = null;
    this._ready = null;
    this._pending = new Map();
    this._seq = 0;
  }

  /** Download (first time) and load. Idempotent; resolves when request() can run. */
  ready() {
    if (this._ready) return this._ready;
    this._ready = (async () => {
      const t0 = Date.now();
      const dir = await prepareArtifacts(this.root, this.artifacts, {
        progress: (m) => this.log(m), label: this.label, ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
      });
      await new Promise((resolve, reject) => {
        const w = new Worker(this.workerSource, { eval: true, workerData: this.workerData(dir) });
        this._worker = w;
        w.on('message', (msg) => {
          if (msg.type === 'ready') return resolve();
          if (msg.type === 'fatal') { w.terminate(); return reject(new Error(msg.message)); }
          const p = this._pending.get(msg.id);
          if (!p) return;
          this._pending.delete(msg.id);
          if (msg.type === 'result') p.resolve(msg);
          else p.reject(new Error(msg.message));
        });
        w.on('error', (err) => { reject(err); this._failAll(err); });
        w.on('exit', (code) => {
          // Only the current worker's exit resets the engine: a worker that
          // failed to load can exit after a retry has started its successor.
          if (this._worker !== w) return;
          if (code !== 0) this._failAll(new Error(`${this.label} worker exited (${code})`));
          this._worker = null;
          this._ready = null;
        });
      });
      this.log(`[model] ${this.label} ready in ${Date.now() - t0} ms`);
    })();
    this._ready.catch(() => { this._ready = null; });
    return this._ready;
  }

  /** Send one request; resolves the worker's {type:'result', ...} message. */
  async request(payload) {
    await this.ready();
    const id = ++this._seq;
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      this._worker.postMessage({ ...payload, id });
    });
  }

  _failAll(err) {
    for (const p of this._pending.values()) p.reject(err);
    this._pending.clear();
  }

  async close() {
    const w = this._worker;
    this._worker = null;
    this._ready = null;
    this._failAll(new Error(`${this.label} engine closed`));
    if (w) await w.terminate();
  }
}

module.exports = { WorkerEngine, prepareArtifacts, artifactSetId, sha256 };
