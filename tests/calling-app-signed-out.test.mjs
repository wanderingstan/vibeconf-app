// A calling app signed out under the bot (#963, #964): the standby view
// notices the client's login page, main marks the account as needing
// attention (still listed, with who it was), and the panel says so.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const wa = require('../packages/calls/providers/whatsapp-call.js');
const tg = require('../packages/calls/providers/telegram-call.js');
const { createSessionWatch } = require('../packages/calls/core/session-watch.js');
const read = (p) => readFileSync(join(root, p), 'utf8');

// A document where exactly these selectors match: each part of a selector
// list is checked on its own, as querySelector would.
const doc = (...present) => ({
  querySelector: (sel) => (sel.split(',').map((s) => s.trim()).some((s) => present.includes(s)) ? {} : null),
});

test('WhatsApp: the QR login page is signed out; the chat list is signed in; loading is neither', () => {
  assert.equal(wa.readSessionState(doc('canvas[aria-label^="Scan this QR code"]')), 'signed-out');
  assert.equal(wa.readSessionState(doc('[data-ref] canvas')), 'signed-out');
  assert.equal(wa.readSessionState(doc('#pane-side')), 'signed-in');
  assert.equal(wa.readSessionState(doc('#side')), 'signed-in');
  assert.equal(wa.readSessionState(doc()), 'unknown', 'the loading screen must not read as signed out');
});

test('Telegram: any login step is signed out; the columns are signed in; loading is neither', () => {
  assert.equal(tg.readSessionState(doc('.auth-form')), 'signed-out');
  assert.equal(tg.readSessionState(doc('[id^="auth-"][id$="-form"]')), 'signed-out');
  assert.equal(tg.readSessionState(doc('#LeftColumn')), 'signed-in');
  assert.equal(tg.readSessionState(doc()), 'unknown');
});

test('the watch reports a sign-out only once it has held, and only once', () => {
  let t = 0;
  const seen = [];
  const observe = createSessionWatch({ report: (s) => seen.push(s), holdMs: 10000, now: () => t });
  observe('unknown');
  assert.deepEqual(seen, [], 'nothing until a state is seen');
  observe('signed-in');
  assert.deepEqual(seen, ['signed-in']);
  observe('signed-in');
  assert.deepEqual(seen, ['signed-in'], 'no repeats');
  observe('signed-out'); t = 9000; observe('signed-out');
  assert.deepEqual(seen, ['signed-in'], 'a reload passing the login page is not a sign-out');
  observe('unknown'); t = 10000; observe('signed-out');
  assert.deepEqual(seen, ['signed-in', 'signed-out'], 'unknown neither confirms nor resets the stretch');
  t = 60000; observe('signed-out');
  assert.deepEqual(seen, ['signed-in', 'signed-out'], 'reported once');
  observe('signed-in');
  assert.deepEqual(seen, ['signed-in', 'signed-out', 'signed-in'], 'signed back in, at once');
});

test('a brief signed-out blip that recovers is never reported', () => {
  let t = 0;
  const seen = [];
  const observe = createSessionWatch({ report: (s) => seen.push(s), holdMs: 10000, now: () => t });
  observe('signed-in'); observe('signed-out'); t = 5000; observe('signed-in'); t = 12000; observe('signed-out');
  assert.deepEqual(seen, ['signed-in'], 'the stretch restarts after signed-in');
});

test('both standby views feed the watch from their tick', () => {
  for (const [app, mod] of [['whatsapp', 'whatsappCall'], ['telegram', 'telegramCall']]) {
    const src = read(`electron-app/preload-${app}.js`);
    assert.match(src, new RegExp(`ipcRenderer\\.invoke\\('calling-app-session', \\{ app: '${app}', state: session \\}\\)`));
    const tick = src.slice(src.indexOf('function tick() {'));
    assert.match(tick.slice(0, 200), new RegExp(`watchSession\\(${mod}\\.readSessionState\\(document\\)\\)`), `${app}: first thing in the tick, before any early return`);
  }
});

test('main marks the account, keeps who it was, notifies once, and clears on recovery', () => {
  const main = read('electron-app/main.js');
  const h = main.slice(main.indexOf("ipcMain.handle('calling-app-session'"));
  const body = h.slice(0, h.indexOf('\n  });\n'));
  assert.match(body, /if \(!account\) return \{ ok: false \};/, 'never connected: nothing to mark');
  assert.match(body, /state === 'signed-out' && !account\.problem/, 'notify only on the transition');
  assert.match(body, /setCallingAppAccount\(which, \{ \.\.\.account, problem: \{ reason: 'signed-out', since: Date\.now\(\) \} \}\);\n\s+notifyCallingAppSignedOut\(which, account\);/);
  assert.match(body, /state === 'signed-in' && account\.problem/);
  // Re-signing: the login page must not forget the account, and getting back
  // reloads the standby view off its stale login page.
  assert.match(main, /if \(!account && before\?\.problem\) return;/);
  assert.match(main, /if \(account && before\?\.problem && callingApp\(\) === which\) activateCallingAppStandby\(which, 'signed back in'\);/);
  // A signed-out bot can't join a WhatsApp call link either.
  assert.match(main, /if \(!waAccount \|\| waAccount\.problem\) \{/);
});

test('the sign-in probes put the login page ahead of leftover storage', () => {
  const { PAGE_PROBES } = require('../electron-app/calling-app-accounts.js');
  assert.match(PAGE_PROBES.whatsapp.toString(), /canvas\[aria-label\^="Scan this QR code"\]/);
  assert.match(PAGE_PROBES.telegram.toString(), /\.auth-form/);
});

test('the panel shows the warning and brings sign-in back as "Sign in again"', () => {
  const panel = read('electron-app/renderer/panel.js');
  assert.match(panel, /btn\.style\.display = account && !account\.problem \? 'none' : '';/);
  assert.match(panel, /btn\.textContent = account\?\.problem \? 'Sign in again' : btn\.dataset\.connectLabel;/);
  // The text moved into callingAppProblemText when Twilio got its own (#963).
  assert.match(panel, /account\.problem \? callingAppProblemText\(el\.dataset\.callingAppAccount, account\)/);
  assert.match(panel, /return `⚠ Signed out \(\$\{account\.label\}\)\. Sign in again to answer calls\.`;/);
  assert.match(panel, /chip\.className = 'link-provider answers' \+ \(a\.problem \? ' broken' : ''\);/);
});
