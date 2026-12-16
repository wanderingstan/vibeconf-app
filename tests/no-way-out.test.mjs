// no-way-out.test.mjs: every call has an exit (#555, #554, #730, #778).
//
// - #778: a read on an idle app answers "not in a call" instead of minting one.
// - #555: Hang Up and the panel's Cancel end a join that hasn't got in yet.
// - #554: a lobby with nobody left to admit the bot is given up on.
// - #730: the Leave click is checked, and escalated when the bot stayed.
//
// Run: node --test tests/no-way-out.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
require('../electron-app/local-server.js');
const LocalServer = globalThis.LocalServer;
const { stillInCallProbe, isMeetCallUrl, waitUntilLeft } = require('../electron-app/leave-verify.js');
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const main = read('../electron-app/main.js');
const server = read('../electron-app/local-server.js');
const mcp = read('../mcp-server/server.js');
const provider = read('../packages/calls/providers/google-meet-provider.js');
const { MEET } = require('../packages/calls/providers/meet-selectors.js');
const panelHtml = read('../electron-app/renderer/panel.html');
const panelJs = read('../electron-app/renderer/panel.js');
const panelCss = read('../electron-app/renderer/panel.css');

// ── #778: reading never joins ──────────────────────────────────────────────

test('#778: the idle answer says not in a call and points at join_call', () => {
  const r = LocalServer._notInCallResponse({ roomId: 'stale-room', callStatus: 'idle' });
  assert.equal(r.success, false);
  assert.equal(r.notInCall, true);
  assert.match(r.error, /join_call/);
  assert.doesNotMatch(r.error, /—/, 'no em-dashes in copy');
});

test('#778: a GET on an idle app returns before setRoom', () => {
  const at = server.indexOf("if (!this.roomId && req.method === 'GET')");
  assert.ok(at > 0, 'GET guard present');
  const set = server.indexOf('this.setRoom(roomId);', at);
  assert.ok(set > at, 'adoption comes after the read guard');
  assert.match(server.slice(at, set), /notInCallResponse/);
});

test('#778: get_room_info drops the stale env room when the app is idle', () => {
  assert.match(mcp, /notInCall/);
});

// ── #555: a way out of a join ──────────────────────────────────────────────

test('#555: aborting resolves every waiter with a terminal answer', async () => {
  const s = Object.create(LocalServer.prototype);
  const got = [];
  s.waiters = [1, 2].map(() => ({ resolved: false, resolve: (v) => got.push(v) }));
  s.abortCallWaiters('test');
  assert.equal(got.length, 2);
  for (const v of got) {
    assert.equal(v.autoLeft, true);
    assert.equal(v.autoLeftReason, 'aborted');
  }
  assert.equal(s.waiters.length, 0);
});

test('#555: Hang Up and Cancel go through abortCall, which ends a join in flight', () => {
  assert.match(main, /const PRE_CALL_PHASES = new Set\(\['navigating', 'joining', 'waiting-to-be-admitted'\]\)/);
  assert.match(main, /abortCall\('menu'\)/);
  assert.match(main, /ipcMain\.on\('abort-call', \(\) => abortCall\('panel cancel'\)\)/);
  const fn = main.slice(main.indexOf('function abortCall('), main.indexOf('function abortCall(') + 1600);
  assert.match(fn, /requestCleanLeave\(source\)/, 'a live call leaves the usual way');
  assert.match(fn, /abortCallWaiters/, 'a join in flight releases the agent');
});

test('#555: the panel shows Cancel only while joining', () => {
  assert.match(panelHtml, /id="cancelJoinBtn"/);
  assert.match(panelJs, /api\.send\('abort-call'\)/);
  assert.match(panelCss, /html\.joining button\.cancel-join/);
});

