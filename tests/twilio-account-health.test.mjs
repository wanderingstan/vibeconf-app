// twilio-account-health.test.mjs: a revoked Twilio key or a released number
// is noticed while idle and shown as needing attention (#963), instead of the
// panel saying "connected" while every call to the number fails.
//
// Run: node --test tests/twilio-account-health.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { judgeTwilioCheck, twilioProblemText, CHECK_INTERVAL_MS } = require(join(root, 'electron-app/twilio-account-health.js'));
const tw = require(join(root, 'packages/calls/providers/twilio-call.js'));
const main = readFileSync(join(root, 'electron-app/main.js'), 'utf8');
const panel = readFileSync(join(root, 'electron-app/renderer/panel.js'), 'utf8');

// The real client against a fake Twilio, so the error shape judged below is
// the one makeClient actually throws.
async function lookup(status, body) {
  const fetchImpl = async () => new Response(JSON.stringify(body), { status });
  const client = tw.makeClient({ accountSid: 'AC' + '0'.repeat(32), apiKeySid: 'SK' + '0'.repeat(32), apiKeySecret: 's', fetchImpl });
  try { return { number: await client.findNumber('15551234567') }; } catch (error) { return { error }; }
}

test('a refused key is broken: credentials-rejected', async () => {
  for (const status of [401, 403, 404]) {
    const v = judgeTwilioCheck(await lookup(status, { message: 'Authenticate' }));
    assert.deepEqual([v.state, v.reason], ['broken', 'credentials-rejected'], String(status));
  }
});

test('a number no longer on the account is broken: number-gone', async () => {
  const v = judgeTwilioCheck(await lookup(200, { incoming_phone_numbers: [] }));
  assert.deepEqual([v.state, v.reason], ['broken', 'number-gone']);
});

test('the number on the account is healthy', async () => {
  const v = judgeTwilioCheck(await lookup(200, { incoming_phone_numbers: [{ sid: 'PN1' }] }));
  assert.equal(v.state, 'healthy');
});

test('no answer, a 5xx or a 429 says nothing about the key', async () => {
  for (const status of [429, 500, 503]) assert.equal(judgeTwilioCheck(await lookup(status, {})).state, 'unknown', String(status));
  assert.equal(judgeTwilioCheck({ error: new TypeError('fetch failed') }).state, 'unknown');
});

test('the panel says the same as the module, with no em-dash after the warning sign', () => {
  for (const reason of ['credentials-rejected', 'number-gone']) {
    const t = twilioProblemText(reason, '+15551234567');
    assert.ok(panel.includes(t.replace('+15551234567', '${account.label}')), reason);
    assert.match(t, /Connect again/);
    assert.doesNotMatch(t, /\u2014/);
  }
});

test('checked every 3 hours; a reconnect or a good answer clears it; one notification', () => {
  assert.equal(CHECK_INTERVAL_MS, 3 * 60 * 60 * 1000);
  const fn = main.slice(main.indexOf('async function checkTwilioAccount('));
  assert.match(fn.slice(0, 2000), /if \(!now\.problem\) notifyTwilioBroken\(verdict\.reason, now\)/);
  assert.match(fn.slice(0, 2000), /verdict\.state === 'healthy' && now\.problem/);
  assert.match(main, /setCallingAppAccount\('twilio', \{ label: '\+' \+ digits \}\);/, 'connect replaces the account, problem and all');
});

test('a broken connection gets the Connect button back', () => {
  assert.match(panel, /btn\.style\.display = account && !account\.problem \? 'none' : '';\n\s*\}\n\s*if \(status\?\.twilio\)/);
});
