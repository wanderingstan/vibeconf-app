// permission-blocked.test.mjs: notice an agent blocked on a permission prompt
// and say so, instead of a bot that just looks unresponsive (#955).
//
// Run: node --test tests/permission-blocked.test.mjs

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
require('../electron-app/local-server.js');
const LocalServer = globalThis.LocalServer;
const { classifyAgentNotification } = require('../electron-app/agent-liveness.js');
const integ = readFileSync(new URL('../electron-app/agent-integration.js', import.meta.url), 'utf8');
const main = readFileSync(new URL('../electron-app/main.js', import.meta.url), 'utf8');
const avatar = readFileSync(new URL('../electron-app/page-avatar.js', import.meta.url), 'utf8');

test('permission prompt vs idle nudge', () => {
  assert.equal(classifyAgentNotification({ kind: 'permission' }), 'permission');
  assert.equal(classifyAgentNotification({ notificationType: 'permission_prompt', message: 'x' }), 'permission');
  assert.equal(classifyAgentNotification({ notificationType: 'idle_prompt', message: 'Claude is waiting for your input' }), 'notice');
  // Older CLIs: the message only.
  assert.equal(classifyAgentNotification({ message: 'Claude needs your permission to use Bash' }), 'permission');
  assert.equal(classifyAgentNotification({ message: 'Claude is waiting for your input' }), 'notice');
});

const built = [];
after(() => { for (const s of built) { try { s.setCallStatus('call-complete'); } catch {} clearInterval(s._aloneWatchdog); } });

function inCall() {
  const s = new LocalServer({ port: 0, getPref: (k) => ({ botAloneLimitMinutes: 0 })[k], onLeaveCall: () => {} });
  s.setRoom('abc-defg-hij');
  s.setCallStatus('in-call');
  s.setParticipants([{ name: 'Jimmy', isSelf: true }, { name: 'Stan' }]);
  built.push(s);
  return s;
}

test('a permission prompt makes the bot absent, reason blocked, even while it looks busy (#824)', () => {
  const s = inCall();
  s.lastAgentActivityAt = Date.now();   // recently active: would read as busy
  s.botState = 'working';
  assert.equal(s.agentAbsentInCall(), false);
  s.setAgentNotification({ sessionId: 'a', kind: 'permission', tool: 'Bash', message: 'Waiting for permission to use Bash' });
  assert.equal(s.agentAbsentInCall(), true);
  assert.equal(s.agentAbsenceReason(), 'blocked');
});

test('an idle nudge is not "blocked"', () => {
  const s = inCall();
  s.lastAgentActivityAt = Date.now();
  s.setAgentNotification({ sessionId: 'a', notificationType: 'idle_prompt', message: 'Claude is waiting for your input' });
  assert.equal(s.agentBlockedOnPermission(), false);
  assert.notEqual(s.agentAbsenceReason(), 'blocked');
});

test('only the driving session can block the bot', () => {
  const s = inCall();
  s.setAgentSession({ sessionId: 'driver' });   // its PostToolUse on our tools
  s.setAgentNotification({ sessionId: 'someone-else', kind: 'permission', message: 'Waiting for permission to use Edit' });
  assert.equal(s.agentBlockedOnPermission(), false);
  s.setAgentNotification({ sessionId: 'driver', kind: 'permission', message: 'Waiting for permission to use Edit' });
  assert.equal(s.agentBlockedOnPermission(), true);
});

test('it clears on the next activity line', () => {
  const s = inCall();
  s.setAgentNotification({ sessionId: 'a', kind: 'permission', message: 'Waiting for permission to use Bash' });
  s._onAgentActivity('Bash(ls)');
  assert.equal(s.agentBlockedOnPermission(), false);
});

test('wiring: hook installed and forwarded, notice and face differ', () => {
  assert.match(integ, /settings\.hooks\.PermissionRequest/);
  assert.match(integ, /hook_event_name === 'PermissionRequest'/);
  assert.match(integ, /kind: 'permission', tool: d\.tool_name/);
  assert.match(integ, /notificationType: d\.notification_type/);
  assert.match(main, /why === 'blocked'/);
  assert.match(main, /is waiting for you to approve a tool/);
  assert.match(main, /absent === _agentAbsent && reason === _agentAbsentReason/, 'a reason change re-raises');
  assert.match(avatar, /agentAbsentReason === 'blocked' \? '\\u\{1F645\}'/);
  // The wait_for_speech handler clears it.
  const ls = readFileSync(new URL('../electron-app/local-server.js', import.meta.url), 'utf8');
  assert.match(ls, /this\.lastWaitForSpeechAt = Date\.now\(\);\n      \/\/ Listening again[^\n]*\n      if \(this\.agentNotification\) this\.agentNotification = null;/);
});

test('blocked: the call hears it in chat, once, and hears when it is over', () => {
  const main = readFileSync(new URL('../electron-app/main.js', import.meta.url), 'utf8');
  assert.match(main, /postBlockedChat\(absent && reason === 'blocked'\);/);
  const fn = main.slice(main.indexOf('function postBlockedChat('), main.indexOf('function postBlockedChat(') + 900);
  assert.match(fn, /if \(blocked === _blockedChatPosted\) return;/, 'once per transition');
  assert.match(fn, /callStatus === 'in-call'/, 'only into a live call');
  assert.match(fn, /callClient\.sendChat\(text/);
  assert.match(main, /function finishCall\(\) \{\n  _blockedChatPosted = false;/, 'reset per call');
  assert.doesNotMatch(main.match(/const BLOCKED_CHAT_TEXT = .*/)[0], /—/, 'no em-dashes');
});
