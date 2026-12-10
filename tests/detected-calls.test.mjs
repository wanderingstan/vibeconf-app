// detected-calls.test.mjs: get_room_info's "not in a call" answer.
//
// The case that motivated it: the default bot (7865) was not running, another
// bot was, and the launcher window was showing the Meet link it had found. The
// old code asked only 7865, swallowed the failed request, and told the agent no
// call was detected.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { describeNoCall } from '../mcp-server/detected-calls.js';

const BASE = 'http://127.0.0.1:7865';
const MEET = 'https://meet.google.com/dsn-zhrt-udj?authuser=0';

test('pinned bot down: the launcher\'s link is reported, with the bots that are running', () => {
  const text = describeNoCall({
    baseUrl: BASE,
    base: { reachable: false },
    supervisor: { ok: true, scanning: true, meetUrls: [MEET], slackHuddleUrl: null },
    instances: [{ profile: 'bot13', botName: 'Nano', port: 7893, callStatus: 'idle', roomId: null }],
  });
  assert.match(text, /^Not in a call\. Detected Google Meet URLs:/); // join-call-skill.md keys on this
  assert.ok(text.includes(MEET));
  assert.match(text, /did not answer/);
  assert.match(text, /bot13: bot "Nano", port 7893, idle/);
});

test('pinned bot down and nothing found: says the bot did not answer, not just "none"', () => {
  const text = describeNoCall({
    baseUrl: BASE,
    base: { reachable: false },
    supervisor: { ok: true, scanning: true, meetUrls: [], slackHuddleUrl: null },
    instances: [],
  });
  assert.match(text, /^Not in a call\. No Google Meet URLs detected/);
  assert.match(text, /did not answer/);
  assert.match(text, /No bots are running/);
});

test('no bot and no launcher: admits nothing could be checked', () => {
  const text = describeNoCall({ baseUrl: BASE, base: { reachable: false }, supervisor: null, instances: [] });
  assert.match(text, /Nothing could be checked/);
});

test('bot up: links from bot and launcher are merged without duplicates', () => {
  const other = 'https://meet.google.com/abc-defg-hij';
  const text = describeNoCall({
    baseUrl: BASE,
    base: { reachable: true, urls: [MEET], localServerUrl: BASE, profile: 'Default' },
    supervisor: { ok: true, scanning: true, meetUrls: [MEET, other], slackHuddleUrl: null },
    instances: null,
  });
  assert.equal(text.split(MEET).length - 1, 1);
  assert.ok(text.includes(other));
  assert.match(text, /Local server: http:\/\/127\.0\.0\.1:7865/);
  assert.doesNotMatch(text, /did not answer/);
});

test('a Slack huddle from the launcher is offered too', () => {
  const huddle = 'https://app.slack.com/client/T0/C0';
  const text = describeNoCall({
    baseUrl: BASE,
    base: { reachable: true, urls: [] },
    supervisor: { ok: true, scanning: true, meetUrls: [], slackHuddleUrl: huddle },
    instances: null,
  });
  assert.ok(text.includes(`Detected Slack huddle: ${huddle}`));
  assert.doesNotMatch(text, /Ask the user/);
});

test('launcher not scanning: an empty list is flagged as unknown', () => {
  const text = describeNoCall({
    baseUrl: BASE,
    base: { reachable: true, urls: [] },
    supervisor: { ok: true, scanning: false, meetUrls: [], slackHuddleUrl: null },
    instances: null,
  });
  assert.match(text, /browser scan is not running/);
});
