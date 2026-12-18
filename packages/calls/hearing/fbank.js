// fbank.js: log-mel filterbank features for speaker-embedding models (#839 spike).
//
// The speaker models are ONNX graphs that take features, not audio, so whatever
// runs them has to compute the features exactly as the model was exported to
// expect. This reproduces kaldi-native-fbank as sherpa-onnx configures it for
// speaker embeddings (sherpa-onnx/csrc/speaker-embedding-extractor-*-impl.h),
// driven by the metadata each model file carries:
//
//   NeMo (TitaNet)  hann window, librosa/slaney mel 0-7600 Hz, no DC removal,
//                   snip edges, then per-feature mean/std normalisation, and
//                   the model takes [1, 80, T] plus a length.
//   general (WeSpeaker, 3D-Speaker)  povey window, kaldi mel 20-7600 Hz, DC
//                   removal, reflected edges, then the time mean subtracted,
//                   and the model takes [1, T, 80].
//
// Checked against sherpa-onnx's native extractor: the embeddings agree to a
// cosine similarity of ~0.999 (scripts/diarize-bench.mjs --check).
//
// Pure, synchronous, no dependencies, so it can run inside the engine's
// worker thread (it is inlined into the worker source, like the rest of it).

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}

const kaldiMel = (f) => 1127 * Math.log(1 + f / 700);
const kaldiMelInv = (m) => 700 * (Math.exp(m / 1127) - 1);
const LOGSTEP = Math.log(6.4) / 27;
const slaneyMel = (f) => (f < 1000 ? (3 * f) / 200 : 15 + Math.log(f / 1000) / LOGSTEP);
const slaneyMelInv = (m) => (m < 15 ? (200 * m) / 3 : 1000 * Math.exp(LOGSTEP * (m - 15)));

function melBanks({ numBins, rate, nfft, lowFreq, highFreq, librosa }) {
  const width = rate / nfft;
  const nBins = librosa ? nfft / 2 + 1 : nfft / 2;
  const toMel = librosa ? slaneyMel : kaldiMel;
  const lo = toMel(lowFreq), hi = toMel(highFreq);
  const delta = (hi - lo) / (numBins + 1);
  const banks = [];
  for (let b = 0; b < numBins; b++) {
    const l = lo + b * delta, c = lo + (b + 1) * delta, r = lo + (b + 2) * delta;
    const w = new Float32Array(nBins);
    if (librosa) {
      const lh = slaneyMelInv(l), ch = slaneyMelInv(c), rh = slaneyMelInv(r);
      for (let i = 0; i < nBins; i++) {
        const hz = width * i;
        if (hz > lh && hz < rh) w[i] = (hz <= ch ? (hz - lh) / (ch - lh) : (rh - hz) / (rh - ch)) * (2 / (rh - lh));
      }
    } else {
      for (let i = 0; i < nBins; i++) {
        const m = kaldiMel(width * i);
        if (m > l && m < r) w[i] = m <= c ? (m - l) / (c - l) : (r - m) / (r - c);
      }
    }
    banks.push(w);
  }
  return banks;
}

function windowFn(type, n) {
  const a = (2 * Math.PI) / (type === 'hann' ? n : n - 1);
  return Float32Array.from({ length: n }, (_, i) => {
    const h = 0.5 - 0.5 * Math.cos(a * i);
    return type === 'povey' ? Math.pow(h, 0.85) : h;
  });
}

/** Feature settings for a model, from the metadata in its ONNX file. */
function featureConfig(meta = {}) {
  const nemo = meta.framework === 'nemo';
  return {
    nemo,
    rate: Number(meta.sample_rate) || 16000,
    numBins: Number(meta.feat_dim) || 80,
    frameMs: nemo ? Number(meta.window_size_ms) || 25 : 25,
    shiftMs: nemo ? Number(meta.window_stride_ms) || 10 : 10,
    window: nemo ? meta.window_type || 'hann' : 'povey',
    librosa: nemo,
    lowFreq: nemo ? 0 : 20,
    highFreq: -400,
    removeDc: !nemo,
    snipEdges: nemo,
    preemph: 0.97,
    scale: nemo || String(meta.normalize_samples) !== '0' ? 1 : 32768,
    normalize: meta.feature_normalize_type || '',
  };
}

