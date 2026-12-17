// polly-tts.test.mjs: Amazon Polly as a fourth voice provider.
//
// Polly keeps no key in the app: the AWS SDK finds credentials on the machine
// (`aws login`, a profile, or an EC2 instance role). So these tests stub the
// client and never touch AWS. POLLY_LIVE=1 adds one real synthesis, for a
// machine that is signed in.
//
// Run: node --test tests/polly-tts.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../electron-app/tts.js');
const { TTSProvider, pollyErrorMessage } = globalThis;
const { pollyEntries, listPollyVoices } = require('../electron-app/voice-catalog.js');
const { resolveVoice } = require('../electron-app/voice-status.js');
const { PREFERENCES, validate } = require('../electron-app/preferences-schema.js');
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const mcp = readFileSync(join(root, 'mcp-server/server.js'), 'utf8');

// A PollyClient stand-in: records what it was sent, answers with fixed bytes.
function fakeClient(bytes = [1, 2, 3, 4]) {
  const sent = [];
  return {
    sent,
    send: async (cmd) => {
      sent.push(cmd.input);
      return { AudioStream: { transformToByteArray: async () => new Uint8Array(bytes) } };
    },
  };
}

test('provider polly synthesizes mp3 with the configured voice and engine', async () => {
  const tts = new TTSProvider({ provider: 'polly', pollyVoice: 'Ruth', pollyEngine: 'generative' });
  const client = fakeClient([9, 8, 7]);
  tts._pollyClients.set('us-east-1', client);
  const buf = await tts.synthesize('Hello there, this is a longer reply than an ack phrase would ever be.');
  assert.ok(buf instanceof ArrayBuffer);
  assert.deepEqual([...new Uint8Array(buf)], [9, 8, 7]);
  assert.equal(client.sent.length, 1);
  assert.equal(client.sent[0].VoiceId, 'Ruth');
  assert.equal(client.sent[0].Engine, 'generative');
  assert.equal(client.sent[0].OutputFormat, 'mp3');
});

test('defaults: Joanna, neural, us-east-1', () => {
  const tts = new TTSProvider({ provider: 'polly' });
  assert.equal(tts.pollyVoice, 'Joanna');
  assert.equal(tts.pollyEngine, 'neural');
  assert.equal(tts.pollyRegion, 'us-east-1');
});

test('the client is per region, so changing region is not a stale client', async () => {
  const tts = new TTSProvider({ provider: 'polly' });
  const east = fakeClient([1]);
  const west = fakeClient([2]);
  tts._pollyClients.set('us-east-1', east);
  tts._pollyClients.set('us-west-2', west);
  await tts.synthesize('one two three four five six seven eight nine ten eleven');
  tts.updateConfig({ pollyRegion: 'us-west-2' });
  await tts.synthesize('one two three four five six seven eight nine ten eleven twelve');
  assert.equal(east.sent.length, 1);
  assert.equal(west.sent.length, 1);
});

test('a changed voice or engine is a cache miss, not stale audio', async () => {
  const tts = new TTSProvider({ provider: 'polly' });
  const client = fakeClient();
  tts._pollyClients.set('us-east-1', client);
  await tts.synthesize('Sure, one moment.');
  await tts.synthesize('Sure, one moment.'); // cached ack
  assert.equal(client.sent.length, 1);
  tts.updateConfig({ pollyVoice: 'Matthew' });
  await tts.synthesize('Sure, one moment.');
  tts.updateConfig({ pollyEngine: 'generative' });
  await tts.synthesize('Sure, one moment.');
  assert.equal(client.sent.length, 3);
  assert.equal(client.sent[2].VoiceId, 'Matthew');
  assert.equal(client.sent[2].Engine, 'generative');
});

test('a failure throws a message that says what to do (main.js then falls back)', async () => {
  const tts = new TTSProvider({ provider: 'polly' });
  tts._pollyClients.set('us-east-1', {
    send: async () => { const e = new Error('Could not load credentials from any providers'); e.name = 'CredentialsProviderError'; throw e; },
  });
  await assert.rejects(tts.synthesize('hello'), /no AWS credentials.*aws login/);
});

