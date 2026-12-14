// local-server-extra-routes-auth.test.mjs: the token gate covers main.js's
// extraRoutes too (#907), and a bot asking another bot to focus sends the token
// and says so when it is refused (#908).
//
// #907: extraRoutes used to run BEFORE the bearer check, so
// /api/adopt-session-as-bot and /api/realtime/* took a cross-site text/plain
// POST from any web page, no token and no preflight. Now only the routes
// isOpenRoute names skip the gate.
//
// A live server rather than source assertions: the bug was the ORDER of two
// blocks, which a regex reads poorly. HOME points at a temp dir so the token
// file this writes never lands in the real ~/.vibeconferencing.
//
// Run: node --test tests/local-server-extra-routes-auth.test.mjs

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

// Before local-server.js loads: it resolves the token dir from os.homedir().
process.env.HOME = mkdtempSync(join(tmpdir(), 'vibeconf-auth-home-'));
delete process.env.VIBECONF_REQUIRE_TOKEN;

require('../electron-app/local-server.js');
const LocalServer = globalThis.LocalServer;
const { botAuthHeaders } = require('../electron-app/local-token.js');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// Stands in for main.js's extraRoutes: answers the routes it has, records hits.
const hits = [];
const EXTRA = ['/api/adopt-session-as-bot', '/api/realtime/hold', '/api/realtime/brief', '/claude-ready', '/docs', '/docs/openapi.yaml'];
async function extraRoutes(req, res) {
  const p = new URL(req.url, 'http://127.0.0.1').pathname;
  if (!EXTRA.includes(p)) return false;
  hits.push(`${req.method} ${p}`);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
  return true;
}

let server, port, base, focusCount = 0;

before(async () => {
  port = await freePort();
  server = new LocalServer({ port, extraRoutes, onFocusRequest: () => { focusCount++; } });
  await server.start();
  port = server.port;
  base = `http://127.0.0.1:${port}`;
});

after(() => { server.stop(); });

// What a web page can send without a preflight: a "simple" POST, text/plain.
const crossSite = (path) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });

test('the formerly open extraRoutes answer 401 without the token, and never run', async () => {
  for (const p of ['/api/adopt-session-as-bot', '/api/realtime/hold', '/api/realtime/brief']) {
    hits.length = 0;
    const r = await crossSite(p);
    assert.equal(r.status, 401, `${p} must be behind the gate`);
    assert.deepEqual(await r.json(), { success: false, error: 'unauthorized' });
    assert.deepEqual(hits, [], `${p}'s handler must not run on an unauthenticated request`);
  }
});

test('a wrong token is still a 401 on an extraRoute', async () => {
  const r = await fetch(base + '/api/adopt-session-as-bot', {
    method: 'POST', headers: { Authorization: 'Bearer nope', 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(r.status, 401);
});

test('with the token but not JSON, an extraRoute POST is a 415', async () => {
  hits.length = 0;
  const { Authorization } = botAuthHeaders(port);
  const r = await fetch(base + '/api/realtime/brief', {
    method: 'POST', headers: { Authorization, 'Content-Type': 'text/plain' }, body: '{"note":"x"}',
  });
  assert.equal(r.status, 415);
  assert.deepEqual(hits, []);
});

test('with the token and JSON, the extraRoutes run', async () => {
  for (const p of ['/api/adopt-session-as-bot', '/api/realtime/hold', '/api/realtime/brief']) {
    hits.length = 0;
    const r = await fetch(base + p, { method: 'POST', headers: botAuthHeaders(port, { json: true }), body: '{}' });
    assert.equal(r.status, 200, p);
    assert.deepEqual(hits, [`POST ${p}`]);
  }
});

test('the intended open routes still work with no token', async () => {
  hits.length = 0;
  // The SessionStart hook's ping: a plain curl that has never carried the token.
  const ready = await crossSite('/claude-ready');
  assert.equal(ready.status, 200);
  assert.equal((await fetch(base + '/docs')).status, 200);
  assert.equal((await fetch(base + '/docs/openapi.yaml')).status, 200);
  assert.deepEqual(hits, ['POST /claude-ready', 'GET /docs', 'GET /docs/openapi.yaml']);
  // Discovery is served by local-server.js itself, not extraRoutes.
  assert.equal((await fetch(base + '/api/sync/no-room')).status, 200);
});

test('open is per method: GET /claude-ready and POST /docs still need the token', async () => {
  assert.equal((await fetch(base + '/claude-ready')).status, 401);
  assert.equal((await crossSite('/docs')).status, 401);
});

test('POST /api/focus: 401 without the token, 200 with it (#908)', async () => {
  focusCount = 0;
  const bare = await fetch(base + '/api/focus', { method: 'POST' });
  assert.equal(bare.status, 401, 'the old main.js call: no token, no JSON');
  assert.equal(focusCount, 0);

  const r = await fetch(base + '/api/focus', { method: 'POST', headers: botAuthHeaders(port, { json: true }), body: '{}' });
  assert.equal(r.status, 200);
  assert.equal(focusCount, 1);
});

test('isOpenRoute is the whole allowlist', () => {
  const open = LocalServer._isOpenRoute;
  assert.equal(open('GET', '/api/sync/no-room'), true);
  assert.equal(open('GET', '/asset/abc'), true);
  assert.equal(open('GET', '/docs'), true);
  assert.equal(open('POST', '/claude-ready'), true);
  for (const [m, p] of [['POST', '/api/adopt-session-as-bot'], ['POST', '/api/realtime/hold'],
    ['POST', '/api/realtime/brief'], ['POST', '/api/focus'], ['POST', '/api/sync/no-room']]) {
    assert.equal(open(m, p), false, `${m} ${p}`);
  }
});

// The callers. Source checks: these run inside Electron.
test('every caller of /api/focus sends the token and JSON, and checks the status', () => {
  const main = readFileSync(join(root, 'electron-app/main.js'), 'utf8');
  const call = main.slice(main.indexOf('/api/focus`'), main.indexOf('/api/focus`') + 400);
  assert.match(call, /botAuthHeaders\(port, \{ json: true \}\)/);
  assert.match(call, /if \(!res\.ok\) return \{ ok: false/, 'a 401 must not be reported as focused');

  const sup = readFileSync(join(root, 'electron-app/supervisor-app.js'), 'utf8');
  const supCall = sup.slice(sup.indexOf('/api/focus`'), sup.indexOf('/api/focus`') + 300);
  assert.match(supCall, /botAuthHeaders\(inst\.port, \{ json: true \}\)/);
});

test('the /call-new-bot skill sends the token to adopt-session-as-bot', () => {
  const skill = readFileSync(join(root, 'mcp-server/call-new-bot-skill.md'), 'utf8');
  const curl = skill.slice(skill.indexOf('/api/adopt-session-as-bot"'));
  assert.match(curl.slice(0, 300), /Authorization: Bearer \$\(cat ~\/\.vibeconferencing\/local-tokens\/\$\{PORT\}\.token\)/);
});

test('the MCP sends JSON to the realtime routes (vfetch adds the token)', () => {
  const mcp = readFileSync(join(root, 'mcp-server/server.js'), 'utf8');
  for (const p of ['/api/realtime/hold', '/api/realtime/brief']) {
    const at = mcp.indexOf(`vfetch(\`\${BASE_URL}${p}\``);
    assert.ok(at > 0, `${p} goes through vfetch`);
    assert.match(mcp.slice(at, at + 200), /"Content-Type": "application\/json"/);
  }
});
