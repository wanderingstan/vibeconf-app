// idle-end-of-call-write.test.mjs — a write that only winds a call down must
// not adopt a room on an idle app.
//
// Seen 2026-12-15 on the Linux test box: with after-call work off, leave_call
// cleared the room, then end_session (whose description calls it "harmless at
// any other time") POSTed to /api/sync/<room>. Every write to an idle app
// adopted the room: 'navigating', a new call id, no join behind it. The next
// real join was answered alreadyInCall and did nothing. #778 stopped reads
// from adopting; this covers leave, end-session and stop-sharing writes.
//
// Run: node --test tests/   (or `pnpm test:unit`)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../electron-app/local-server.js');
const LocalServer = globalThis.LocalServer;

const ROOM = 'abc-defg-hij';
// What the MCP's botSyncPayload wraps every write in.
const envelope = (extra) => ({ sender: 'Nightly', role: 'bot', ownerName: 'Nightly', versions: { mcp: 'x' }, ...extra });

// The bot's handler behind a throwaway server; start() would write a real token file.
async function withBot(fn) {
  const prev = process.env.VIBECONF_REQUIRE_TOKEN;
  process.env.VIBECONF_REQUIRE_TOKEN = '0';
  const calls = { endSession: 0, stopSharing: 0, leave: 0 };
  const bot = new LocalServer({
    port: 0,
    onEndSession: () => { calls.endSession++; },
    onStopSharing: () => { calls.stopSharing++; },
    onLeaveCall: () => { calls.leave++; },
  });
  const server = http.createServer((req, res) => bot._handleRequest(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const post = async (body, room = ROOM) => {
    const res = await fetch(`http://127.0.0.1:${port}/api/sync/${room}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  try { await fn(bot, post, calls); }
  finally {
    await new Promise((r) => server.close(r));
    if (prev === undefined) delete process.env.VIBECONF_REQUIRE_TOKEN; else process.env.VIBECONF_REQUIRE_TOKEN = prev;
  }
}

test('end_session on an idle app adopts nothing and says there was nothing to end', async () => {
  await withBot(async (bot, post, calls) => {
    const r = await post(envelope({ meta: { action: 'end-session' } }));
    assert.equal(r.status, 200);
    assert.equal(r.json.success, true);
    assert.deepEqual(r.json.results.endSession, { ok: true, wasActive: false },
      'the shape end_session reads, so it answers "No after-call work was running"');
    assert.equal(bot.roomId, null, 'no room adopted');
    assert.equal(bot.callStatus, 'idle', 'no phantom navigating');
    assert.equal(calls.endSession, 0);
  });
});

test('leave and stop-sharing on an idle app adopt nothing either', async () => {
  await withBot(async (bot, post, calls) => {
    for (const action of ['leave', 'stop-sharing']) {
      const r = await post(envelope({ meta: { action } }));
      assert.equal(r.status, 200, action);
      assert.equal(r.json.success, true, action);
      assert.equal(r.json.notInCall, true, action);
      assert.equal(bot.roomId, null, `${action}: no room adopted`);
      assert.equal(bot.callStatus, 'idle', `${action}: still idle`);
    }
    assert.equal(calls.leave, 0);
    assert.equal(calls.stopSharing, 0);
  });
});

test('a whiteboard write on an idle app still adopts the room, as before', async () => {
  await withBot(async (bot, post) => {
    const r = await post(envelope({ whiteboard: { content: '# hello' } }));
    assert.equal(r.status, 200);
    assert.equal(bot.roomId, ROOM);
    assert.equal(bot.whiteboard.content, '# hello', 'the body read for the check was handed on intact');
  });
});

test('an end-of-call action carrying anything else is not treated as end-of-call only', () => {
  const only = LocalServer._isEndOfCallOnly;
  assert.equal(only(envelope({ meta: { action: 'end-session' } })), true);
  assert.equal(only(envelope({ meta: { action: 'leave' } })), true);
  assert.equal(only(envelope({ meta: { action: 'leave' }, transcript: [{ text: 'bye' }] })), false);
  assert.equal(only(envelope({ meta: { action: 'join' } })), false);
  assert.equal(only(envelope({})), false);
  assert.equal(only(null), false);
});

test('in a call, leave still reaches the app', async () => {
  await withBot(async (bot, post, calls) => {
    bot.setRoom(ROOM);
    bot.setCallStatus('in-call');
    const r = await post(envelope({ meta: { action: 'leave' } }));
    assert.equal(r.status, 200);
    assert.equal(r.json.success, true);
    assert.equal(r.json.notInCall, undefined, 'a real leave, not the idle answer');
    assert.equal(calls.leave, 1);
  });
});
