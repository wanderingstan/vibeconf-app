// Meet's waiting room now has a "Chat with everyone" button of its own. The
// provider used the chat toggle as proof of admission, so a bot two seconds into
// the lobby was marked "in call": the app window swapped Cancel for Leave, and
// Leave ran a normal leave from the lobby (Call 2 on the Mac mini, 2026-12-15).
//
// inCallToolbarPresent is a renderer function, so it is lifted out of the
// provider source and run against a fake page holding just the aria-labels the
// bot's own [CC-diag] logged.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { MEET } = require('../packages/calls/providers/meet-selectors.js');
const src = readFileSync(new URL('../packages/calls/providers/google-meet-provider.js', import.meta.url), 'utf8');

const start = src.indexOf('function inCallToolbarPresent()');
const body = src.slice(start, src.indexOf('\n}\n', start) + 2);
const make = new Function('MEET', 'document', `${body}\nreturn inCallToolbarPresent;`);

// A page that answers querySelector for selectors of the form [aria-label^="X" i].
function page(labels) {
  return {
    querySelector(sel) {
      const prefixes = [...sel.matchAll(/aria-label\^="([^"]+)"/g)].map((m) => m[1].toLowerCase());
      return labels.some((l) => prefixes.some((p) => l.toLowerCase().startsWith(p))) ? {} : null;
    },
  };
}

// Logged in the waiting room at 19:27:58, while the bot was not yet admitted.
const LOBBY = ['Reframe', 'Backgrounds and effects', 'More options for Alice', 'Audio settings',
  'Turn off microphone', 'Video settings', 'Turn off camera', 'More options', 'Leave call',
  'Chat with everyone'];

test('the waiting room, chat button and all, is not the call', () => {
  assert.equal(make(MEET, page(LOBBY))(), false);
});

test('People proves admission on its own', () => {
  assert.equal(make(MEET, page([...LOBBY, 'People'])) (), true);
});

test('chat proves admission beside a control only the call has', () => {
  for (const extra of ['Raise hand (ctrl + alt + h)', 'Present now', 'Send a reaction', 'Turn on captions']) {
    assert.equal(make(MEET, page([...LOBBY, extra]))(), true, extra);
  }
});
