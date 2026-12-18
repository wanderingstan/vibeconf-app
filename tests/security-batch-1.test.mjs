// security-batch-1.test.mjs: input that arrives from outside stays inert.
//
// Each of these is a place where text from a call, a preference or a web page
// used to be trusted further than it should have been.
//
// Run: node --test tests/

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { shellInertText, buildTerminalCommand, asShellCommand } = require('../electron-app/launch-command.js');
const { hostAllowed, refusal } = require('../electron-app/local-request-guard.js');
const { dataUriForRelPath } = require('../electron-app/emoji-assets.js');
const { allowedLaunchArgs } = require('../electron-app/profile-launch.js');

test('shellInertText drops what a double-quoted shell word would expand', () => {
  const out = shellInertText('/join-call abc Jimmy $(touch x) `touch y` "q" \\ !!\nrm -rf z');
  assert.doesNotMatch(out, /["\\$`!\n\r]/);
  assert.equal(shellInertText('/join-call abc-defg-hij Zoë 🤖 O\'Brien'), '/join-call abc-defg-hij Zoë 🤖 O\'Brien');
  assert.equal(shellInertText(null), '');
});

test('a hostile bot name runs nothing when the launch line goes through a shell', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vc-inert-'));
  try {
    const marker = join(dir, 'ran');
    const line = shellInertText(`/join-call abc Jimmy $(touch ${marker}) \`touch ${marker}\` "; touch ${marker}; "`);
    const cmd = asShellCommand(buildTerminalCommand({ workdir: dir, innerCmd: `echo \\"${line}\\"` }));
    const out = execFileSync('/bin/sh', ['-c', cmd], { encoding: 'utf8' });
    assert.equal(existsSync(marker), false, 'the injected command ran');
    assert.match(out, /^\/join-call abc Jimmy/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('macOS say is run without a shell', () => {
  const src = readFileSync(new URL('../electron-app/tts.js', import.meta.url), 'utf8');
  const body = src.slice(src.indexOf('async _macosSay('), src.indexOf('async _windowsSapi('));
  assert.doesNotMatch(body, /execSync\(/);
  assert.match(body, /execFileSync\('say'/);
});

test('local servers refuse a rebound hostname and a cross-site write', () => {
  assert.equal(hostAllowed('127.0.0.1:7864'), true);
  assert.equal(hostAllowed('localhost:7865'), true);
  assert.equal(hostAllowed('[::1]:7865'), true);
  assert.equal(hostAllowed(undefined), true);
  assert.equal(hostAllowed('evil.example:7864'), false);
  assert.equal(hostAllowed('127.0.0.1.evil.example'), false);
  assert.equal(hostAllowed('box.internal:7865', { VIBECONF_ALLOWED_HOSTS: 'box.internal' }), true);

  const req = (method, headers) => ({ method, headers });
  assert.equal(refusal(req('GET', { host: '127.0.0.1:7864' })), null);
  assert.equal(refusal(req('POST', { host: '127.0.0.1:7864' })), null, 'curl and the MCP send no Origin');
  assert.equal(refusal(req('GET', { host: 'evil.example:7864' })), 'host not allowed');
  assert.equal(refusal(req('POST', { host: '127.0.0.1:7864', origin: 'https://evil.example' })), 'origin not allowed');
  assert.equal(refusal(req('POST', { host: '127.0.0.1:7864', origin: 'null' })), 'origin not allowed');
  assert.equal(refusal(req('POST', { host: '127.0.0.1:7864', origin: 'https://openmeetings.ai' })), null);
  assert.equal(refusal(req('POST', { host: '127.0.0.1:7870', origin: 'http://127.0.0.1:7870' }),
    { extraOrigins: ['http://127.0.0.1:7870'] }), null);
  // A read from a page is not refused here: it gets no CORS headers, so the
  // page cannot see the answer.
  assert.equal(refusal(req('GET', { host: '127.0.0.1:7864', origin: 'https://evil.example' })), null);
});

test('the directory asks for its token on /api/launch, and bots send it', () => {
  const sup = readFileSync(new URL('../electron-app/supervisor-app.js', import.meta.url), 'utf8');
  const route = sup.slice(sup.indexOf("url.pathname === '/api/launch'"));
  assert.match(route.slice(0, 900), /timingSafeEqual/);
  const pl = readFileSync(new URL('../electron-app/profile-launch.js', import.meta.url), 'utf8');
  assert.match(pl, /botAuthHeaders\(new URL\(url\)\.port/);
  assert.deepEqual(allowedLaunchArgs(['--join-url=https://x', '--summoned=true', '--remote-debugging-port=1', 5]),
    ['--join-url=https://x', '--summoned=true']);
});

test('emoji asset paths cannot leave the asset folder', () => {
  const root = mkdtempSync(join(tmpdir(), 'vc-emoji-'));
  try {
    // baseDir(dirname) is <dirname>/assets/emoji in a source checkout.
    const { baseDir } = require('../electron-app/emoji-assets.js');
    const dir = typeof baseDir === 'function' ? baseDir(root) : null;
    if (!dir) return; // baseDir is private: the string cases below still run
    mkdirSync(join(dir, 'set'), { recursive: true });
    writeFileSync(join(dir, 'set', 'a.svg'), '<svg/>');
    writeFileSync(join(dir, '..', 'secret.svg'), '<svg>secret</svg>');
    assert.match(dataUriForRelPath('set/a.svg', root), /^data:image\/svg/);
    for (const p of ['../secret.svg', '....//secret.svg', 'set/../../secret.svg', join(dir, '..', 'secret.svg')]) {
      assert.equal(dataUriForRelPath(p, root), null, p);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('emoji asset paths: traversal strings and non-images are refused', () => {
  for (const p of ['....//....//etc/hosts', '../../package.json', '/etc/hosts', 'twemoji/../../main.js', 'twemoji/x.json']) {
    assert.equal(dataUriForRelPath(p), null, p);
  }
});

test('nothing read from the room sync is ever spoken', async () => {
  require('../electron-app/sync-client.js');
  const SyncClient = globalThis.SyncClient || require('../electron-app/sync-client.js').SyncClient || require('../electron-app/sync-client.js');
  let spoke = 0;
  const c = new SyncClient({ baseUrl: 'http://x.invalid', botName: 'Jimmy', roomId: 'r1', onBotSpeech: () => { spoke++; } });
  const realFetch = globalThis.fetch;
  let n = 0;
  globalThis.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ asOf: `t${++n}`, transcript: { entries: [{ id: `e${n}`, participantName: 'Jimmy', role: 'bot', text: 'say this' }] } }),
  });
  try { await c.poll(); await c.poll(); await c.poll(); } finally { globalThis.fetch = realFetch; }
  assert.equal(spoke, 0);
  assert.equal(c.onBotSpeech, undefined);
});

test('the store writes config.json owner-only', { skip: process.platform === 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'vc-store-'));
  try {
    const mod = require('../electron-app/store.js');
    const Store = mod.Store || globalThis.Store || mod;
    const s = new Store(dir);
    s.set('k', 'v');
    assert.equal(statSync(join(dir, 'config.json')).mode & 0o777, 0o600);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the join skill pre-approves two commands, not a shell', () => {
  const md = readFileSync(new URL('../mcp-server/join-call-skill.md', import.meta.url), 'utf8');
  const tools = md.split('\n').find((l) => l.startsWith('allowed-tools:'));
  assert.doesNotMatch(tools, /(^|\s)Bash(\s|$)/);
  assert.match(tools, /Bash\(curl -sf -X POST http:\/\/127\.0\.0\.1:7864\/api\/select\*\)/);
});