test('#555/#990: Cancel moves into the app window\'s buttons, where .hero-precall is hidden', () => {
  const fn = panelJs.slice(panelJs.indexOf('function setupHostedLayout('));
  const body = fn.slice(0, fn.indexOf('\n}\n'));
  assert.match(body, /getElementById\('cancelJoinBtn'\)/);
  assert.match(body, /buttons\.append\(cancelJoin\)/);
});

test('#555: Leave pressed in the lobby ends the join like Cancel, not a normal leave', () => {
  // The panel shows Leave once the bot is waiting to be admitted. A normal leave
  // there started after-call work, and the lobby watcher then revived the call.
  assert.match(main, /ipcMain\.on\('leave-call-requested', \(\) => \{ if \(!abortCall\('leave-call'\)\) requestCleanLeave\('leave-call'\); \}\)/);
  assert.match(main, /const PRE_CALL_PHASES = new Set\(\['navigating', 'joining', 'waiting-to-be-admitted'\]\)/);
});

test('#555: the MCP explains an aborted join', () => {
  assert.match(mcp, /"aborted":/);
});

// ── #554: nobody left to admit the bot ─────────────────────────────────────

test('#554: the no-host lobby text is a selector, and the lobby bails on it', () => {
  assert.ok(MEET.join.noHostTexts.length > 0);
  for (const t of MEET.join.noHostTexts) assert.equal(t, t.toLowerCase(), 'matched against lowercased body text');
  assert.match(provider, /NO_HOST_BAIL_SECONDS = 60/);
  assert.match(provider, /sendStatus\("Error: couldn't enter call/, 'the Error status clears the room in main');
});

// ── #730: did the bot leave? ───────────────────────────────────────────────

test('#730: only Meet call pages are checked', () => {
  assert.equal(isMeetCallUrl('https://meet.google.com/abc-defg-hij'), true);
  assert.equal(isMeetCallUrl('https://meet.google.com/abc-defg-hij?authuser=1'), true);
  assert.equal(isMeetCallUrl('https://meet.google.com/'), false);
  assert.equal(isMeetCallUrl('https://meet.google.com/landing'), false);
  assert.equal(isMeetCallUrl('https://zoom.us/j/123'), false);
  assert.equal(isMeetCallUrl(null), false);
});

test('#730: the probe is a self-contained expression', () => {
  const src = stillInCallProbe();
  assert.doesNotThrow(() => new Function('return ' + src));
});

const fakeSleep = () => Promise.resolve();

test('#730: out as soon as the probe says so', async () => {
  const seq = [true, true, false];
  assert.equal(await waitUntilLeft({ probe: async () => seq.shift(), sleep: fakeSleep, timeoutMs: 1000 }), 'left');
});

test('#730: still in at the deadline is "stayed"; a blind page is "unknown"', async () => {
  assert.equal(await waitUntilLeft({ probe: async () => true, sleep: fakeSleep, timeoutMs: 0 }), 'stayed');
  assert.equal(await waitUntilLeft({ probe: async () => null, sleep: fakeSleep, timeoutMs: 0 }), 'unknown');
  assert.equal(await waitUntilLeft({ probe: async () => { throw new Error('gone'); }, sleep: fakeSleep, timeoutMs: 0 }), 'unknown');
});

test('#730: the leave is confirmed before after-call work, and escalates', () => {
  assert.match(main, /confirmLeftMeet\(reason\)[\s\S]{0,200}\.finally\(\(\) => beginAfterCallWorkOrTeardown\(reason\)\)/);
  const fn = main.slice(main.indexOf('async function confirmLeftMeet('), main.indexOf('function requestCleanLeave('));
  assert.match(fn, /trigger-leave-call/, 'clicks again');
  assert.match(fn, /loadIdlePage\(/, 'then takes the view off the call');
  assert.match(provider, /markDeliberateLeave\(\);[\s\S]{0,300}dismissBlockingModals\(\)[\s\S]{0,100}this\._clickLeave\(\)/,
    'leave() clears known dialogs before clicking');
});
