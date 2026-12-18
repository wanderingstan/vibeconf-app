// speaker-embed.js: a voiceprint for a speech segment, on-device (#839 spike).
//
// Runs the same way as Whistle (on-device-model.js): pinned, SHA-256-checked
// files downloaded on first use, one worker thread, WASM. The difference is the
// runtime inside the worker. Whistle's engine (Cactus needle.wasm) only loads
// Needle and Whistle weights, and its embed call is for text, so the speaker
// model runs on ONNX Runtime's own WASM build instead. If Cactus ships speaker
// models for the needle engine, this file swaps its artifacts and worker body
// and nothing else changes.
//
// Model: NVIDIA NeMo TitaNet-small, exported to ONNX by the sherpa-onnx project
// (192-dim voiceprints). Chosen on the bench (docs/speaker-diarization-spike.md):
// as accurate as the larger models there, and the fastest. The model takes
// log-mel features, which fbank.js computes exactly as sherpa-onnx does (checked
// to a cosine similarity of 1.0000 against its native extractor).
//
// Download: ~15 MB runtime + ~40 MB model, once.
// Licences: onnxruntime-web is MIT (its npm package carries no LICENSE file, so
// none is pinned). TitaNet's licence must be confirmed before this ships.

const fs = require('node:fs');
const { WorkerEngine } = require('./on-device-model.js');

const ORT = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist'; // versioned npm files are immutable
const MODELS = 'https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/7829dca2f727a909e19d85983779c16db91a8f98';
const ARTIFACTS = [
  { name: 'ort.wasm.min.mjs', url: `${ORT}/ort.wasm.min.mjs`, sha256: 'c21d9c326d453a4a61398270c804d5979e118540597cb0c07f7b3d64e6098234' },
  { name: 'ort-wasm-simd-threaded.mjs', url: `${ORT}/ort-wasm-simd-threaded.mjs`, sha256: '30ed0b5cd1182ede931fea448afb567d4dc705ec957af09f108a2be5f770dac3' },
  { name: 'ort-wasm-simd-threaded.wasm', url: `${ORT}/ort-wasm-simd-threaded.wasm`, sha256: '4b884c203b0fa48d057be3332c65513ff85aa3c5bddd6946acc0fab7ecda001d' },
  { name: 'titanet-small.onnx', url: `${MODELS}/nemo_en_titanet_small.onnx`, sha256: 'ad4a1802485d8b34c722d2a9d04249662f2ece5d28a7a039063ca22f515a789e' },
];

// The feature settings stored in the model file's metadata (ONNX Runtime's
// WASM build doesn't expose metadata, so they are pinned with the model).
const MODEL_META = {
  framework: 'nemo', sample_rate: 16000, feat_dim: 80, window_size_ms: 25,
  window_stride_ms: 10, window_type: 'hann', feature_normalize_type: 'per_feature',
};

// The cosine threshold SpeakerTracker should use with this model (bench: 0.6).
const THRESHOLD = 0.6;

const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
(async () => {
  const { dir, fbankSource, meta } = workerData;
  const mod = { exports: {} };
  new Function('module', 'exports', fbankSource)(mod, mod.exports);
  const { fbank, featureConfig } = mod.exports;
  const cfg = featureConfig(meta);
  const ort = await import(pathToFileURL(path.join(dir, 'ort.wasm.min.mjs')).href);
  ort.env.wasm.numThreads = 1; // one thread, like Whistle: no worker pool of ORT's own
  ort.env.wasm.wasmPaths = pathToFileURL(dir + path.sep).href;
  const session = await ort.InferenceSession.create(new Uint8Array(readFileSync(path.join(dir, 'titanet-small.onnx'))));
  const output = session.outputNames.includes('embs') ? 'embs' : session.outputNames[session.outputNames.length - 1];
  parentPort.postMessage({ type: 'ready' });
  // Requests are handled one at a time, in order, like Whistle's.
  let chain = Promise.resolve();
  parentPort.on('message', ({ id, audio }) => {
    chain = chain.then(async () => {
      try {
        const t0 = Date.now();
        const { data, frames, dim } = fbank(audio, cfg);
        if (frames < 10) throw new Error('segment too short for a voiceprint');
        const t = new Float32Array(frames * dim); // the NeMo model takes [1, dim, frames]
        for (let f = 0; f < frames; f++) for (let d = 0; d < dim; d++) t[d * frames + f] = data[f * dim + d];
        const out = await session.run({
          [session.inputNames[0]]: new ort.Tensor('float32', t, [1, dim, frames]),
          [session.inputNames[1]]: new ort.Tensor('int64', BigInt64Array.from([BigInt(frames)]), [1]),
        });
        parentPort.postMessage({ type: 'result', id, embedding: Float32Array.from(out[output].data), ms: Date.now() - t0 });
      } catch (err) {
        parentPort.postMessage({ type: 'error', id, message: err && err.message || String(err) });
      }
    });
  });
})().catch((err) => parentPort.postMessage({ type: 'fatal', message: err && err.message || String(err) }));
`;

class SpeakerEmbedEngine extends WorkerEngine {
  /** @param {{ root: string, log?: Function, fetchImpl?: Function }} opts  root: where artifacts are cached */
  constructor({ root, log = () => {}, fetchImpl } = {}) {
    const fbankSource = fs.readFileSync(require.resolve('@vibeconferencing/calls/hearing/fbank.js'), 'utf8');
    super({
      root, artifacts: ARTIFACTS, workerSource: WORKER_SOURCE, label: 'speaker model', log, fetchImpl,
      workerData: (dir) => ({ dir, fbankSource, meta: MODEL_META }),
    });
  }

  static get id() { return 'titanet-small'; }

  /**
   * @param {Float32Array} audio  16 kHz mono speech segment (>= ~0.5 s)
   * @returns {Promise<{ embedding: Float32Array, ms: number }>}
   */
  async embed(audio) {
    const r = await this.request({ audio });
    return { embedding: r.embedding, ms: r.ms };
  }
}

module.exports = { SpeakerEmbedEngine, ARTIFACTS, MODEL_META, THRESHOLD };
