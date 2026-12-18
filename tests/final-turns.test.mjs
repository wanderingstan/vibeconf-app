// final-turns.test.mjs — #839: our own transcription knows when a turn has
// ended and says so (`final`). With voice labels every voice is its own
// speaker, so "closed when the same speaker talks again" left a voice's last
// turn open forever (first live test, 2026-12-17). A final row closes now.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
require('../electron-app/local-server.js');
const LocalServer = globalThis.LocalServer;

function makeServer() {
  const s = new LocalServer({ port: 0 });
  s.setRoom('test-room');
  s.heard = [];
  s._logHeard = (speaker, text) => s.heard.push(`${speaker}: ${text}`);
  return s;
}
const open = (s, speaker) => s.turns.get(s._openTurnBySpeaker.get(speaker));

test('a final row closes its turn at once, even when that voice never speaks again', () => {
  const s = makeServer();
  s.updateTurns([{ turnId: 1, speaker: 'Speaker 2', text: 'You also', final: false }]);
  assert.equal(open(s, 'Speaker 2').settled, false);
  assert.deepEqual(s.heard, []);
  s.updateTurns([{ turnId: 1, speaker: 'Speaker 2', text: 'You also have', final: true }]);
  assert.equal(open(s, 'Speaker 2').settled, true);
  assert.deepEqual(s.heard, ['Speaker 2: You also have']);
  // Another voice follows; Speaker 2 is not logged a second time.
  s.updateTurns([
    { turnId: 1, speaker: 'Speaker 2', text: 'You also have', final: true },
    { turnId: 2, speaker: 'Speaker 3', text: 'Similarities, for example.', final: true },
  ]);
  assert.deepEqual(s.heard, ['Speaker 2: You also have', 'Speaker 3: Similarities, for example.']);
});

test('page captions (no final flag) behave as before: open until the speaker talks again', () => {
  const s = makeServer();
  s.updateTurns([{ turnId: 1, speaker: 'Stan James', text: 'Hello there' }]);
  assert.equal(open(s, 'Stan James').settled, false);
  s.updateTurns([
    { turnId: 1, speaker: 'Stan James', text: 'Hello there' },
    { turnId: 2, speaker: 'Stan James', text: 'Next thing' },
  ]);
  assert.deepEqual(s.heard, ['Stan James: Hello there']);
});
