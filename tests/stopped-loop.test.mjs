// stopped-loop.test.mjs: an app-started agent that ends its turn mid-call is
// sent back to wait_for_speech (#780).
//
// Scripty, 2026-09-14: an urgent error on a wait_for_speech result, a note to
// her operator as her final message, turn over, two days as a silent tile. The
// Stop hook now asks the app before the turn may end.
//
// Run: node --test tests/stopped-loop.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import http from 'node:http';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { stopDecision, NUDGE_REASON, MAX_CONSECUTIVE_NUDGES } = require(join(root, 'electron-app/stopped-loop.js'));
const integration = require(join(root, 'electron-app/agent-integration.js'));

const live = { callStatus: 'in-call', appSpawned: true, sessionId: 's1', drivingSessionId: 's1', activeWaiters: 0, consecutiveNudges: 0 };

test('the driving app-started agent of a live call is sent back', () => {
  assert.equal(stopDecision(live).block, true);
});

test('out of a call, the agent may stop (after-call work, end of session)', () => {
  for (const callStatus of ['idle', 'left', 'joining', undefined]) {
    assert.equal(stopDecision({ ...live, callStatus }).block, false, String(callStatus));
  }
});

test('a session the person started themselves is never held', () => {
  assert.equal(stopDecision({ ...live, appSpawned: false }).block, false);
});

test('only the session driving this bot is held, not every Claude session on the machine', () => {
  assert.equal(stopDecision({ ...live, sessionId: 'other' }).block, false);
  assert.equal(stopDecision({ ...live, drivingSessionId: null }).block, false);
  assert.equal(stopDecision({ ...live, sessionId: undefined }).block, false);
});

test('an open wait_for_speech means the loop is not stopped', () => {
  assert.equal(stopDecision({ ...live, activeWaiters: 1 }).block, false);
});

test('two nudges in a row at most, then the agent is let go', () => {
  assert.equal(MAX_CONSECUTIVE_NUDGES, 2);
  assert.equal(stopDecision({ ...live, consecutiveNudges: 1 }).block, true);
  const d = stopDecision({ ...live, consecutiveNudges: 2 });
  assert.equal(d.block, false);
  assert.match(d.why, /2 times/);
});

test('the reason says what to do now, where the urgent note goes, and how to leave', () => {
  assert.match(NUDGE_REASON, /Call wait_for_speech now/);
  assert.match(NUDGE_REASON, /send_chat/);
  assert.match(NUDGE_REASON, /leave_call/);
  assert.doesNotMatch(NUDGE_REASON, /\u2014/, 'no em-dashes');
});

// The server's half, on a bare LocalServer: the counter and its reset.
test('LocalServer counts nudges and lets go after the cap; a wait_for_speech resets it', () => {
  require(join(root, 'electron-app/local-server.js'));
  const srv = new globalThis.LocalServer({ port: 0 });
  assert.equal(srv.stopNudges, 0);
  assert.equal(srv.drivingSessionId, null);
  srv.callStatus = 'in-call';
  // A headless agent: its own stream is the activity source, and the hook's
  // bind is ignored for the feed. The driving session must still be recorded.
  srv.useStreamAgentSource();
  srv.setAgentSession({ sessionId: 's1', transcriptPath: '/tmp/s1.jsonl' });
  assert.equal(srv.drivingSessionId, 's1');
  const ask = () => srv.agentStopDecision({ sessionId: 's1', appSpawned: true });
  assert.equal(ask().block, true);
  assert.equal(ask().block, true);
  assert.deepEqual(ask(), { block: false });
  assert.ok(srv.loopStoppedAt, 'the stop for good is recorded');
  // The wait_for_speech handler zeroes the counter; pin that it does.
  const src = readFileSync(join(root, 'electron-app/local-server.js'), 'utf8');
  assert.match(src, /this\.lastWaitForSpeechAt = Date\.now\(\);\n\s*\/\/ #780[^\n]*\n\s*this\.stopNudges = 0;/);
  srv.stopNudges = 0;
  assert.equal(ask().block, true);
});

test('setAgentSession records the driving session even for a stream (headless) agent', () => {
  const src = readFileSync(join(root, 'electron-app/local-server.js'), 'utf8');
  const body = src.slice(src.indexOf('  setAgentSession({ sessionId, transcriptPath } = {}) {'));
  const record = body.indexOf('this.drivingSessionId = sessionId');
  const streamGuard = body.indexOf("this._agentSource.kind === 'stream'");
  assert.ok(record > 0 && record < streamGuard, 'recorded before the stream-agent early return');
});

test('the Stop hook is installed alongside the others', () => {
  const src = readFileSync(join(root, 'electron-app/agent-integration.js'), 'utf8');
  assert.match(src, /settings\.hooks\.Stop\.push\(\{\s*hooks: \[\{ type: 'command', command: desiredCmd \}\]/);
});

test('the join-call skill says never to end the turn mid-call', () => {
  const skill = readFileSync(join(root, 'mcp-server/join-call-skill.md'), 'utf8');
  assert.match(skill, /Never end your turn while the call is live/);
  assert.match(skill, /send_chat/);
});

// The hook itself, run as Claude Code runs it: JSON on stdin, decision on stdout.
function runHook(input, { port, env = {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'stopped-loop-'));
  const home = join(dir, 'home');
  mkdirSync(home);
  const hookPath = join(dir, 'hook.cjs');
  writeFileSync(hookPath, integration.agentHookContent(7865));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [hookPath], {
      env: { PATH: process.env.PATH, HOME: home, VIBECONF_LOCAL_PORT: String(port), ...env },
    });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.on('exit', (code) => resolve({ code, out }));
    child.stdin.end(JSON.stringify(input));
  });
}

function fakeServer(reply) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      seen.push({ path: req.url, body: JSON.parse(b || '{}') });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port })));
}

test('hook: a block from the app becomes a Stop-hook block decision', async () => {
  const { server, seen, port } = await fakeServer({ block: true, reason: 'go back' });
  const { code, out } = await runHook({ hook_event_name: 'Stop', session_id: 's1' }, { port });
  server.close();
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out), { decision: 'block', reason: 'go back' });
  assert.equal(seen[0].path, '/api/agent-stop');
  assert.deepEqual(seen[0].body, { sessionId: 's1', appSpawned: true });
});

test('hook: a let-through writes nothing, so the agent stops as before', async () => {
  const { server, port } = await fakeServer({ block: false });
  const { code, out } = await runHook({ hook_event_name: 'Stop', session_id: 's1' }, { port });
  server.close();
  assert.equal(code, 0);
  assert.equal(out, '');
});

test('hook: no app listening fails open', async () => {
  const { server, port } = await fakeServer({});
  await new Promise((r) => server.close(r));
  const { code, out } = await runHook({ hook_event_name: 'Stop', session_id: 's1' }, { port });
  assert.equal(code, 0);
  assert.equal(out, '');
});
