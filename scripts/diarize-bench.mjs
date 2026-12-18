#!/usr/bin/env node
// diarize-bench.mjs: can we tell voices apart on one stream, fast enough for
// turn-taking? (#839 / #1002 spike)
//
// Builds a conversation from single-voice clips, runs it through the app's own
// SpeechGate (so segments are cut exactly as live audio would be), embeds each
// final segment with an on-device speaker-embedding model (sherpa-onnx), labels
// it with SpeakerTracker (online clustering), and scores against ground truth.
//
// Models: `--models app` runs the app's own engine (electron-app/speaker-embed.js:
// TitaNet-small on ONNX Runtime WASM, through the shared on-device-model
// scaffolding; it downloads into <dir>/model-cache). Any other value is an
// .onnx file in <dir> run through sherpa-onnx's native extractor, which needs
// `npm i sherpa-onnx-node` in <dir> (not a repo dependency).
//   node <repo>/scripts/diarize-bench.mjs --dir <dir> --clips a.f32,b.f32,...
//   --check: compare the app engine's voiceprints with native sherpa's on
//   nemo_en_titanet_small.onnx (they should agree to ~1.000).
// Clips are 16 kHz mono float32 (ffmpeg -ac 1 -ar 16000 -f f32le). A clip's
// speaker is its file name after the last '-' (generative-Ruth.f32 -> Ruth),
// so two clips of one person count as one speaker.
//
// Options: --models a.onnx,b.onnx  --gap 900 (ms between turns)
//          --chunk 3000 (ms per turn)  --seed 1  --thresholds 0.3,0.4,...
//          --real file.f32 (a real multi-speaker recording: also runs sherpa's
//          offline pyannote pipeline on it as the reference)

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SpeechGate, RATE } = require('../packages/calls/hearing/speech-gate.js');
const { SpeakerTracker } = require('../packages/calls/hearing/speaker-tracker.js');

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
  return acc;
}, []));
const dir = path.resolve(args.dir || '.');
const dreq = createRequire(path.join(dir, 'noop.js'));
let _sherpa = null;
const sherpa = () => (_sherpa ||= dreq('sherpa-onnx-node'));
let _app = null;
async function appEngine() {
  if (_app) return _app;
  const { SpeakerEmbedEngine, THRESHOLD } = require('../electron-app/speaker-embed.js');
  const engine = new SpeakerEmbedEngine({ root: path.join(dir, 'model-cache'), log: (m) => console.log(m) });
  await engine.ready();
  return (_app = { engine, threshold: THRESHOLD });
}

const readF32 = (f) => { const b = fs.readFileSync(path.resolve(dir, f)); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); };
const ms = (n) => Math.round((n / 1000) * RATE);
let seed = Number(args.seed || 1);
const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

// ---- 1. a conversation with known turns
function buildConversation(clips, chunkMs, gapMs) {
  const pieces = [];
  for (const f of clips) {
    const who = path.basename(f, '.f32').split('-').pop();
    const a = readF32(f);
    for (let i = 0; i + ms(1200) <= a.length; i += ms(chunkMs)) pieces.push({ who, audio: a.subarray(i, Math.min(a.length, i + ms(chunkMs))) });
  }
  for (let i = pieces.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [pieces[i], pieces[j]] = [pieces[j], pieces[i]]; }
  const gap = new Float32Array(ms(gapMs));
  const total = pieces.reduce((n, p) => n + p.audio.length + gap.length, gap.length);
  const out = new Float32Array(total);
  const truth = []; // { who, start, end } in samples
  let at = gap.length;
  for (const p of pieces) { out.set(p.audio, at); truth.push({ who: p.who, start: at, end: at + p.audio.length }); at += p.audio.length + gap.length; }
  return { audio: out, truth };
}

// ---- 2. segments, as the live gate cuts them
function gate(audio) {
  const finals = [];
  const t0 = 1_000_000;
  const g = new SpeechGate({ onFinal: (s) => finals.push(s) });
  for (let i = 0; i < audio.length; i += 4096) { const c = audio.subarray(i, i + 4096); g.push(c, t0 + (i / RATE) * 1000); }
  g.flush();
  return finals.map((s) => ({ audio: s.audio, start: Math.round(((s.startAt - t0) / 1000) * RATE), end: Math.round(((s.startAt - t0) / 1000) * RATE) + s.audio.length }));
}

function majority(truth, start, end) {
  const cover = new Map();
  for (const t of truth) {
    const o = Math.min(end, t.end) - Math.max(start, t.start);
    if (o > 0) cover.set(t.who, (cover.get(t.who) || 0) + o);
  }
  const sorted = [...cover].sort((a, b) => b[1] - a[1]);
  const all = sorted.reduce((n, [, v]) => n + v, 0);
  return { who: sorted[0]?.[0] || null, purity: all ? sorted[0][1] / all : 0, speakers: sorted.length };
}

// ---- 3. embeddings
async function extractor(model) {
  if (model === 'app') {
    const { engine } = await appEngine();
    return async (audio) => (await engine.embed(audio)).embedding;
  }
  const ex = new (sherpa().SpeakerEmbeddingExtractor)({ model: path.resolve(dir, model), numThreads: 1, debug: false });
  return async (audio) => {
    const s = ex.createStream();
    s.acceptWaveform({ sampleRate: RATE, samples: audio });
    s.inputFinished();
    return ex.compute(s);
  };
}

