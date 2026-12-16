// no-agent-leave.test.mjs: a bot whose agent never attached (expired sign-in,
// failed launch) leaves the call instead of sitting in it for 25 minutes (#749).
//
// Run: node --test tests/no-agent-leave.test.mjs

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
require('../electron-app/local-server.js');
const LocalServer = globalThis.LocalServer;
const { noAgentLeaveDue } = require('../electron-app/agent-liveness.js');
const { PREFERENCES } = require('../electron-app/preferences-schema.js');
const main = readFileSync(new URL('../electron-app/main.js', import.meta.url), 'utf8');

// ── the decision ────────────────────────────────────────────────────────────

test('never attached, past the grace: leave', () => {
  const d = noAgentLeaveDue({ expectAgent: true, attached: false, inCallMs: 181_000, neverSeconds: 180 });
  assert.equal(d.why, 'no-agent');
  assert.equal(noAgentLeaveDue({ expectAgent: true, attached: false, inCallMs: 60_000, neverSeconds: 180 }), null, 'a slow start is fine');
});

test('nobody was meant to drive it: never leave (test fleets, MCP joins)', () => {
  assert.equal(noAgentLeaveDue({ expectAgent: false, attached: false, inCallMs: 3_600_000, neverSeconds: 180 }), null);
});

test('0 turns it off', () => {
  assert.equal(noAgentLeaveDue({ expectAgent: true, attached: false, inCallMs: 3_600_000, neverSeconds: 0 }), null);
});

test('an agent that was here and dropped its socket gets the longer grace', () => {
  const base = { expectAgent: true, attached: true, socketLost: true, waiters: 0, neverSeconds: 180, goneMinutes: 5 };
  assert.equal(noAgentLeaveDue({ ...base, socketLostForMs: 4 * 60_000 }), null);
  assert.equal(noAgentLeaveDue({ ...base, socketLostForMs: 5 * 60_000 }).why, 'agent-gone');
  assert.equal(noAgentLeaveDue({ ...base, socketLostForMs: 60 * 60_000, waiters: 1 }), null, 'back and listening');
});

test('a merely quiet agent never triggers it (could be a permission prompt, #955)', () => {
  assert.equal(noAgentLeaveDue({ expectAgent: true, attached: true, socketLost: false, inCallMs: 3_600_000, neverSeconds: 180, goneMinutes: 5 }), null);
});

test('defaults: 3 minutes to attach, 5 minutes to come back', () => {
  assert.equal(PREFERENCES.noAgentLeaveSeconds.default, 180);
  assert.equal(PREFERENCES.agentGoneLeaveMinutes.default, 5);
  for (const k of ['noAgentLeaveSeconds', 'agentGoneLeaveMinutes']) {
    assert.ok(!PREFERENCES[k].description.includes('—'), 'no em-dash in ' + k);
  }
});

// ── the local server ────────────────────────────────────────────────────────

const built = [];
after(() => {
  for (const s of built) {
    try { s.setCallStatus('call-complete'); } catch { /* torn down */ }
    clearInterval(s._aloneWatchdog);
    clearInterval(s._noAgentWatchdog);
    clearTimeout(s._autoLeaveTimer);
  }
});
const settle = (ms) => new Promise((r) => setTimeout(r, ms));

function server({ expect = true, prefs = {} } = {}) {
  const chat = [];
  const s = new LocalServer({
    port: 0,
    onLeaveCall: () => { s._leaves = (s._leaves || 0) + 1; },
    onSendChat: async (t) => { chat.push(t); return { ok: true }; },
    getPref: (k) => ({ noAgentLeaveSeconds: 0.2, botAloneLimitMinutes: 0, ...prefs })[k],
  });
  s.noAgentTickMs = 50;
  s.setRoom('nsh-qynm-gps');
  if (expect) s.expectAgentForCall();
  s.setCallStatus('in-call');
  s.setParticipants([{ name: 'Jimmy', isSelf: true }, { name: 'Christina' }]);
  s._chat = chat;
  built.push(s);
  return s;
}

test('Jimmy, 2026-09-11: launched an agent, it never listened, the bot leaves and says so in chat', async () => {
  const s = server();
  await settle(600);
  assert.equal(s._leaves, 1);
  assert.equal(s._chat.length, 1);
  assert.match(s._chat[0], /technical problem with my agent/);
  assert.ok(!/sign|login|token|crash/i.test(s._chat[0]), 'no operational detail in front of the room (#780)');
});

test('an agent that called wait_for_speech this call keeps the bot in', async () => {
  const s = server();
  s.lastWaitForSpeechAt = Date.now() + 1;   // attached after the agent was expected
  await settle(600);
  assert.equal(s._leaves, undefined);
});

test("last call's wait_for_speech does not count for this one", async () => {
  const s = new LocalServer({ port: 0, onLeaveCall: () => { s._leaves = (s._leaves || 0) + 1; }, onSendChat: async () => ({ ok: true }), getPref: (k) => ({ noAgentLeaveSeconds: 0.2, botAloneLimitMinutes: 0 })[k] });
  built.push(s);
  s.noAgentTickMs = 50;
  s.lastWaitForSpeechAt = Date.now() - 60_000;
  s.setRoom('abc-defg-hij');
  s.expectAgentForCall();
  s.setCallStatus('in-call');
  s.setParticipants([{ name: 'Jimmy', isSelf: true }, { name: 'Stan' }]);
  await settle(600);
  assert.equal(s._leaves, 1);
});

test('no agent launched for the call: the bot stays', async () => {
  const s = server({ expect: false });
  await settle(600);
  assert.equal(s._leaves, undefined);
});

test('main arms it only once an agent is really launched', () => {
  const i = main.indexOf('async function launchClaudeTerminal(');
  const body = main.slice(i, main.indexOf('\n}\n', i));
  const arm = body.indexOf('localServer.expectAgentForCall()');
  assert.ok(arm > -1);
  assert.ok(body.indexOf("no-agent-terminal") < arm, 'after the test-fleet opt-out');
  assert.ok(body.indexOf('if (!appLaunchesAgent())') < arm, 'after the not-our-agent return');
  assert.ok(body.indexOf('promptInstallClaude(); return;') < arm, 'after the not-installed return');
});
