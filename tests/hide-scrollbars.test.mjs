// No scroll bars anywhere in the app (2026-12-16): every window's page links
// renderer/scrollbars.css, and Bot Settings in the app window is not a second
// scroll area inside the page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const RENDERER = join(dirname(fileURLToPath(import.meta.url)), '..', 'electron-app', 'renderer');

test('every window page links scrollbars.css', () => {
  const pages = readdirSync(RENDERER).filter((f) => f.endsWith('.html'));
  assert.ok(pages.length >= 5, `found only ${pages.length} pages`);
  const missing = pages.filter((f) => !/<link[^>]+href="scrollbars\.css"/.test(readFileSync(join(RENDERER, f), 'utf8')));
  assert.deepEqual(missing, [], `pages without scrollbars.css: ${missing.join(', ')}`);
});

test('scrollbars.css hides the bars both ways', () => {
  const css = readFileSync(join(RENDERER, 'scrollbars.css'), 'utf8');
  assert.match(css, /scrollbar-width:\s*none/);
  assert.match(css, /::-webkit-scrollbar\s*\{[^}]*display:\s*none/);
});

test('Bot Settings caps its own height only outside the app window', () => {
  const js = readFileSync(join(RENDERER, 'panel.js'), 'utf8');
  assert.match(js, /if \(screen === settingsScreen && !HOSTED\) \{[\s\S]{0,900}settingsScreen\.style\.overflowY = 'auto'/);
});