// ---- 4. scoring: map each found voice to its majority true speaker
function score(labels, truths) {
  const byVoice = new Map();
  labels.forEach((l, i) => { const m = byVoice.get(l) || new Map(); m.set(truths[i], (m.get(truths[i]) || 0) + 1); byVoice.set(l, m); });
  let correct = 0;
  for (const m of byVoice.values()) correct += Math.max(...m.values());
  // split: how many voices one true speaker was spread over
  const perPerson = new Map();
  labels.forEach((l, i) => { const s = perPerson.get(truths[i]) || new Set(); s.add(l); perPerson.set(truths[i], s); });
  return { acc: correct / labels.length, voices: byVoice.size, people: perPerson.size, maxSplit: Math.max(...[...perPerson.values()].map((s) => s.size)) };
}

const pct = (x) => `${(x * 100).toFixed(0)}%`;
const models = String(args.models || 'wespeaker_en_voxceleb_resnet34.onnx').split(',');
const thresholds = String(args.thresholds || '0.3,0.4,0.5,0.6,0.7').split(',').map(Number);

if (args.clips && !args.check) {
  const clips = String(args.clips).split(',');
  const conv = buildConversation(clips, Number(args.chunk || 3000), Number(args.gap || 900));
  const segs = gate(conv.audio).filter((s) => s.audio.length >= ms(300));
  const truths = segs.map((s) => majority(conv.truth, s.start, s.end));
  const mixed = truths.filter((t) => t.speakers > 1).length;
  console.log(`conversation: ${(conv.audio.length / RATE).toFixed(0)} s, ${conv.truth.length} turns, ${new Set(conv.truth.map((t) => t.who)).size} people, gap ${args.gap || 900} ms`);
  console.log(`gate: ${segs.length} segments, ${mixed} span more than one speaker (gate merged a turn change)`);
  for (const model of models) {
    const embed = await extractor(model);
    const times = [];
    const embs = [];
    for (const s of segs) { const t = performance.now(); embs.push(await embed(s.audio)); times.push(performance.now() - t); }
    times.sort((a, b) => a - b);
    const segSecs = segs.map((s) => s.audio.length / RATE);
    console.log(`\n${model}  (dim ${embs[0].length}; embed median ${times[times.length >> 1].toFixed(0)} ms, max ${times[times.length - 1].toFixed(0)} ms, for segments ${Math.min(...segSecs).toFixed(1)}-${Math.max(...segSecs).toFixed(1)} s)`);
    for (const th of thresholds) {
      const tr = new SpeakerTracker({ threshold: th });
      const labels = embs.map((e, i) => tr.assign(e, { durationMs: segSecs[i] * 1000 }).id);
      const r = score(labels, truths.map((t) => t.who));
      console.log(`  threshold ${th.toFixed(2)}: accuracy ${pct(r.acc)}, ${r.voices} voices for ${r.people} people, worst split ${r.maxSplit}`);
    }
  }
}

if (args.real) {
  const audio = readF32(args.real);
  console.log(`\nreal recording ${args.real}: ${(audio.length / RATE).toFixed(0)} s`);
  const segs = gate(audio);
  for (const model of models) {
    const t0 = performance.now();
    const sd = new (sherpa().OfflineSpeakerDiarization)({
      segmentation: { pyannote: { model: path.resolve(dir, 'sherpa-onnx-pyannote-segmentation-3-0/model.onnx') } },
      embedding: { model: path.resolve(dir, model === 'app' ? 'nemo_en_titanet_small.onnx' : model) },
      clustering: { numClusters: -1, threshold: 0.5 },
      minDurationOn: 0.2, minDurationOff: 0.5,
    });
    const ref = sd.process(audio);
    const offMs = performance.now() - t0;
    const refTruth = ref.map((r) => ({ who: `ref${r.speaker}`, start: Math.round(r.start * RATE), end: Math.round(r.end * RATE) }));
    const embed = await extractor(model);
    const embs = [];
    for (const s of segs) embs.push(await embed(s.audio));
    const truths = segs.map((s) => majority(refTruth, s.start, s.end).who || 'none');
    console.log(`${model}: offline pyannote pipeline finds ${new Set(ref.map((r) => r.speaker)).size} speakers in ${ref.length} turns (${offMs.toFixed(0)} ms for the whole file); gate cut ${segs.length} segments`);
    for (const th of thresholds) {
      const tr = new SpeakerTracker({ threshold: th });
      const labels = embs.map((e, i) => tr.assign(e, { durationMs: (segs[i].audio.length / RATE) * 1000 }).id);
      const r = score(labels, truths);
      console.log(`  online, threshold ${th.toFixed(2)}: agrees with offline on ${pct(r.acc)}, ${r.voices} voices`);
    }
  }
}

if (args.check) {
  const clips = String(args.clips || '').split(',').filter(Boolean);
  const native = await extractor('nemo_en_titanet_small.onnx');
  const app = await extractor('app');
  const cos = (a, b) => { let d = 0, na = 0, nb = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] ** 2; nb += b[i] ** 2; } return d / Math.sqrt(na * nb); };
  let worst = 1;
  for (const f of clips) {
    const a = readF32(f);
    for (let i = 0; i + ms(1500) <= a.length; i += ms(1500)) {
      const seg = a.subarray(i, i + ms(1500));
      worst = Math.min(worst, cos(await native(seg), await app(seg)));
    }
  }
  console.log(`check: app engine vs native sherpa, worst cosine ${worst.toFixed(4)} over ${clips.length} clips`);
}
if (_app) await _app.engine.close();
