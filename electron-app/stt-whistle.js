// stt-whistle.js — Whistle (Cactus Compute), on-device speech-to-text in WASM
// (#845). The engine AudioTranscription uses to hear calls without captions.
//
// Why this engine: cross-platform (Mac, Windows, Linux), no native helper, no
// API key, audio stays on the machine. Benchmarked in #845 against Apple's
// on-device engine and the platforms' own captions: 6.1% WER vs Meet captions
// with speech gating + a pinned language + names as keywords, and 96% exact on
// the 396-name lane with the name as a keyword (0 false insertions). ~10-50x
// faster than realtime on Apple silicon, single thread.
//
// Artifacts are pinned to immutable Hugging Face revisions and SHA-256 checked
// (same pins as the prior art, panticonic/vibestudio-base extensions/speech).
// Downloaded once on first use (~18 MB) into userData; never bundled, so the
// app download doesn't grow for people who never use it.
//
// The engine is synchronous and not thread-safe, so it lives in ONE worker
// thread: transcriptions queue there and never block the main process. The
// download, verification and worker plumbing are shared with every other
// on-device model (on-device-model.js); this file is only what is Whistle's.

const { WorkerEngine, prepareArtifacts: prepare } = require('./on-device-model.js');

const ENGINE = 'https://huggingface.co/Cactus-Compute/needle3/resolve/2ae11323dc000f5e70c49f7403efa6af12ba9e67';
const MODEL = 'https://huggingface.co/Cactus-Compute/whistle/resolve/b358ddadd89b7a713b5aa131f23032d3cca1b251';
const ARTIFACTS = [
  { name: 'needle.cjs', url: `${ENGINE}/wasm/needle.js`, sha256: '964681b2a5ec3c4db2f06e45a5b60c8981a7d4ab4cac16ef6bf5b1988657a5f1' },
  { name: 'needle.wasm', url: `${ENGINE}/wasm/needle.wasm`, sha256: 'c43f48e11f302087250d1e406024956781cd2f02595a5e343b3d7ddd5ef707fa' },
  { name: 'whistle.cact', url: `${MODEL}/whistle.cact`, sha256: 'b6e02f048568ac5d01a2042556c658061e699acbc0aa2a1439f52f3d461dffeb' },
  { name: 'LICENSE', url: `${MODEL}/LICENSE`, sha256: 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30' },
];

// Whistle's languages. Anything else transcribes with auto-detect, which #845
// found drifts (German phrases on an English call), so callers should know.
const LANGUAGES = ['en', 'de', 'fr', 'es', 'it', 'nl', 'pl'];

/** BCP-47 ('de-DE', 'en') → a Whistle language code, or null (auto-detect). */
function whistleLanguage(tag) {
  const base = String(tag || '').toLowerCase().split(/[-_]/)[0];
  return LANGUAGES.includes(base) ? base : null;
}

/** Download + verify into <root>/<artifactId>/. Resolves the directory. */
function prepareArtifacts(root, { progress = () => {}, fetchImpl = fetch } = {}) {
  return prepare(root, ARTIFACTS, { progress, fetchImpl, label: 'speech model' });
}

const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const { readFileSync } = require('node:fs');
const path = require('node:path');
(async () => {
  const engine = await require(path.join(workerData, 'needle.cjs'))({
    wasmBinary: readFileSync(path.join(workerData, 'needle.wasm')),
  });
  const alloc = (n) => { const p = engine._malloc(n); if (!p) throw new Error('Whistle allocation failed'); return p; };
  const check = (s) => { if (s < 0) throw new Error(engine.UTF8ToString(engine._needle_last_error()) || 'Whistle inference failed'); };
  const cstr = (s) => { const b = Buffer.from(s + '\0', 'utf8'); const p = alloc(b.length); engine.HEAPU8.set(b, p); return p; };
  const weights = readFileSync(path.join(workerData, 'whistle.cact'));
  const m = alloc(weights.length);
  try { engine.HEAPU8.set(weights, m); check(engine._needle_load(m, BigInt(weights.length))); } finally { engine._free(m); }
  parentPort.postMessage({ type: 'ready' });
  parentPort.on('message', ({ id, audio, language, keywords }) => {
    const out = alloc(65536), inp = alloc(Math.max(4, audio.length * 4));
    const lang = language ? cstr(language) : 0;
    const kws = keywords && keywords.length ? cstr(keywords.join('\n')) : 0;
    try {
      new Float32Array(engine.HEAPU8.buffer, inp, audio.length).set(audio);
      const t0 = Date.now();
      check(engine._needle_transcribe(inp, audio.length, lang, kws, 0, out, 65536));
      const r = JSON.parse(engine.UTF8ToString(out));
      parentPort.postMessage({ type: 'result', id, text: String(r.text || ''), language: String(r.language || ''), ms: Date.now() - t0 });
    } catch (err) {
      parentPort.postMessage({ type: 'error', id, message: err && err.message || String(err) });
    } finally {
      engine._free(out); engine._free(inp); if (lang) engine._free(lang); if (kws) engine._free(kws);
    }
  });
})().catch((err) => parentPort.postMessage({ type: 'fatal', message: err && err.message || String(err) }));
`;

class WhistleEngine extends WorkerEngine {
  /** @param {{ root: string, log?: Function }} opts  root: where artifacts are cached */
  constructor({ root, log = () => {} }) {
    super({ root, artifacts: ARTIFACTS, workerSource: WORKER_SOURCE, label: 'Whistle', log });
  }

  static get id() { return 'whistle'; }

  /**
   * @param {Float32Array} audio 16 kHz mono, <= 30 s
   * @param {{ language?: string|null, keywords?: string[] }} [opts]
   * @returns {Promise<{ text: string, language: string, ms: number }>}
   */
  async transcribe(audio, { language = null, keywords = [] } = {}) {
    const r = await this.request({ audio, language, keywords });
    return { text: r.text.trim(), language: r.language, ms: r.ms };
  }
}

module.exports = { WhistleEngine, prepareArtifacts, whistleLanguage, ARTIFACTS, LANGUAGES };
