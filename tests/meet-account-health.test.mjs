// meet-account-health.test.mjs: a bot's Google account that is signed out or
// expired is noticed while the bot is idle, not at the next join (#963).
//
// Run: node --test tests/meet-account-health.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const {
  parseListAccounts, judgeMeetAccount, problemText, CHECK_INTERVAL_MS, LIST_ACCOUNTS_URL,
} = require(join(root, 'electron-app/meet-account-health.js'));
const main = readFileSync(join(root, 'electron-app/main.js'), 'utf8');
const panel = readFileSync(join(root, 'electron-app/renderer/panel.js'), 'utf8');

// What Google returned for a jar with no session (live, 2026-12-14).
const EMPTY = '["gaia.l.a.r",[]]';
// The shape of a signed-in reply: one entry per account, email at index 3.
const ONE = JSON.stringify(['gaia.l.a.r', [['gaia.l.a', 1, 'Scripty Bot', 'Scripty@buildfirst.ai', 'https://photo', 1, 1, 0, null, 1, '1234']]]);

test('parses the account list', () => {
  assert.deepEqual(parseListAccounts(EMPTY), { ok: true, emails: [], count: 0 });
  assert.deepEqual(parseListAccounts(ONE), { ok: true, emails: ['scripty@buildfirst.ai'], count: 1 });
});

test('anything that is not the account list is unreadable, not empty', () => {
  for (const text of ['', '<html>Error 400</html>', '[]', '{"a":1}', '["other",[]]', null]) {
    assert.equal(parseListAccounts(text).ok, false, String(text));
  }
});

const bound = 'scripty@buildfirst.ai';

test('a guest bot by design has nothing to watch', () => {
  assert.equal(judgeMeetAccount({ boundEmail: null, cookieSignedIn: false }).state, 'none');
});

test('cookies gone means signed out', () => {
  const v = judgeMeetAccount({ boundEmail: bound, cookieSignedIn: false });
  assert.deepEqual([v.state, v.reason], ['broken', 'signed-out']);
});

test('cookies present but Google lists no account means the session expired', () => {
  const v = judgeMeetAccount({ boundEmail: bound, cookieSignedIn: true, listed: parseListAccounts(EMPTY) });
  assert.deepEqual([v.state, v.reason], ['broken', 'expired']);
});

test('the bound account in the list is healthy, whatever its case', () => {
  assert.equal(judgeMeetAccount({ boundEmail: 'Scripty@BuildFirst.ai', cookieSignedIn: true, listed: parseListAccounts(ONE) }).state, 'healthy');
});

test('only positive evidence raises the alarm', () => {
  // A failed cookie read, a failed or unparseable list, or a different
  // account: unknown, which changes nothing.
  assert.equal(judgeMeetAccount({ boundEmail: bound, cookieSignedIn: null }).state, 'unknown');
  assert.equal(judgeMeetAccount({ boundEmail: bound, cookieSignedIn: true, listed: null }).state, 'unknown');
  assert.equal(judgeMeetAccount({ boundEmail: bound, cookieSignedIn: true, listed: { ok: false } }).state, 'unknown');
  assert.equal(judgeMeetAccount({ boundEmail: 'organiser@else.com', cookieSignedIn: true, listed: parseListAccounts(ONE) }).state, 'unknown');
});

test('the text names the fix and has no em-dashes', () => {
  for (const r of ['signed-out', 'expired', 'identity-check']) {
    const t = problemText(r, bound);
    assert.match(t, /Sign in again/);
    assert.match(t, /scripty@buildfirst\.ai/);
    assert.doesNotMatch(t, /\u2014/);
  }
});

test('the check POSTs (GET 400s) and runs every few hours', () => {
  assert.match(LIST_ACCOUNTS_URL, /^https:\/\/accounts\.google\.com\/ListAccounts\?/);
  assert.match(main, /sess\.fetch\(LIST_ACCOUNTS_URL, \{ method: 'POST'/);
  assert.equal(CHECK_INTERVAL_MS, 3 * 60 * 60 * 1000);
  assert.match(main, /startHeartbeat\(\);\n[^\n]*\n\s*startMeetAccountWatch\(\);/);
});

test('the check stays out of a live call', () => {
  const body = main.slice(main.indexOf('async function checkMeetAccountHealth('));
  assert.match(body.slice(0, 600), /callStatus === 'in-call'\) return null/);
});

test('one notification per transition into broken, none when a join already said so', () => {
  const body = main.slice(main.indexOf('function setMeetAccountProblem('), main.indexOf('function notifyMeetAccountProblem('));
  assert.match(body, /if \(notify && !before\) notifyMeetAccountProblem\(problem\)/);
  assert.match(main, /setMeetAccountProblem\(\{ email: rememberedAccount, reason: 'signed-out' \}, \{ notify: false \}\)/);
  assert.match(main, /reason: 'identity-check' \}, \{ notify: false \}\)/);
});

test('signing in again re-checks, and signing out on purpose clears it', () => {
  assert.match(main, /Google sign-in is done'\);[\s\S]{0,300}checkMeetAccountHealth\('signed in'\)/);
  const signOut = main.slice(main.indexOf("store.delete('meetAccountEmail')"));
  assert.match(signOut.slice(0, 200), /setMeetAccountProblem\(null\)/);
});

test('the panel shows the problem over both modes, with the sign-in button', () => {
  const fn = panel.slice(panel.indexOf('function refreshAccountEmail('));
  const problemFirst = fn.indexOf('if (meetAccountHealth)');
  const guestBranch = fn.indexOf("if (mode !== 'account')");
  assert.ok(problemFirst > 0 && problemFirst < guestBranch, 'checked before the guest/account branches');
  assert.match(fn.slice(problemFirst, guestBranch), /meetSignInBtn\.style\.display = ''/);
  assert.match(panel, /api\.on\('meet-account-health', applyMeetAccountHealth\)/);
});