test('pollyErrorMessage names the fix for each likely failure', () => {
  const err = (name, message, status) => Object.assign(new Error(message), { name, $metadata: status ? { httpStatusCode: status } : {} });
  assert.match(pollyErrorMessage(err('ExpiredTokenException', 'The security token included in the request is expired', 400)), /expired.*aws login/);
  assert.match(pollyErrorMessage(err('AccessDeniedException', 'not authorized', 403)), /polly:SynthesizeSpeech/);
  assert.match(pollyErrorMessage(err('EngineNotSupportedException', 'x', 400), { pollyVoice: 'Joey', pollyEngine: 'generative', pollyRegion: 'us-east-1' }),
    /Joey has no generative engine in us-east-1/);
  assert.match(pollyErrorMessage(err('ThrottlingException', 'slow down', 400)), /Polly error \(ThrottlingException\): slow down/);
});

const RAW = [
  { Id: 'Joanna', Name: 'Joanna', LanguageCode: 'en-US', Gender: 'Female', SupportedEngines: ['neural', 'generative', 'standard'] },
  { Id: 'Amy', Name: 'Amy', LanguageCode: 'en-GB', Gender: 'Female', SupportedEngines: ['neural', 'standard'] },
  { Id: 'Gregory', Name: 'Gregory', LanguageCode: 'en-US', Gender: 'Male', SupportedEngines: ['long-form'] },
  { Id: 'Hans', Name: 'Hans', LanguageCode: 'de-DE', Gender: 'Male', SupportedEngines: ['standard'] },
  { Id: 'Matthew', Name: 'Matthew', LanguageCode: 'en-US', Gender: 'Male', SupportedEngines: ['neural'] },
];

test('the picker lists English voices once per neural/generative engine, US first', () => {
  const out = pollyEntries(RAW).map((v) => `${v.id}:${v.engine}`);
  assert.deepEqual(out, ['Joanna:generative', 'Joanna:neural', 'Matthew:neural', 'Amy:neural']);
});

test('listPollyVoices pages through DescribeVoices, and never throws', async () => {
  const pages = [{ Voices: RAW.slice(0, 2), NextToken: 'p2' }, { Voices: RAW.slice(2) }];
  let call = 0;
  const vs = await listPollyVoices({ region: 'test-paged', send: async () => pages[call++] });
  assert.equal(call, 2);
  assert.equal(vs.length, 4);
  const none = await listPollyVoices({ region: 'test-fails', send: async () => { throw new Error('no creds'); } });
  assert.deepEqual(none, []);
});

test('a bot set to Polly can speak (credentials are checked when it speaks)', () => {
  const r = resolveVoice({ ttsProvider: 'polly', platform: 'linux' });
  assert.equal(r.canSpeak, true);
  assert.equal(r.provider, 'polly');
});

test('the voice keys are preferences, so set_voice can write them', () => {
  assert.ok(PREFERENCES.ttsProvider.enum.includes('polly'));
  for (const k of ['pollyVoice', 'pollyEngine', 'pollyRegion']) assert.ok(PREFERENCES[k], k);
  assert.equal(validate('pollyEngine', 'generative').ok, true);
  assert.equal(validate('pollyEngine', 'turbo').ok, false);
});

test('set_voice wants the "Polly" prefix, so a bare "Brian" stays ElevenLabs', () => {
  assert.match(mcp, /const pm = \/\^polly\[: \]/);
});

test('live: one real synthesis (POLLY_LIVE=1, signed in to AWS)', { skip: !process.env.POLLY_LIVE }, async () => {
  const tts = new TTSProvider({ provider: 'polly' });
  const buf = await tts.synthesize('Live test from the unit suite.');
  assert.ok(buf.byteLength > 1000, `got ${buf.byteLength} bytes`);
});
