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
const { TTSProvider, pollyErrorMessage, hostedPollyMessage } = globalThis;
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

test('defaults: Stephen, generative, us-east-1', () => {
  const tts = new TTSProvider({ provider: 'polly' });
  assert.equal(tts.pollyVoice, 'Stephen');
  assert.equal(tts.pollyEngine, 'generative');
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
  tts.updateConfig({ pollyEngine: 'neural' });
  await tts.synthesize('Sure, one moment.');
  assert.equal(client.sent.length, 3);
  assert.equal(client.sent[2].VoiceId, 'Matthew');
  assert.equal(client.sent[2].Engine, 'neural');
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

// ---------------------------------------------------------------------------
// Hosted voices (vibeconf-app#1027): openmeetings.ai calls Polly for a
// signed-in user, so a machine with no AWS sign-in still gets Polly.
// ---------------------------------------------------------------------------

// A relay stand-in: records requests, answers like /api/tts/speak.
function fakeRelay(answer = { status: 200, buffer: new Uint8Array([5, 6]).buffer }) {
  const sent = [];
  const relay = async (req) => { sent.push(req); return typeof answer === 'function' ? answer(req) : answer; };
  relay.sent = sent;
  return relay;
}
// A client whose credential lookup succeeds or fails, as the SDK's would.
function clientWithCreds(ok, bytes = [1]) {
  const c = fakeClient(bytes);
  c.config = { credentials: async () => { if (!ok) throw Object.assign(new Error('Could not load credentials from any providers'), { name: 'CredentialsProviderError' }); return { accessKeyId: 'AKIA_TEST' }; } };
  return c;
}
const HOSTED = { voices: [{ Id: 'Stephen', Name: 'Stephen', Gender: 'Male', LanguageCode: 'en-US', SupportedEngines: ['generative', 'neural'] }], spentMicros: 0, limitMicros: 5e6 };

test('auto provider: ElevenLabs key first, then hosted Polly when the account has it, else the built-in voice', () => {
  const tts = new TTSProvider();
  assert.equal(tts._resolveProvider(), 'macos-say');
  tts.pollyRelay = fakeRelay();
  assert.equal(tts._resolveProvider(), 'macos-say', 'a relay alone is not enough: the site must say yes');
  tts.hostedPolly = HOSTED;
  assert.equal(tts._resolveProvider(), 'polly');
  tts.updateConfig({ apiKey: 'sk_test' });
  assert.equal(tts._resolveProvider(), 'elevenlabs');
});

test('pollyMode: own AWS sign-in wins in auto; hosted when there is none', async () => {
  const own = new TTSProvider({ provider: 'polly' });
  own.pollyRelay = fakeRelay(); own.hostedPolly = HOSTED;
  own._pollyClients.set('us-east-1', clientWithCreds(true));
  assert.equal(await own.pollyMode(), 'aws');

  const none = new TTSProvider({ provider: 'polly' });
  none.pollyRelay = fakeRelay(); none.hostedPolly = HOSTED;
  none._pollyClients.set('us-east-1', clientWithCreds(false));
  assert.equal(await none.pollyMode(), 'hosted');

  // No hosted allowance: AWS it is, so its error says what is missing.
  const bare = new TTSProvider({ provider: 'polly' });
  bare._pollyClients.set('us-east-1', clientWithCreds(false));
  assert.equal(await bare.pollyMode(), 'aws');

  // Forced either way.
  none.updateConfig({ pollySource: 'aws' });
  assert.equal(await none.pollyMode(), 'aws');
  own.updateConfig({ pollySource: 'hosted' });
  assert.equal(await own.pollyMode(), 'hosted');
});

test('hosted synthesis sends text, voice and engine to the relay and plays its mp3', async () => {
  const tts = new TTSProvider({ provider: 'polly', pollySource: 'hosted', pollyVoice: 'Ruth', pollyEngine: 'neural' });
  const client = clientWithCreds(true);
  tts._pollyClients.set('us-east-1', client);
  tts.pollyRelay = fakeRelay(); tts.hostedPolly = HOSTED;
  const buf = await tts.synthesize('Hello from the hosted voice, long enough not to be an ack.');
  assert.deepEqual([...new Uint8Array(buf)], [5, 6]);
  assert.deepEqual(tts.pollyRelay.sent, [{ text: 'Hello from the hosted voice, long enough not to be an ack.', voice: 'Ruth', engine: 'neural' }]);
  assert.equal(client.sent.length, 0, 'AWS is never called directly in hosted mode');

  // Engines the site doesn't offer ask for generative.
  tts.updateConfig({ pollyEngine: 'long-form' });
  await tts.synthesize('Another line, different from the first so it is not cached.');
  assert.equal(tts.pollyRelay.sent[1].engine, 'generative');
});

test('allowance used up: the site\'s words, and auto stops choosing Polly', async () => {
  const tts = new TTSProvider({ pollySource: 'hosted' });
  tts.pollyRelay = fakeRelay({ status: 402, buffer: null, json: { code: 'allowance-used', error: "This month's free voice allowance is used up. It resets on 2027-01-01." } });
  tts.hostedPolly = HOSTED;
  assert.equal(tts._resolveProvider(), 'polly');
  await assert.rejects(() => tts._pollyHosted('hi'), /Amazon voices: This month's free voice allowance is used up/);
  assert.equal(tts.hostedPolly, null);
  assert.equal(tts._resolveProvider(), 'macos-say');
});

test('auto: an AWS sign-in that lapses mid-session carries on through the hosted voice', async () => {
  const tts = new TTSProvider({ provider: 'polly' });
  const client = clientWithCreds(true);
  client.send = async () => { throw Object.assign(new Error('The security token included in the request is expired'), { name: 'ExpiredTokenException', $metadata: { httpStatusCode: 403 } }); };
  tts._pollyClients.set('us-east-1', client);
  tts.pollyRelay = fakeRelay(); tts.hostedPolly = HOSTED;
  const buf = await tts.synthesize('Still talking after the sign-in expired, which it does after a while.');
  assert.deepEqual([...new Uint8Array(buf)], [5, 6]);
  assert.equal(await tts.pollyMode(), 'hosted', 'and stays hosted afterwards');
});

test('hosted failure messages say what to do', () => {
  assert.match(hostedPollyMessage({ status: 401 }), /sign in to openmeetings\.ai/);
  assert.match(hostedPollyMessage({ status: 0, error: 'ENOTFOUND' }), /could not reach openmeetings\.ai \(ENOTFOUND\)/);
  assert.match(hostedPollyMessage({ status: 429, json: { error: 'Speech is requested faster than it can be spoken. Slow down.' } }), /faster than it can be spoken/);
});

test('pollySource is a validated preference', () => {
  assert.ok(PREFERENCES.pollySource);
  assert.deepEqual(PREFERENCES.pollySource.enum, ['', 'aws', 'hosted']);
});

test('auditioning a Polly voice in the picker can use the hosted relay', () => {
  // The sample is a throwaway TTSProvider. Built without the relay and the
  // hosted allowance, it only knew this machine's AWS sign-in, so a signed-in
  // user with no AWS (or an expired `aws login`) heard no sample at all.
  const main = readFileSync(join(root, 'electron-app/main.js'), 'utf8');
  const start = main.indexOf("ipcMain.handle('synth-voice-sample'");
  const handler = main.slice(start, main.indexOf('preview.synthesize(', start));
  assert.ok(start > 0, 'synth-voice-sample handler not found');
  assert.match(handler, /pollyRelay: hostedPollyRequest/);
  assert.match(handler, /pollySource: store\.get\('pollySource'\)/);
  assert.match(handler, /preview\.hostedPolly = tts\.hostedPolly/);
});

test('a network blip under a hosted request is retried once, not a switch to the built-in voice', async () => {
  const tts = new TTSProvider({ pollySource: 'hosted' });
  tts.hostedPolly = HOSTED;
  const answers = [
    { status: 0, buffer: null, json: null, error: 'net::ERR_NETWORK_CHANGED' },
    { status: 200, buffer: new Uint8Array([7, 7]).buffer, json: null },
  ];
  let calls = 0;
  tts.pollyRelay = async () => answers[calls++];
  const buf = await tts._pollyHosted('a line said mid-roam');
  assert.equal(calls, 2);
  assert.deepEqual([...new Uint8Array(buf)], [7, 7]);
  assert.equal(tts.hostedPolly, HOSTED, 'a blip leaves hosted voices on');

  // Only once: a network that stays down still fails, so the caller falls back.
  calls = 0;
  tts.pollyRelay = async () => { calls++; return { status: 0, error: 'net::ERR_NETWORK_CHANGED' }; };
  await assert.rejects(() => tts._pollyHosted('again'), /could not reach openmeetings\.ai/);
  assert.equal(calls, 2);

  // A timeout is not retried: 20 seconds have gone already.
  calls = 0;
  tts.pollyRelay = async () => { calls++; return { status: 0, error: 'timed out' }; };
  await assert.rejects(() => tts._pollyHosted('slow'), /timed out/);
  assert.equal(calls, 1);
});
