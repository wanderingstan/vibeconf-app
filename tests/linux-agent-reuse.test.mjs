// linux-agent-reuse.test.mjs: the Linux agent session is reused only when it
// is the right agent, alive (#696, #766), and runs under a login shell (#772).
//
// Run: node --test tests/linux-agent-reuse.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const {
  tmuxReuseDecision, buildTmuxNewSessionArgs, buildLoginShellArgv, loginShellFor, buildPaneStatusArgs,
} = require('../electron-app/linux-terminal.js');
const main = readFileSync(new URL('../electron-app/main.js', import.meta.url), 'utf8');

const TA = '/home/ubuntu/.config/Vibeconferencing/profiles/Default/meetings';
const call = { room: 'ejm-sfyg-bef', workdir: `${TA}/wanderingstan@gmail.com` };

test('#696: the agent exited and left its session behind: replace it', () => {
  // With remain-on-exit, or any pane that has died.
  assert.equal(tmuxReuseDecision({ current: call, paneStatus: '1\n', ...call }).action, 'replace');
  assert.equal(tmuxReuseDecision({ current: call, paneStatus: '', ...call }).action, 'replace', 'no panes at all');
});

test('#696: the session itself is gone: start fresh', () => {
  assert.equal(tmuxReuseDecision({ current: call, paneStatus: null, ...call }).action, 'fresh');
});

test('#766: alive, but launched for another call in another folder: replace it', () => {
  const old = { room: 'zmz-fszv-xkb', workdir: `${TA}/wanderingstan@gmail.co` };
  const d = tmuxReuseDecision({ current: old, paneStatus: '0\n', ...call });
  assert.equal(d.action, 'replace');
  assert.match(d.why, /another call/);
  // Same room, other folder (a re-booked invite): still the wrong agent.
  assert.equal(tmuxReuseDecision({ current: { ...call, workdir: old.workdir }, paneStatus: '0\n', ...call }).action, 'replace');
});

test('the right agent, alive: reuse it', () => {
  assert.equal(tmuxReuseDecision({ current: call, paneStatus: '0\n', ...call }).action, 'reuse');
  assert.equal(tmuxReuseDecision({ current: call, paneStatus: 'alive', ...call }).action, 'reuse', 'the no-tmux shape');
});

test('nothing running: fresh', () => {
  assert.equal(tmuxReuseDecision({ current: null, paneStatus: null, ...call }).action, 'fresh');
});

test('#772: the tmux agent runs under a login shell, with argv still unjoined', () => {
  const NASTY = `it's $HOME "q" a b`;
  const args = buildTmuxNewSessionArgs({ session: 's', workdir: '/w', argv: ['claude', `/join-call abc ${NASTY}`], loginShell: 'bash' });
  assert.deepEqual(args, ['new-session', '-d', '-s', 's', '-c', '/w', 'bash', '-lc', 'exec "$0" "$@"', 'claude', `/join-call abc ${NASTY}`]);
  // The script is a constant: no user data is ever inside a shell string.
  assert.equal(args[8], 'exec "$0" "$@"');
});

test('login shell: the user\'s POSIX shell, else bash', () => {
  assert.equal(loginShellFor('/bin/zsh'), '/bin/zsh');
  assert.equal(loginShellFor('/usr/bin/bash'), '/usr/bin/bash');
  assert.equal(loginShellFor('/usr/bin/fish'), 'bash');
  assert.equal(loginShellFor(undefined), 'bash', 'a systemd service often has no SHELL');
  assert.throws(() => buildLoginShellArgv({ argv: [] }), /non-empty/);
});

test('pane status asks only for pane_dead', () => {
  assert.deepEqual(buildPaneStatusArgs({ session: 'vibeconf-Default-7865' }), ['list-panes', '-t', 'vibeconf-Default-7865', '-F', '#{pane_dead}']);
});

test('main checks the session before reusing it, and records which call it is for', () => {
  const i = main.indexOf('function launchClaudeLinuxTerminal(');
  const body = main.slice(i, main.indexOf('\n}\n', i));
  assert.ok(!/already running — reusing it'\);\n    return true;/.test(body), 'no unconditional reuse');
  assert.match(body, /tmuxReuseDecision\(\{ current: linuxAgentFor, paneStatus, room: meetCode, workdir: claudeDir \}\)/);
  assert.match(body, /loginShell: loginShellFor\(process\.env\.SHELL\)/);
  assert.equal((body.match(/linuxAgentFor = \{ room: meetCode, workdir: claudeDir \}/g) || []).length, 2, 'both shapes record it');
});
