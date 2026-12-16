// agent-health.test.mjs: notice a signed-out agent, show it, and don't join
// calls it can't drive (#966, #556, #706).
//
// Run: node --test tests/agent-health.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const {
  classifyAgentOutput, classifyEarlyExit, agentJoinBlock, parseProbeResult, EARLY_EXIT_MS,
} = require(join(root, 'electron-app/agent-health.js'));
const main = readFileSync(join(root, 'electron-app/main.js'), 'utf8');
const spawnSrc = readFileSync(join(root, 'electron-app/agent-spawn.js'), 'utf8');

// Verbatim from the incidents.
const SCRIPTY_556 = '❯ /join-call dcw-goqf-ypa Scripty\n● Login expired · Please run /login\n✻ Brewed for 0s';
const BRAIN_706 = '🗣 Not logged in · Please run /login\n🗣 [agent exited with code 1]';
const JIMMY_749 = '● Remote Control disconnected — /login\n● Please run /login · API Error: 401 OAuth access token has expired.\n  Re-authenticate to continue.';
// `claude -p ... --output-format json` with no credentials (CLI 2.1.346).
const PROBE_SIGNED_OUT = '{"type":"result","subtype":"success","is_error":true,"api_error":"no_credential","result":"Not logged in · Please run /login"}';
const PROBE_OK = '{"type":"result","subtype":"success","is_error":false,"result":"OK","total_cost_usd":0.0003}';

test('names the auth failures seen live', () => {
  assert.equal(classifyAgentOutput(SCRIPTY_556).cause, 'expired');
  assert.equal(classifyAgentOutput(BRAIN_706).cause, 'signed-out');
  // "Please run /login" comes first in that capture, but the 401 is the cause.
  const j = classifyAgentOutput(JIMMY_749);
  assert.equal(j.cause, 'expired');
  assert.match(j.line, /login/i);
  assert.equal(classifyAgentOutput('All good, listening.'), null);
  assert.equal(classifyAgentOutput(''), null);
});

