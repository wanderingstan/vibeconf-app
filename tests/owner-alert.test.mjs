// owner-alert.test.mjs: the app tells the owner by email when a bot needs
// them (#965), through the website's POST /api/owner/alert.
//
// Run: node --test tests/owner-alert.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { sendOwnerAlert, OWNER_ALERT_KINDS } = require(join(root, 'electron-app/owner-alert.js'));
const { PREFERENCES } = require(join(root, 'electron-app/preferences-schema.js'));
const main = readFileSync(join(root, 'electron-app/main.js'), 'utf8');

const alert = { kind: 'account-signed-out', botName: 'Jimmy', title: 'Jimmy was signed out of WhatsApp', body: 'b', action: 'a' };
const quiet = () => {};

function fakeRequest(reply) {
  const calls = [];
  const request = async (path, init) => { calls.push({ path, init }); if (reply instanceof Error) throw reply; return reply; };
  return { calls, request };
}

test('posts the alert to the website, no recipient in it', async () => {
  const { calls, request } = fakeRequest({ status: 200, json: { sent: true } });
  const r = await sendOwnerAlert(alert, { request, log: quiet });
  assert.deepEqual(r, { ok: true, outcome: 'sent' });
  assert.equal(calls[0].path, '/api/owner/alert');
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(calls[0].init.body, { kind: 'account-signed-out', botName: 'Jimmy', title: alert.title, body: 'b', action: 'a' });
  assert.equal('to' in calls[0].init.body, false);
});

test('every website answer maps to an outcome, none throws', async () => {
  const cases = [
    [{ status: 200, json: { sent: false, reason: 'rate-limited' } }, 'rate-limited'],
    [{ status: 401, json: null }, 'not-signed-in'],
    [{ status: 503, json: { reason: 'email-not-configured' } }, 'not-configured'],
    [{ status: 400, json: { error: 'x' } }, 'refused'],
    [{ status: 502, json: {} }, 'failed'],
    [{ status: 0, json: null, error: 'offline' }, 'failed'],
    [new Error('boom'), 'failed'],
  ];
  for (const [reply, outcome] of cases) {
    const { request } = fakeRequest(reply);
    assert.equal((await sendOwnerAlert(alert, { request, log: quiet })).outcome, outcome, outcome);
  }
});

test('off means no request at all', async () => {
  const { calls, request } = fakeRequest({ status: 200, json: { sent: true } });
  assert.equal((await sendOwnerAlert(alert, { enabled: false, request, log: quiet })).outcome, 'off');
  assert.equal(calls.length, 0);
});

test('kinds match the website, and an unknown one is not sent', async () => {
  // The website's list (vibeconferencing api/lib/owner-alert.ts ALERT_KINDS).
  assert.deepEqual(OWNER_ALERT_KINDS, [
    'account-signed-out', 'account-expired', 'agent-signed-out', 'agent-expired',
    'no-agent-leave', 'permission-blocked', 'loop-stopped', 'test',
  ]);
  const { calls, request } = fakeRequest({ status: 200, json: { sent: true } });
  assert.equal((await sendOwnerAlert({ ...alert, kind: 'whatever' }, { request, log: quiet })).outcome, 'refused');
  assert.equal(calls.length, 0);
});

test('on by default, as a setting the owner can turn off', () => {
  assert.equal(PREFERENCES.ownerAlertEmails.type, 'boolean');
  assert.equal(PREFERENCES.ownerAlertEmails.default, true);
  assert.doesNotMatch(PREFERENCES.ownerAlertEmails.description + PREFERENCES.ownerAlertEmails.label, /\u2014/);
  assert.match(main, /enabled: prefValue\('ownerAlertEmails'\) !== false && !SUPPRESS_NOTIFICATIONS/);
});

test('the alerts on main today go to the owner too', () => {
  const callingApp = main.slice(main.indexOf('function notifyCallingAppSignedOut('));
  assert.match(callingApp.slice(0, 600), /alertOwner\(\{\s*kind: 'account-signed-out'/);
  const meet = main.slice(main.indexOf('function notifyMeetSignInNeeded('));
  assert.match(meet.slice(0, 300), /alertOwner\(\{\s*kind: 'account-signed-out'/);
  assert.match(main, /ipcMain\.handle\('owner-alert-test'/);
});
