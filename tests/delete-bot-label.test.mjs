// "Delete Alice…", not "Delete Unnamed bot…" (2026-12-16). The delete button at
// the bottom of Bot Settings (app window only) is built once by
// setupHostedDelete, before the bot's name has loaded, so its label kept the
// "Unnamed bot" placeholder while the heading above it said "Alice Settings".
// It now follows every name change, through the same choke point as the
// heading and the setup-call button.
//
// Run: node --test tests/delete-bot-label.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const panel = readFileSync(new URL('../electron-app/renderer/panel.js', import.meta.url), 'utf8');
const body = (name) => {
  const start = panel.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} not found`);
  const open = panel.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < panel.length; i++) {
    if (panel[i] === '{') depth++;
    else if (panel[i] === '}' && --depth === 0) return panel.slice(start, i + 1);
  }
  throw new Error(`${name}: unbalanced`);
};

test('updateDeleteBotLabel writes the current name, with a fallback', () => {
  const btn = { textContent: 'Delete Unnamed bot…' };
  const run = (currentBotName) => new Function('document', 'currentBotName', `${body('updateDeleteBotLabel')}\nupdateDeleteBotLabel();`)(
    { getElementById: (id) => (id === 'deleteBotBtn' ? btn : null) }, currentBotName);
  run('Alice');
  assert.equal(btn.textContent, 'Delete Alice…');
  run('');
  assert.equal(btn.textContent, 'Delete this bot…');
  // No button (a bot in its own window, or the default bot): nothing to do.
  assert.doesNotThrow(() => new Function('document', 'currentBotName', `${body('updateDeleteBotLabel')}\nupdateDeleteBotLabel();`)(
    { getElementById: () => null }, 'Alice'));
});

test('every name change refreshes it, alongside the heading', () => {
  assert.match(body('updateBotNameBig'), /updateSettingsHeading\(\);[\s\S]*updateDeleteBotLabel\(\);/);
});

test('the button gets the id, and its label once built, not a snapshot', () => {
  const fn = body('setupHostedDelete');
  assert.match(fn, /btn\.id = 'deleteBotBtn';/);
  assert.match(fn, /container\.append\(zone\);\s*\n\s*updateDeleteBotLabel\(\);/);
  assert.doesNotMatch(fn, /const label = \(\) =>/);
});
