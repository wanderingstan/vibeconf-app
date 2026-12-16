// slack-account-health.test.mjs: a bot signed out of Slack reads as "signed
// out, sign in again" and its owner hears once, instead of the row quietly
// turning to "Not connected" (#963).
//
// Run: node --test tests/slack-account-health.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { nextAccountState, markBroken, CHECK_INTERVAL_MS } = require(join(root, 'electron-app/session-account-watch.js'));
const main = readFileSync(join(root, 'electron-app/main.js'), 'utf8');
const panel = readFileSync(join(root, 'electron-app/renderer/panel.js'), 'utf8');

test('never connected and signed out is the normal resting state', () => {
  assert.deepEqual(nextAccountState(null, false, 1), { next: null, transition: null });
});

test('the first sign-in is remembered', () => {
  assert.deepEqual(nextAccountState(null, true, 5), { next: { connectedAt: 5 }, transition: 'connected' });
  assert.deepEqual(nextAccountState({ connectedAt: 5 }, true, 9), { next: { connectedAt: 5 }, transition: null });
});

test('a remembered account losing its session is broken, once', () => {
  const step = nextAccountState({ connectedAt: 5 }, false, 9);
  assert.equal(step.transition, 'broken');
  assert.deepEqual(step.next.problem, { reason: 'signed-out', since: 9 });
  assert.deepEqual(nextAccountState(step.next, false, 20), { next: step.next, transition: null }, 'no repeat');
});

test('signing back in heals it', () => {
  const broken = { connectedAt: 5, problem: { reason: 'signed-out', since: 9 } };
  assert.deepEqual(nextAccountState(broken, true, 30), { next: { connectedAt: 5 }, transition: 'healthy' });
});

test('a failed cookie read changes nothing', () => {
  assert.deepEqual(nextAccountState({ connectedAt: 5 }, null, 9), { next: { connectedAt: 5 }, transition: null });
});

test('page evidence breaks only an account that was connected', () => {
  assert.equal(markBroken(null, 'signed-out', 1).transition, null);
  assert.equal(markBroken({ connectedAt: 1 }, 'signed-out', 2).transition, 'broken');
});

test('the cookie read is tri-state, so "could not tell" is not an alarm', () => {
  const fn = main.slice(main.indexOf('async function isSignedInToSlack('));
  assert.match(fn.slice(0, 400), /return null;/);
});

test('checked every 15 minutes, on the panel poll, and at a join that lands on sign-in', () => {
  assert.equal(CHECK_INTERVAL_MS, 15 * 60 * 1000);
  // Integration: the Meet watch (#995) may sit between the two.
  assert.match(main, /startHeartbeat\(\);\n(?:[^\n]*\n){1,3}\s*startSessionAccountWatch\(\);/);
  assert.match(main, /checkSessionAccount\('slack', 'panel', signedIn\)/);
  const act = main.slice(main.indexOf('function activateSlackProvider('));
  assert.match(act.slice(0, 1200), /if \(autojoin && meetView/);
  assert.match(act.slice(0, 1200), /markSessionAccountBroken\('slack', 'signed-out'\)/);
});

test('the sign-in page is recognised, and nothing else is', () => {
  const start = main.indexOf('function isSlackSignInUrl(');
  const src = main.slice(start, main.indexOf('\n}\n', start) + 2);
  const isSlackSignInUrl = new Function(`${src}; return isSlackSignInUrl;`)();
  for (const u of ['https://slack.com/signin', 'https://slack.com/workspace-signin?redir=x', 'https://acme.slack.com/signin', 'https://app.slack.com/ssb/signin']) {
    assert.equal(isSlackSignInUrl(u), true, u);
  }
  for (const u of ['https://app.slack.com/client/T1/C1', 'https://slack.com/signinfoo', 'https://evil.com/signin', 'not a url']) {
    assert.equal(isSlackSignInUrl(u), false, u);
  }
});

test('signing out on purpose forgets the account', () => {
  const out = main.slice(main.indexOf("ipcMain.handle('slack-sign-out'"));
  assert.match(out.slice(0, 1200), /forgetSessionAccount\('slack'\)/);
});

test('the panel says signed out, with Sign in again, instead of Not connected', () => {
  const fn = panel.slice(panel.indexOf('async function refreshSlackIdentity('));
  assert.match(fn.slice(0, 1600), /'⚠ Signed out of Slack\. Sign in again to join huddles\.'/);
  assert.match(fn.slice(0, 1600), /problem \? 'Sign in again'/);
});
