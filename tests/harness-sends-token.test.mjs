// harness-sends-token.test.mjs: the test lanes run the control API the way users
// do, with the bearer token required, and every harness call sends it (#212).
//
// The lanes used to launch bots with VIBECONF_REQUIRE_TOKEN=0, so every lane,
// --dmg included, tested a server no user runs, and the health smoke's
// "not unauthorized" check passed by construction. These pins keep that from
// creeping back: a launch line that turns auth off, or a new script call that
// forgets the token, fails here rather than as a red nightly (or a green one
// that means nothing).
//
// Run: node --test tests/harness-sends-token.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const code = (src) => src.split('\n').filter((l) => !/^\s*(#|\/\/)/.test(l)).join('\n');

test('the test fleet launches bots with auth on', () => {
  const fleet = code(read('scripts/spawn-test-fleet.sh'));
  assert.doesNotMatch(fleet, /VIBECONF_REQUIRE_TOKEN=0/, 'no launch path may turn the token off');
});

test('the Linux agent-terminal lane launches with auth on and sends the token', () => {
  const lane = code(read('scripts/linux-agent-terminal-check.sh'));
  assert.doesNotMatch(lane, /VIBECONF_REQUIRE_TOKEN=0/);
  for (const route of ['/api/preferences', '/api/call/start', '/api/sync/$ROOM']) {
    const line = lane.split('\n').find((l) => l.includes('curl') && l.includes(`"$BASE${route}"`));
    assert.ok(line, `${route} call is still there`);
    assert.match(line, /AUTH\[@\]/, `${route} sends the token`);
  }
});

test('the fleet kill path sends the token with its leave', () => {
  const fleet = read('scripts/spawn-test-fleet.sh');
  const at = fleet.indexOf('/api/sync/fleet-leave');
  assert.match(fleet.slice(at - 200, at + 100), /Authorization: Bearer/);
});

test('no harness script calls a bot without the token (discovery excepted)', () => {
  // A local call is one to 127.0.0.1 or through a Bot's `.base`. Each must carry
  // the token within its own fetch(...) call, except GET /api/sync/no-room,
  // which is open on purpose.
  const offenders = [];
  for (const f of readdirSync(join(root, 'scripts')).filter((n) => n.endsWith('.mjs'))) {
    const src = read(`scripts/${f}`);
    let i = -1;
    while ((i = src.indexOf('fetch(', i + 1)) !== -1) {
      const call = src.slice(i, i + 480);
      const url = call.slice(0, call.indexOf(',') > 0 ? call.indexOf(',') : 120);
      const local = /127\.0\.0\.1|\.base\}|\$\{base\}\/api\/sync|\$\{baseUrl\}/.test(url);
      if (!local || /no-room/.test(url)) continue;
      if (/_auth\(\)|localAuthHeaders|Authorization/.test(call)) continue;
      offenders.push(`${f}: ${url.trim()}`);
    }
  }
  assert.deepEqual(offenders, [], 'these call a bot without its token');
});

test('the health smoke proves the gate is loud, not just present', () => {
  const smoke = read('scripts/smoke-app-health.mjs');
  assert.match(smoke, /no token is refused with 401|\['no token', \{\}\]/);
  assert.match(smoke, /'wrong token'/);
  assert.match(smoke, /status === 401/);
});
