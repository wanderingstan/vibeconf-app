// first-call-without-setup.test.mjs: call #1 works before the wizard is done
// and without a vibeconferencing.com sign-in (#975, #976).
//
// Run: node --test tests/first-call-without-setup.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const ic = require('../electron-app/instant-call.js');
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const main = read('../electron-app/main.js');
const server = read('../electron-app/local-server.js');
const mcp = read('../mcp-server/server.js');
const panel = read('../electron-app/renderer/panel.js');

// ── #975: detection under the wizard ───────────────────────────────────────

test('#975: detection starts at once when the Automation question was already answered', () => {
  assert.match(main, /if \(!onboardingPending \|\| store\.get\('automationProbed'\)\) startMeetDetection\(\);/);
});

test("#975: the wizard's Grant button starts detection", () => {
  const h = main.slice(main.indexOf("ipcMain.handle('onboarding:request-permission'"));
  assert.match(h.slice(0, 900), /meetDetectionStarter && meetDetectionStarter\(\)/);
});

test('#975: get_room_info asks for a scan; other probes of no-room do not', () => {
  assert.match(mcp, /\/api\/sync\/no-room\?scan=1/);
  const others = mcp.match(/\/api\/sync\/no-room`/g) || [];
  assert.ok(others.length >= 2, 'instance discovery and read_whiteboard still probe without the flag');
  assert.match(server, /url\.searchParams\.get\('scan'\) === '1' && !this\.roomId && typeof this\.onScanWanted === 'function'/);
  assert.match(main, /localServer\.onScanWanted = \(\) => meetDetectionStarter\(\);/);
  assert.match(mcp, /Call get_room_info again in a few seconds/);
});

// ── #976: instant call while signed out ────────────────────────────────────

test('#976: a Meet that was already open is not the new one', () => {
  const pending = ic.startPending({ now: 0, openUrls: ['https://meet.google.com/aaa-bbbb-ccc'] });
  assert.equal(ic.pickInstantCallUrl({ pending, urls: ['https://meet.google.com/aaa-bbbb-ccc'], now: 1000 }), null);
  assert.equal(
    ic.pickInstantCallUrl({ pending, urls: ['https://meet.google.com/aaa-bbbb-ccc', 'https://meet.google.com/xyz-abcd-efg'], now: 1000 }),
    'https://meet.google.com/xyz-abcd-efg');
});

test('#976: the wait gives up after the window', () => {
  const pending = ic.startPending({ now: 0 });
  const late = ic.INSTANT_CALL_WINDOW_MS + 1;
  assert.equal(ic.pickInstantCallUrl({ pending, urls: ['https://meet.google.com/xyz-abcd-efg'], now: late }), null);
  assert.equal(ic.expired(pending, late), true);
  assert.equal(ic.expired(pending, 1000), false);
  assert.equal(ic.pickInstantCallUrl({ pending: null, urls: ['x'] }), null);
});

test('#976: signed out, a local press opens meet.google.com/new instead of failing', () => {
  const fn = main.slice(main.indexOf('async function createAndJoinMeet('), main.indexOf('async function checkAuth('));
  assert.match(fn, /r\.status === 401[\s\S]{0,600}openBrowser && process\.platform === 'darwin'/);
  assert.match(fn, /openExternalUrl\(ic\.NEW_MEET_URL\)/);
  assert.match(fn, /viaBrowser: true/);
  assert.match(fn, /return \{ ok: false, code: 'signed-out' \};/, 'a remote caller (openBrowser:false) still gets signed-out');
  assert.equal(ic.NEW_MEET_URL, 'https://meet.google.com/new');
});

test('#976: detection sends the bot into the new Meet', () => {
  assert.match(main, /ic\.pickInstantCallUrl\(\{ pending: pendingInstantCall, urls \}\)[\s\S]{0,400}joinMeetUrl\(made, \{ spawnAgent, onboardingCall \}\)/);
  assert.match(panel, /r\?\.ok && r\.viaBrowser/);
  assert.match(panel, /api\.on\('instant-call-found'/);
});
