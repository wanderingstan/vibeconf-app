// speaker-tracker.test.mjs: online clustering of voiceprints on one stream
// (SPIKE for #839 / #1002). Embeddings are synthetic: each "person" is a random
// unit vector, and each segment is that vector plus noise.
// Run: node --test tests/   (or `pnpm test:unit`)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { SpeakerTracker, UNKNOWN_SPEAKER } = require('../packages/calls/hearing/speaker-tracker.js');

let seed = 7;
const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
const DIM = 64;
const person = () => Array.from({ length: DIM }, rand);
const say = (p, noise = 0.35) => p.map((x) => x + noise * rand());

test('distinct voices get distinct labels, and each voice keeps its label', () => {
  const [a, b, c] = [person(), person(), person()];
  const t = new SpeakerTracker();
  const order = [a, b, a, c, b, a, c, c, b, a];
  const ids = order.map((p) => t.assign(say(p), { durationMs: 3000 }).id);
  const byPerson = new Map();
  order.forEach((p, i) => byPerson.set(p, (byPerson.get(p) || new Set()).add(ids[i])));
  assert.equal(t.voices.length, 3);
  for (const s of byPerson.values()) assert.equal(s.size, 1, 'one person, one label');
});

test('a short segment cannot found a new voice', () => {
  const t = new SpeakerTracker();
  assert.deepEqual(t.assign(say(person()), { durationMs: 600 }).name, UNKNOWN_SPEAKER);
  const a = person();
  const first = t.assign(say(a), { durationMs: 3000 });
  const short = t.assign(say(person()), { durationMs: 600 }); // a stranger's "yeah"
  assert.equal(short.id, first.id, 'joins the nearest voice rather than inventing one');
  assert.equal(t.voices.length, 1);
});

test('enrolment names a voice, including one that already spoke', () => {
  const [a, b] = [person(), person()];
  const t = new SpeakerTracker();
  const anon = t.assign(say(a), { durationMs: 3000 });
  assert.equal(anon.name, 'Speaker 1');
  t.enroll('Dana', say(a));
  t.enroll('Lee', say(b));
  assert.equal(t.assign(say(a), { durationMs: 3000 }).name, 'Dana');
  assert.equal(t.assign(say(b), { durationMs: 3000 }).name, 'Lee');
  assert.equal(t.voices.length, 2);
});

test('rename gives an anonymous voice a name', () => {
  const t = new SpeakerTracker();
  const a = person();
  const { id } = t.assign(say(a), { durationMs: 3000 });
  assert.equal(t.rename(id, 'Sam'), true);
  assert.equal(t.assign(say(a), { durationMs: 3000 }).name, 'Sam');
  assert.equal(t.rename(99, 'nobody'), false);
});

test('the voice cap is respected: past it, segments join the nearest voice', () => {
  const t = new SpeakerTracker({ maxVoices: 2 });
  for (let i = 0; i < 5; i++) t.assign(say(person()), { durationMs: 3000 });
  assert.equal(t.voices.length, 2);
});
