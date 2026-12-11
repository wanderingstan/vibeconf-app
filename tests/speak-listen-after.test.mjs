// speak-listen-after.test.mjs — #974: speak keeps listening by default.
//
// The point of listen_after is that an agent which ONLY ever calls speak still
// holds a conversation: speak says its line, then blocks exactly as
// wait_for_speech would and hands back what was said next. Non-Claude agents
// most often dropped out of calls by answering once and never listening again.
//
// This drives the REAL MCP server (mcp-server/server.js, over stdio, through
// the MCP SDK client) against a REAL LocalServer on a random port, and feeds
// it a caption turn the way the panel's "Simulate speech" box does. No Meet,
// no Electron. What it pins:
//   1. speak with no listen_after returns the line AND the next human turn.
//   2. Those turns are consumed: a wait_for_speech right after does not see
//      them again (the agent is told not to call it, and this is why).
//   3. listen_after: false returns at once, and the turn is still there for
//      the next wait_for_speech: opting out loses nothing.
//
// Run: node --test tests/speak-listen-after.test.mjs

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_DIR = path.join(ROOT, 'mcp-server');
const SDK = path.join(MCP_DIR, 'node_modules', '@modelcontextprotocol', 'sdk');

require('../electron-app/local-server.js');
const LocalServer = globalThis.LocalServer;

const ROOM = 'listen-after-room';
const BOT = 'Jimmy';

let local;
let client;
let spoken;

before(async () => {
  assert.ok(fs.existsSync(SDK),
    'mcp-server dependencies are not installed: run `npm ci` in mcp-server/ (CI does this before the unit suite)');
  const { Client } = await import(path.join(SDK, 'dist/esm/client/index.js'));
  const { StdioClientTransport } = await import(path.join(SDK, 'dist/esm/client/stdio.js'));

  spoken = [];
  local = new LocalServer({
    port: 0,
    onBotSpeech: (text) => spoken.push(text),
    getPref: (k) => ({
      defaultSilenceSeconds: 0.05,
      defaultMaxWaitForSpeechSec: 55,
      probeFiring: false,
    })[k],
  });
  await local.start();
  local.setRoom(ROOM);
  local.callStatus = 'in-call';
  local.mode = 'active';

  client = new Client({ name: 'listen-after-test', version: '0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.join(MCP_DIR, 'server.js')],
    cwd: MCP_DIR,
    env: {
      ...process.env,
      VIBECONF_BASE_URL: `http://127.0.0.1:${local.port}`,
      VIBECONF_ROOM_ID: ROOM,
      VIBECONF_BOT_NAME: BOT,
    },
    stderr: 'ignore',
  }));
});

after(async () => {
  try { await client?.close(); } catch { /* already gone */ }
  try { local?.server?.close(); } catch { /* not started */ }
});

const textOf = (res) => res.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Someone says something a beat after the bot does, the way a reply follows.
function replyAfter(ms, text, speaker = 'Stan') {
  return sleep(ms).then(() => {
    const r = local.injectSimulatedTurn({ text, speaker });
    assert.ok(r.ok, `inject failed: ${r.error}`);
  });
}

test('speak listens by default and returns the next human turn', async () => {
  const [res] = await Promise.all([
    client.callTool({ name: 'speak', arguments: { text: 'Hi, Jimmy here.', urgency: 0.4 } }),
    replyAfter(400, 'Great, what is the build status?'),
  ]);
  const out = textOf(res);
  assert.match(out, /Speaking: "Hi, Jimmy here\."/, 'still reports what it said');
  assert.match(out, /Then listened \(listen_after\)/, 'marks that it listened');
  assert.match(out, /\[Stan\]: Great, what is the build status\?/, 'returns the reply');
  assert.match(out, /Do NOT call wait_for_speech first/, 'tells the agent not to re-listen');
  assert.ok(spoken.includes('Hi, Jimmy here.'), 'the line actually went to TTS');
});

test('the turns speak returned are consumed: wait_for_speech does not see them again', async () => {
  const res = await client.callTool({ name: 'wait_for_speech', arguments: { timeout_seconds: 1 } });
  const out = textOf(res);
  assert.doesNotMatch(out, /build status/, 'must not replay the turn speak already returned');
  assert.match(out, /No one spoke/);
});

test('listen_after: false returns at once, and the next turn waits for wait_for_speech', async () => {
  const t0 = Date.now();
  const res = await client.callTool({
    name: 'speak',
    arguments: { text: 'Sure, checking now.', urgency: 0.4, listen_after: false },
  });
  const out = textOf(res);
  assert.ok(Date.now() - t0 < 5000, 'did not block on a listen');
  assert.match(out, /Speaking: "Sure, checking now\."/);
  assert.doesNotMatch(out, /Then listened/);
  assert.match(out, /Call wait_for_speech as soon as you are done/);

  const [heard] = await Promise.all([
    client.callTool({ name: 'wait_for_speech', arguments: { timeout_seconds: 10 } }),
    replyAfter(300, 'Thanks, take your time.'),
  ]);
  assert.match(textOf(heard), /\[Stan\]: Thanks, take your time\./);
});
