// fbank.test.mjs: the features the speaker model reads (#839 spike). Exact
// agreement with sherpa-onnx is checked by `scripts/diarize-bench.mjs --check`
// (needs the model); these pin the shapes and normalisation.
// Run: node --test tests/   (or `pnpm test:unit`)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { fbank, featureConfig } = require('../packages/calls/hearing/fbank.js');

const RATE = 16000;
let seed = 3;
const noise = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
const voice = (secs) => Float32Array.from({ length: secs * RATE }, (_, i) => 0.3 * Math.sin(2 * Math.PI * 180 * i / RATE) + 0.1 * Math.sin(2 * Math.PI * 900 * i / RATE) + 0.02 * noise());

const NEMO = featureConfig({ framework: 'nemo', feat_dim: 80, window_size_ms: 25, window_stride_ms: 10, window_type: 'hann', feature_normalize_type: 'per_feature' });
const WESPEAKER = featureConfig({ framework: 'wespeaker', normalize_samples: 0, feature_normalize_type: 'global-mean' });

test('the model metadata picks the right recipe', () => {
  assert.equal(NEMO.window, 'hann');
  assert.equal(NEMO.snipEdges, true);
  assert.equal(NEMO.scale, 1);
  assert.equal(WESPEAKER.window, 'povey');
  assert.equal(WESPEAKER.snipEdges, false);
  assert.equal(WESPEAKER.scale, 32768);
});

test('frame counts follow kaldi: snipped edges vs reflected edges', () => {
  const a = voice(2);
  assert.equal(fbank(a, NEMO).frames, 1 + Math.floor((a.length - 400) / 160));
  assert.equal(fbank(a, WESPEAKER).frames, Math.floor((a.length + 80) / 160));
  assert.equal(fbank(a, NEMO).dim, 80);
});

test('per-feature normalisation gives each bin zero mean and unit spread', () => {
  const { data, frames, dim } = fbank(voice(2), NEMO);
  for (const b of [5, 40, 75]) {
    let m = 0, v = 0;
    for (let f = 0; f < frames; f++) m += data[f * dim + b];
    m /= frames;
    for (let f = 0; f < frames; f++) v += (data[f * dim + b] - m) ** 2;
    assert.ok(Math.abs(m) < 1e-4, `bin ${b} mean ${m}`);
    assert.ok(Math.abs(Math.sqrt(v / frames) - 1) < 0.01, `bin ${b} spread`);
  }
});

test('global-mean subtracts the mean only, and silence stays finite', () => {
  const { data, frames, dim } = fbank(voice(1), WESPEAKER);
  let m = 0;
  for (let f = 0; f < frames; f++) m += data[f * dim + 10];
  assert.ok(Math.abs(m / frames) < 1e-3);
  const quiet = fbank(new Float32Array(RATE), WESPEAKER);
  assert.ok(quiet.data.every(Number.isFinite));
});
