// mcp-server-rename.test.mjs: the MCP server was registered as 'vibeconferencing'
// and is now 'openmeetings' (electron-app/mcp-name.js). An update must leave one
// server, not two, and must not drop the user's tool allows (or every call stops
// at a permission prompt).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const names = require('../electron-app/mcp-name.js');
const { ensureBotSettings, defaultBotSettings } = require('../electron-app/agent-workdir.js');
const { installCodexMcpConfig, uninstallCodexMcpConfig } = require('../electron-app/codex-config.js');

test('the names', () => {
  assert.equal(names.MCP_SERVER_NAME, 'openmeetings');
  assert.equal(names.MCP_TOOL_PREFIX, 'mcp__openmeetings__');
  const m = new RegExp(`^${names.MCP_TOOL_MATCHER}$`);
  assert.ok(m.test('mcp__openmeetings__speak'));
  assert.ok(m.test('mcp__vibeconferencing__speak'), 'an agent on an old config still fires the hook');
  assert.ok(!m.test('mcp__other__speak'));
});

test('withRenamedAllows adds the new twin after each old entry, once', () => {
  const out = names.withRenamedAllows(['Read', 'mcp__vibeconferencing__*', 'mcp__vibeconferencing__speak']);
  assert.deepEqual(out, ['Read', 'mcp__vibeconferencing__*', 'mcp__vibeconferencing__speak', 'mcp__openmeetings__*', 'mcp__openmeetings__speak']);
  assert.equal(names.withRenamedAllows(out), null, 'idempotent');
  assert.equal(names.withRenamedAllows(['Read']), null);
  assert.equal(names.withRenamedAllows(undefined), null);
});

test('ensureBotSettings seeds, migrates an old folder, and keeps user edits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-rename-'));
  const p = path.join(dir, 'settings.local.json');
  assert.equal(ensureBotSettings(p), 'seeded');
  assert.deepEqual(JSON.parse(fs.readFileSync(p, 'utf8')), defaultBotSettings());
  assert.ok(defaultBotSettings().permissions.allow.includes('mcp__openmeetings__*'));

  fs.writeFileSync(p, JSON.stringify({ permissions: { allow: ['mcp__vibeconferencing__*', 'Bash(ls)'] }, model: 'x' }));
  assert.equal(ensureBotSettings(p), 'migrated');
  const s = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.deepEqual(s.permissions.allow, ['mcp__vibeconferencing__*', 'Bash(ls)', 'mcp__openmeetings__*']);
  assert.equal(s.model, 'x');
  assert.equal(ensureBotSettings(p), 'kept');
});

test('Codex install replaces the old-named block instead of adding a second', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'om-codex-'));
  const configPath = path.join(dir, 'config.toml');
  fs.writeFileSync(configPath, 'model = "x"\n\n[mcp_servers.vibeconferencing]\ncommand = "node"\nargs = ["/old/server.js"]\n\n[mcp_servers.vibeconferencing.env]\nA = "1"\n\n[mcp_servers.other]\ncommand = "y"\n');
  installCodexMcpConfig({ configPath, command: 'node', args: ['/new/server.js'], env: { B: '2' } });
  const t = fs.readFileSync(configPath, 'utf8');
  assert.ok(!t.includes('mcp_servers.vibeconferencing'));
  assert.ok(t.includes('[mcp_servers.openmeetings]'));
  assert.ok(t.includes('[mcp_servers.other]') && t.includes('model = "x"'));
  uninstallCodexMcpConfig({ configPath });
  assert.ok(!fs.readFileSync(configPath, 'utf8').includes('openmeetings'));
});
