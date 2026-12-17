// call-summary.test.mjs: the call half of get_room_info, which the hosted
// gateway hands to a stranger's agent. It must carry the call and nothing
// about the machine the bot runs on.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { callSummary, screenSharingLine } from '../mcp-server/participants.js';

// A sync payload with every call field AND every local, owner-only field set.
const LOCAL = {
  localServerUrl: 'http://127.0.0.1:7865',
  localProfile: 'secret-profile',
  sessionLogPath: '/Users/owner/Library/Logs/session-123.log',
  calendarEventContext: { summary: 'Board meeting: layoffs', description: 'Confidential agenda', start: '10:00' },
  avatarBackground: { set: true, caption: 'my house', imageRef: '/Users/owner/Pictures/house.png', length: 900 },
  errors: [{ message: 'ENOENT /Users/owner/private', timestamp: 't' }],
};
const payload = () => ({
  success: true,
  roomId: 'abc-defg-hij',
  callId: 'abc-defg-hij-20261216T100000Z',
  detectedMeetUrls: ['https://meet.google.com/zzz-yyyy-xxx'],
  participants: [
    { name: 'Ana', speaking: true },
    { name: 'Nano', isSelf: true },
    { name: 'Coltrane' },
  ],
  members: [
    { name: 'Coltrane', role: 'bot', versions: { app: '9.9.9', mcp: '8.8.8', node: 'v99' } },
    { name: 'Nano', role: 'bot', versions: { app: '1.1.1' } },
  ],
  screenShares: [{ name: 'Ana' }],
  whiteboard: { content: '# Plan\n' + 'x'.repeat(2000) },
  status: {
    callStatus: 'in-call',
    mode: 'passive',
    botName: 'Nano',
    chatUnread: true,
    screenShareUrl: 'https://example.com/slides',
    whiteboardUrl: 'https://vibeconf.app/room/abc-defg-hij?mode=whiteboard',
    roomUrl: 'https://vibeconf.app/room/abc-defg-hij',
    ...LOCAL,
  },
});

test('carries the call: room, id, status, mode, sharing, links, chat, roster, board', () => {
  const text = callSummary({ roomId: 'abc-defg-hij', data: payload(), selfName: 'Nano' });
  for (const want of [
    'Room: abc-defg-hij',
    'Call id: abc-defg-hij-20261216T100000Z',
    'Call status: in-call',
    'Mode: passive',
    'Screen sharing: 1: Ana',
    'Currently sharing: https://example.com/slides',
    'Whiteboard URL (just the board, no room UI): https://vibeconf.app/room/abc-defg-hij?mode=whiteboard',
    'Full room URL (whole room UI): https://vibeconf.app/room/abc-defg-hij',
    'Chat: unread message(s)',
    '## Participants (in call): 3',
    '  - Ana (speaking)',
    '  - Nano (you, this bot)',
    '  - Coltrane (bot)',
    '## Whiteboard\n# Plan',
  ]) assert.ok(text.includes(want), `missing ${JSON.stringify(want)} in:\n${text}`);
  assert.ok(!text.includes('x'.repeat(600)), 'whiteboard is an excerpt');
});

test('leaves out everything about the machine the bot runs on', () => {
  const text = callSummary({ roomId: 'abc-defg-hij', data: payload(), selfName: 'Nano' });
  for (const leak of [
    '127.0.0.1', '7865', 'Local server', 'secret-profile', 'Profile',
    'session-123', 'Session log', '/Users/owner',
    'Board meeting', 'Confidential', 'Calendar',
    'my house', 'Avatar background',
    'ENOENT', 'Recent Errors',
    '9.9.9', '8.8.8', 'v99', '1.1.1', 'Version mismatch', 'Bot Members',
    'zzz-yyyy-xxx', 'Detected',
    'calls/',
  ]) assert.ok(!text.includes(leak), `leaked ${JSON.stringify(leak)} in:\n${text}`);
});

test('peer bots sharing are listed only when passed in', () => {
  const data = payload();
  assert.ok(!callSummary({ data }).includes('Peer bots sharing'));
  const text = callSummary({ data, peerSharing: [{ name: 'Coltrane', screenShareUrl: 'https://x.test/' }, { name: 'Bix' }] });
  assert.ok(text.includes('Peer bots sharing:\n  - Coltrane: https://x.test/\n  - Bix: (url not announced)'));
});

test('a sparse payload still reads sensibly', () => {
  const text = callSummary({ roomId: 'r', data: { status: {} } });
  assert.equal(text, [
    'Room: r',
    'Call status: unknown',
    'Mode: active (active=responds freely, passive=only when named, silent=listens but never speaks)',
    'Screen sharing: nobody',
    '',
    '## Participants (in call): 0',
    '  (none detected yet)',
    '',
    '## Whiteboard',
    '(empty)',
  ].join('\n'));
});

test('screen sharing falls back to the toolbar when the people pane lists nobody', () => {
  assert.equal(screenSharingLine({ sharing: true }, {}), 'Screen sharing: yes (by you)');
  assert.equal(screenSharingLine({ presenterName: 'Ana' }, {}), 'Screen sharing: yes, by Ana');
  assert.equal(screenSharingLine({ sharing: true }, { screenShares: [{ name: 'Ana' }, { name: 'Nano' }] }),
    'Screen sharing: 2: Ana, Nano (one of them is you)');
});
