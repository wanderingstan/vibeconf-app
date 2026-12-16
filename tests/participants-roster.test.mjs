// participants-roster.test.mjs: who is in the call, as the agent is told it.
//
// A hosted MCP agent (2026-12-16) said it had no participant list: the gateway
// does not pass get_room_info through, and the desktop list never said which
// tile was the bot itself. mcp-server/participants.js now builds the roster for
// get_room_info and for the gateway's join_call / call_status replies.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { callRoster, formatRosterLines, inTheCallLine } from '../mcp-server/participants.js';

const sync = (participants, extra = {}) => ({ participants, members: [], status: {}, ...extra });

test('marks the bot itself and the other bots, and keeps who is speaking', () => {
  const roster = callRoster(sync([
    { name: 'Stan James', speaking: true },
    { name: 'Nano', isSelf: true },
    { name: 'Coltrane', isBot: true },
  ]));
  assert.deepEqual(roster, [
    { name: 'Stan James', self: false, bot: false, speaking: true },
    { name: 'Nano', self: true, bot: false, speaking: false },
    { name: 'Coltrane', self: false, bot: true, speaking: false },
  ]);
});

test('an older app without isBot: registered bot members count, by name or display name', () => {
  const roster = callRoster(sync(
    [{ name: 'Alice-r4a32' }, { name: 'Coltrane' }, { name: 'Ana' }],
    { members: [
      { name: 'Alice', displayName: 'Alice-r4a32', role: 'bot' },
      { name: 'Coltrane', role: 'bot' },
      { name: 'Ana', role: 'human' },
    ] },
  ));
  assert.deepEqual(roster.map((p) => [p.name, p.bot]), [['Alice-r4a32', true], ['Coltrane', true], ['Ana', false]]);
});

test('the bot\'s own tile is found by name when the tracker missed isSelf', () => {
  // Passed in by the caller...
  let roster = callRoster(sync([{ name: 'Ana' }, { name: 'nano' }]), 'Nano');
  assert.deepEqual(roster.find((p) => p.name === 'nano'), { name: 'nano', self: true, bot: false, speaking: false });
  // ...or reported by the app as status.botName.
  roster = callRoster(sync([{ name: 'Ana' }, { name: 'Nano' }], { status: { botName: 'Nano' } }), 'pool-bot-1');
  assert.equal(roster.find((p) => p.name === 'Nano').self, true);
});

test('self wins over bot: the bot registers itself as a bot member too', () => {
  const roster = callRoster(sync([{ name: 'Nano', isSelf: true, isBot: true }],
    { members: [{ name: 'Nano', role: 'bot' }] }));
  assert.deepEqual(roster[0], { name: 'Nano', self: true, bot: false, speaking: false });
});

test('pseudo tiles, blanks, an unnamed "You" and duplicates are left out', () => {
  const roster = callRoster(sync([
    { name: 'Merged audio', isPseudo: true },
    { name: '' },
    { name: 'You' },
    { name: 'Ana' },
    { name: 'ana' },
  ]));
  assert.deepEqual(roster.map((p) => p.name), ['Ana']);
});

test('missing or malformed payloads give an empty roster', () => {
  assert.deepEqual(callRoster(null), []);
  assert.deepEqual(callRoster({}), []);
  assert.deepEqual(callRoster({ participants: 'nope' }), []);
});

test('get_room_info lines: one person each, tagged', () => {
  const lines = formatRosterLines(callRoster(sync([
    { name: 'Ana', speaking: true },
    { name: 'Nano', isSelf: true },
    { name: 'Coltrane', isBot: true, speaking: true },
  ])));
  assert.equal(lines, [
    '  - Ana (speaking)',
    '  - Nano (you, this bot)',
    '  - Coltrane (bot, speaking)',
  ].join('\n'));
  assert.equal(formatRosterLines([]), '  (none detected yet)');
});

test('join line: names with self and bot marked, no speaking, and says when nobody else is here', () => {
  const roster = callRoster(sync([
    { name: 'Ana', speaking: true },
    { name: 'Coltrane', isBot: true },
    { name: 'Nano', isSelf: true },
  ]));
  assert.equal(inTheCallLine(roster), 'In the call: Ana, Coltrane (bot), Nano (you, this bot).');
  assert.equal(inTheCallLine(callRoster(sync([{ name: 'Nano', isSelf: true }]))),
    'In the call: Nano (you, this bot). Nobody else is here yet.');
  assert.equal(inTheCallLine([]), null);
});

test('no em-dashes in anything the agent is shown', () => {
  const roster = callRoster(sync([{ name: 'Ana' }, { name: 'Nano', isSelf: true }, { name: 'C', isBot: true }]));
  for (const text of [formatRosterLines(roster), inTheCallLine(roster), formatRosterLines([])]) {
    assert.ok(!text.includes('—'), text);
  }
});