test('early exit: auth text names the cause, a bare non-zero exit is a launch failure', () => {
  const a = classifyEarlyExit({ code: 1, ranMs: 900, tail: BRAIN_706, botName: 'Jimmy' });
  assert.equal(a.cause, 'signed-out');
  assert.match(a.message, /^Jimmy can't think: Claude Code is signed out/);
  const b = classifyEarlyExit({ code: 2, ranMs: 1500, tail: 'something else' });
  assert.equal(b.cause, 'launch-failed');
  assert.match(b.message, /exit 2/);
  const c = classifyEarlyExit({ error: { code: 'ENOENT' }, ranMs: 5 });
  assert.equal(c.cause, 'launch-failed');
  assert.match(c.message, /ENOENT/);
});

test('early exit: a long call that ends cleanly is not a failure, whatever it last said', () => {
  assert.equal(classifyEarlyExit({ code: 0, ranMs: EARLY_EXIT_MS + 60_000, tail: 'I told them to run /login. Please run /login later.' }), null);
  assert.equal(classifyEarlyExit({ code: 0, ranMs: 1000, tail: 'fine' }), null);
  // ...but a token that expires mid-call ends the run non-zero with a 401.
  assert.equal(classifyEarlyExit({ code: 1, ranMs: EARLY_EXIT_MS * 10, tail: 'API Error: 401 OAuth access token has expired' }).cause, 'expired');
});

test('the join gate blocks only on an explicit false, and never an agent asking', () => {
  assert.equal(agentJoinBlock({ authed: null }), null, 'unknown must never block');
  assert.equal(agentJoinBlock({ authed: true }), null);
  assert.equal(agentJoinBlock({ authed: false, viaAgent: true }), null, 'the caller IS the agent');
  assert.equal(agentJoinBlock({ authed: false, managed: false }), null, 'not our agent, not our call');
  const b = agentJoinBlock({ authed: false, botName: 'Jimmy' });
  assert.equal(b.reason, 'agent-signed-out');
  assert.match(b.message, /Jimmy is not joining calls/);
  assert.equal(agentJoinBlock({ authed: false, cause: 'expired' }).reason, 'agent-expired');
});

test('probe verdicts: ok, signed out, and "could not tell" for anything else', () => {
  assert.deepEqual(parseProbeResult({ stdout: PROBE_OK, code: 0 }), { authed: true });
  const out = parseProbeResult({ stdout: PROBE_SIGNED_OUT, code: 1 });
  assert.equal(out.authed, false);
  assert.equal(out.cause, 'signed-out');
  assert.equal(out.line, 'Not logged in · Please run /login', 'quotes the message, not the JSON around it');
  assert.equal(parseProbeResult({ stdout: '', stderr: 'error: unknown option --no-session-persistence', code: 1 }).authed, null,
    'an older CLI that rejects a flag is unknown, not signed out');
  assert.equal(parseProbeResult({ stdout: '', timedOut: true }).authed, null);
  assert.equal(parseProbeResult({ stdout: '{"type":"result","is_error":true,"result":"Overloaded"}', code: 1 }).authed, null);
});

test('no copy in this change uses an em-dash', () => {
  const src = readFileSync(join(root, 'electron-app/agent-health.js'), 'utf8');
  const strings = src.match(/(['`"])(?:(?!\1).)*\1/g) || [];
  for (const s of strings) assert.ok(!s.includes('—'), 'em-dash in ' + s);
});

// ── wiring ──────────────────────────────────────────────────────────────────

const fn = (name) => {
  const i = main.indexOf(`function ${name}(`);
  assert.ok(i > -1, `${name} exists`);
  return main.slice(i, main.indexOf('\n}\n', i));
};

test('one good session long ago no longer proves sign-in forever (#749)', () => {
  const refresh = fn('refreshClaudeAuth');
  assert.ok(!/if \(claudeReady\)/.test(refresh), 'the persisted claudeReady flag must not short-circuit the check');
  assert.ok(refresh.includes('CLAUDE_PROVEN_FRESH_MS'), 'proof decays');
  assert.ok(refresh.includes('HARD_AUTH_METHODS') && refresh.includes("runAgentHealthProbe('recheck')"),
    'a probe/agent-output false is re-checked by the probe, not overruled by auth status');
});

test('the SessionStart hook is not proof of sign-in', () => {
  const mark = fn('markClaudeReady');
  assert.match(mark, /source !== 'session-hook'/);
});

test('a live wait_for_speech keeps proof fresh', () => {
  const poll = fn('pollAgentLiveness');
  assert.match(poll, /localServer\.waiters/);
  assert.match(poll, /claudeProvenAt = Date\.now\(\)/);
});

test('signing out is announced once, on the transition', () => {
  const set = fn('setClaudeAuthState');
  assert.match(set, /authed === false && prev\.authed !== false\) notifyAgentSignedOut/);
  assert.match(set, /clearBroadcastError\(AGENT_UNAVAILABLE_ERROR_KEY\)/);
});

test('the headless exit is classified and reported (#706), but not our own SIGTERM', () => {
  assert.match(spawnSrc, /onExit\(\{ code, signal, tail, ranMs/);
  const i = main.indexOf('onExit: ({ code, signal, error, tail, ranMs })');
  assert.ok(i > -1);
  const body = main.slice(i, i + 1500);
  assert.match(body, /if \(!signal\)/);
  assert.match(body, /classifyEarlyExit/);
  assert.match(body, /reportAgentUnavailable\(verdict/);
});

test('joins the app starts itself are gated; MCP joins are not', () => {
  const cal = fn('performScheduledCalendarJoin');
  assert.ok(cal.indexOf('agentJoinBlockNow()') > -1 && cal.indexOf('agentJoinBlockNow()') < cal.indexOf('Auto-joining calendar event'),
    'checked before the calendar join');
  assert.match(main, /const agentBlock = agentJoinBlockNow\(\);\n  if \(agentBlock\) return \{ answer: false/);
  assert.match(main, /ipcMain\.on\('join-meet', \(_event, meetUrl, opts\) => \{\n    if \(refuseJoinIfAgentCantRun/);
  assert.match(main, /ipcMain\.on\('join-detected-meet'[^\n]*\n    if \(refuseJoinIfAgentCantRun/);
  const create = fn('createAndJoinMeet');
  assert.ok(create.indexOf('agentJoinBlockNow') < create.indexOf("websiteRequest('/api/meet/create'"),
    'refuse before minting a room');
  assert.match(create, /if \(spawnAgent\)/, 'an agent starting its own call is never refused');
});

test('heartbeat and calendar pre-flight run the probe (#556)', () => {
  assert.match(main, /runAgentHealthProbe\('heartbeat'\)/);
  assert.match(main, /prefValue\('agentHealthCheckHours'\)/);
  const sched = fn('scheduleCalendarJoin');
  assert.match(sched, /runAgentHealthProbe\('calendar pre-flight'\)/);
});