const _banks = new Map();

/**
 * @param {Float32Array} audio  mono, at cfg.rate, in [-1, 1]
 * @param {ReturnType<typeof featureConfig>} cfg
 * @returns {{ data: Float32Array, frames: number, dim: number }}  row-major [frames][dim]
 */
function fbank(audio, cfg) {
  const len = Math.round((cfg.rate * cfg.frameMs) / 1000);
  const shift = Math.round((cfg.rate * cfg.shiftMs) / 1000);
  let nfft = 1; while (nfft < len) nfft <<= 1;
  const key = `${cfg.numBins}/${cfg.rate}/${nfft}/${cfg.lowFreq}/${cfg.highFreq}/${cfg.librosa}`;
  if (!_banks.has(key)) {
    _banks.set(key, melBanks({ numBins: cfg.numBins, rate: cfg.rate, nfft, lowFreq: cfg.lowFreq, highFreq: cfg.rate / 2 + cfg.highFreq, librosa: cfg.librosa }));
  }
  const banks = _banks.get(key);
  const win = windowFn(cfg.window, len);
  const N = audio.length;
  const frames = cfg.snipEdges
    ? (N < len ? 0 : 1 + Math.floor((N - len) / shift))
    : Math.floor((N + Math.floor(shift / 2)) / shift);
  const dim = cfg.numBins;
  const out = new Float32Array(frames * dim);
  const re = new Float64Array(nfft), im = new Float64Array(nfft);
  const EPS = 1.1920928955078125e-7; // FLT_EPSILON, kaldi's log floor
  for (let f = 0; f < frames; f++) {
    const start = cfg.snipEdges ? f * shift : f * shift + Math.floor(shift / 2) - Math.floor(len / 2);
    re.fill(0); im.fill(0);
    for (let s = 0; s < len; s++) {
      let k = start + s;
      while (k < 0 || k >= N) k = k < 0 ? -k - 1 : 2 * N - 1 - k; // reflect at the edges
      re[s] = audio[k] * cfg.scale;
    }
    if (cfg.removeDc) { let m = 0; for (let s = 0; s < len; s++) m += re[s]; m /= len; for (let s = 0; s < len; s++) re[s] -= m; }
    for (let s = len - 1; s > 0; s--) re[s] -= cfg.preemph * re[s - 1];
    re[0] -= cfg.preemph * re[0];
    for (let s = 0; s < len; s++) re[s] *= win[s];
    fft(re, im);
    for (let b = 0; b < dim; b++) {
      const w = banks[b];
      let e = 0;
      for (let i = 0; i < w.length; i++) if (w[i]) e += w[i] * (re[i] * re[i] + im[i] * im[i]);
      out[f * dim + b] = Math.log(Math.max(e, EPS));
    }
  }
  if (cfg.normalize === 'per_feature' || cfg.normalize === 'global-mean') {
    for (let b = 0; b < dim; b++) {
      let mean = 0;
      for (let f = 0; f < frames; f++) mean += out[f * dim + b];
      mean /= frames || 1;
      let sd = 1;
      if (cfg.normalize === 'per_feature') {
        let v = 0;
        for (let f = 0; f < frames; f++) { const d = out[f * dim + b] - mean; v += d * d; }
        sd = Math.sqrt(v / (frames || 1)) + 1e-5;
      }
      for (let f = 0; f < frames; f++) out[f * dim + b] = (out[f * dim + b] - mean) / sd;
    }
  }
  return { data: out, frames, dim };
}

module.exports = { fbank, featureConfig };
