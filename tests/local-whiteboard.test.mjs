// local-whiteboard.test.mjs: a bot that is not signed in to the website still
// shows a whiteboard in its calls (#976). The website only hosts rooms a
// signed-in app registered, so the app draws the board itself and the share
// window loads that.
//
// Run: node --test tests/local-whiteboard.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callSummary } from '../mcp-server/participants.js';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const main = readFileSync(join(root, 'electron-app/main.js'), 'utf8');
const mcp = readFileSync(join(root, 'mcp-server/server.js'), 'utf8');
const syncSrc = readFileSync(join(root, 'electron-app/sync-client.js'), 'utf8');

// A free port picked now. Never 0: LocalServer reads 0 as "the default", and
// the default is a real bot's port (7865) on a machine running the app.
async function freePort() {
  const net = await import('node:net');
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

async function startServer() {
  require(join(root, 'electron-app/local-server.js'));
  const port = await freePort();
  const srv = new globalThis.LocalServer({ port });
  await srv.start();
  assert.equal(srv.server.address().port, port);
  return { srv, port };
}

test('the board is served under its token, with no other credential', async (t) => {
  const { srv, port } = await startServer();
  t.after(() => srv.stop && srv.stop());
  assert.match(srv.localBoardToken, /^[a-f0-9]{32}$/);
  const base = `http://127.0.0.1:${port}/board/${srv.localBoardToken}/`;

  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<div class="whiteboard-content" id="content">/);
  for (const f of ['board.js', 'vendor/marked.umd.js', 'vendor/purify.min.js']) {
    const r = await fetch(base + f);
    assert.equal(r.status, 200, f);
    assert.match(r.headers.get('content-type'), /javascript/);
  }

  srv.whiteboard = { content: '# Plan\n\n- one', version: 3, lastEditor: 'Scripty' };
  srv.whiteboardCss = 'background: #fff;';
  const state = await (await fetch(base + 'state')).json();
  assert.deepEqual(state, { content: '# Plan\n\n- one', version: 3, lastEditor: 'Scripty', css: 'background: #fff;' });
});

test('a wrong token, or a file outside the list, is a 404', async (t) => {
  const { srv, port } = await startServer();
  t.after(() => srv.stop && srv.stop());
  const wrong = 'f'.repeat(32);
  assert.equal((await fetch(`http://127.0.0.1:${port}/board/${wrong}/state`)).status, 404);
  const base = `http://127.0.0.1:${port}/board/${srv.localBoardToken}/`;
  for (const f of ['../local-server.js', 'vendor/LICENSE-marked.md', 'panel.js', '%2e%2e/main.js']) {
    assert.equal((await fetch(base + f)).status, 404, f);
  }
});

test('the room is local only when main says the website refused it', () => {
  require(join(root, 'electron-app/local-server.js'));
  const srv = new globalThis.LocalServer({ port: 0 });
  srv.roomId = 'abc-defg-hij';
  assert.equal(srv.isLocalBoard(), false, 'the website board is the default, as before');
  srv.localBoardRoom = 'abc-defg-hij';
  assert.equal(srv.isLocalBoard(), true);
  srv.roomId = 'other-room';
  assert.equal(srv.isLocalBoard(), false, 'only for the room it was set for');
});

test('status drops the website links and gives the local board instead', () => {
  const src = readFileSync(join(root, 'electron-app/local-server.js'), 'utf8');
  assert.match(src, /roomUrl: this\.roomId && !this\.isLocalBoard\(\)/);
  assert.match(src, /whiteboardUrl: this\.roomId && !this\.isLocalBoard\(\)/);
  assert.match(src, /localBoardUrl: this\.isLocalBoard\(\) \? this\.localBoardUrl\(\) : null/);
  // The agent is told there is no link, and the share is how people see it.
  // (get_room_info's call summary, mcp-server/participants.js; the local
  // address itself is never printed.)
  const summary = callSummary({ roomId: 'r', data: { status: { localBoardUrl: 'http://127.0.0.1:7865/board/r' } } });
  assert.match(summary, /there is no link to share/);
  assert.doesNotMatch(summary, /127\.0\.0\.1/);
  // And update_whiteboard's "is the share on this board?" check knows the page.
  assert.match(mcp, /\[status\.whiteboardUrl, status\.roomUrl, status\.localBoardUrl\]/);
});

test('the website refusing the room (401) is what switches it', () => {
  const ensure = syncSrc.slice(syncSrc.indexOf('async ensureRoom()'));
  assert.match(ensure, /resp\.status === 401\)[\s\S]{0,300}this\._reportHosted\(false\)/);
  assert.match(ensure, /Room created:[\s\S]{0,80}this\._reportHosted\(true\)/);
  assert.match(ensure, /Room already exists:[\s\S]{0,80}this\._reportHosted\(true\)/);
  assert.match(main, /onRoomHosted: \(roomId, hosted\) =>/);
});

test('every share of the board loads boardCaptureUrl, and writes skip the website', () => {
  assert.match(main, /ipcMain\.on\('start-whiteboard-share', \(_event, \{ meetCode \}\) => \{\n\s*const roomUrl = boardCaptureUrl\(meetCode\);/);
  assert.match(main, /ipcMain\.handle\('share-whiteboard', async \(_event, \{ meetCode \}\) => \{\n\s*const roomUrl = boardCaptureUrl\(meetCode\);/);
  const upd = main.slice(main.indexOf('onWhiteboardUpdate: async (content, sender) => {'));
  assert.match(upd.slice(0, 3000), /const roomUrl = boardCaptureUrl\(roomId\);/);
  assert.match(upd.slice(0, 3000), /if \(!isBoardUrl\(currentUrl\)\)/);
  assert.match(upd.slice(0, 3000), /if \(localServer\.isLocalBoard\(\)\) return \{ delivered: true, local: true \};/);
  // No link to post to chat, nothing to announce to the website.
  assert.match(main, /if \(!whiteboardLinkPostedForCall && !localServer\.isLocalBoard\(\)\)/);
  assert.match(main, /if \(localServer\.isLocalBoard\(\)\) return; \/\/ #976/);
});

test('the page draws like the website: same sanitizer settings, mermaid pinned by hash', () => {
  const js = readFileSync(join(root, 'electron-app/renderer/board/board.js'), 'utf8');
  assert.match(js, /ADD_TAGS: \['div', 'iframe', 'video', 'source', 'style'\]/);
  assert.match(js, /MERMAID_URL = 'https:\/\/cdn\.jsdelivr\.net\/npm\/mermaid@11\.12\.3\/dist\/mermaid\.min\.js'/);
  assert.match(js, /MERMAID_SRI = 'sha384-[A-Za-z0-9+/=]{64}'/);
  assert.match(js, /s\.integrity = MERMAID_SRI/);
  const html = readFileSync(join(root, 'electron-app/renderer/board/board.html'), 'utf8');
  assert.match(html, /script-src 'self' https:\/\/cdn\.jsdelivr\.net;/);
});

test('onboarding no longer says the whiteboard needs sign-in', () => {
  const html = readFileSync(join(root, 'electron-app/renderer/onboarding.html'), 'utf8');
  const js = readFileSync(join(root, 'electron-app/renderer/onboarding.js'), 'utf8');
  assert.doesNotMatch(html + js, /whiteboard is disabled|won't be able to present a whiteboard/);
  // Said once, in the sign-in card (onboarding.js), not again in the page text.
  assert.match(js, /The bot still shows a whiteboard in its calls/);
});
