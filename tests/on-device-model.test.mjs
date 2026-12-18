// on-device-model.test.mjs: the one way the app runs on-device models
// (download, verify, one worker), shared by Whistle and the speaker model.
// Run: node --test tests/   (or `pnpm test:unit`)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { WorkerEngine, prepareArtifacts, artifactSetId, sha256 } = require('../electron-app/on-device-model.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'odm-'));
const file = (name, body) => ({ name, url: `https://example.test/${name}`, sha256: sha256(Buffer.from(body)), body });
const fakeFetch = (files, log = []) => async (url) => {
  log.push(url);
  const f = files.find((x) => x.url === url);
  return f ? { ok: true, arrayBuffer: async () => Buffer.from(f.body) } : { ok: false, status: 404 };
};
const pins = (files) => files.map(({ name, url, sha256: s }) => ({ name, url, sha256: s }));

test('artifacts download once into a folder named by the pin set, then come from cache', async () => {
  const files = [file('engine.js', 'e'), file('model.bin', 'm')];
  const root = tmp();
  const log = [];
  const dir = await prepareArtifacts(root, pins(files), { fetchImpl: fakeFetch(files, log) });
  assert.equal(dir, path.join(root, artifactSetId(pins(files))));
  assert.equal(fs.readFileSync(path.join(dir, 'model.bin'), 'utf8'), 'm');
  await prepareArtifacts(root, pins(files), { fetchImpl: fakeFetch(files, log) });
  assert.equal(log.length, 2, 'second prepare downloads nothing');
});

test('a checksum mismatch fails and leaves nothing behind', async () => {
  const good = file('model.bin', 'm');
  const root = tmp();
  const tampered = [{ ...good, body: 'evil' }];
  await assert.rejects(prepareArtifacts(root, pins([good]), { fetchImpl: fakeFetch(tampered), label: 'test model' }), /test model checksum mismatch/);
  const dir = path.join(root, artifactSetId(pins([good])));
  assert.deepEqual(fs.readdirSync(dir), []);
});

// A worker that speaks the protocol: doubles numbers, fails on 'boom'.
const ECHO = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
if (workerData.fatal) parentPort.postMessage({ type: 'fatal', message: 'cannot load' });
else {
  parentPort.postMessage({ type: 'ready' });
  parentPort.on('message', ({ id, x }) => {
    if (x === 'boom') parentPort.postMessage({ type: 'error', id, message: 'boom' });
    else parentPort.postMessage({ type: 'result', id, y: x * 2 });
  });
}
`;

test('WorkerEngine: requests get their own answers, errors reject, close releases the worker', async () => {
  const files = [file('w.bin', 'w')];
  const e = new WorkerEngine({ root: tmp(), artifacts: pins(files), workerSource: ECHO, label: 'echo', fetchImpl: fakeFetch(files), workerData: (dir) => ({ dir }) });
  const [a, b] = await Promise.all([e.request({ x: 2 }), e.request({ x: 5 })]);
  assert.equal(a.y, 4);
  assert.equal(b.y, 10);
  await assert.rejects(e.request({ x: 'boom' }), /boom/);
  await e.close();
});

test('WorkerEngine: a model that fails to load rejects ready(), and can be retried', async () => {
  const files = [file('w.bin', 'w')];
  const e = new WorkerEngine({ root: tmp(), artifacts: pins(files), workerSource: ECHO, label: 'echo', fetchImpl: fakeFetch(files), workerData: () => ({ fatal: true }) });
  await assert.rejects(e.ready(), /cannot load/);
  e.workerData = (dir) => ({ dir });
  await e.ready();
  assert.equal((await e.request({ x: 1 })).y, 2);
  await e.close();
});

test('Whistle and the speaker model both run on the shared scaffolding, with pinned files', () => {
  const { WhistleEngine, ARTIFACTS: WHISTLE } = require('../electron-app/stt-whistle.js');
  const { SpeakerEmbedEngine, ARTIFACTS: SPEAKER } = require('../electron-app/speaker-embed.js');
  assert.ok(new WhistleEngine({ root: tmp() }) instanceof WorkerEngine);
  assert.ok(new SpeakerEmbedEngine({ root: tmp() }) instanceof WorkerEngine);
  // Whistle's cache folder is what installs already have: the refactor must not re-download it.
  assert.equal(artifactSetId(WHISTLE), 'afc39025fd814ca4');
  for (const a of [...WHISTLE, ...SPEAKER]) {
    assert.match(a.url, /^https:\/\//);
    assert.match(a.sha256, /^[0-9a-f]{64}$/);
  }
});
