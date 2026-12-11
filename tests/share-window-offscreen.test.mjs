// share-window-offscreen.test.mjs: the shareWindowOffscreen preference renders
// the whiteboard share window offscreen and never shows it.
//
// Why: with the bot's macOS account logged in but not at the screen, a normal
// share window stops drawing and the share goes blank; an offscreen one keeps
// ~30 fps (measured on the mini, 2026-12-11). main.js is not importable, so
// this checks the wiring in its source, as hosted-pane.test.mjs does.
// Run: node --test tests/   (or `pnpm test:unit`)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const main = readFileSync(join(root, 'electron-app/main.js'), 'utf8');
const { PREFERENCES } = createRequire(import.meta.url)('../electron-app/preferences-schema.js');

test('shareWindowOffscreen is an opt-in boolean preference', () => {
  const p = PREFERENCES.shareWindowOffscreen;
  assert.ok(p, 'shareWindowOffscreen missing from preferences-schema.js');
  assert.equal(p.type, 'boolean');
  assert.equal(p.default, false);
  assert.match(p.description, /offscreen/i);
});

test('the share window reads the preference and renders offscreen at 30 fps', () => {
  const fn = /function createWhiteboardWindow\([\s\S]*?\n\}\n/.exec(main);
  assert.ok(fn, 'createWhiteboardWindow not found');
  const body = fn[0];
  assert.match(body, /store\.get\('shareWindowOffscreen'\) === true/);
  assert.match(body, /offscreen: shareWindowOffscreen/);
  assert.match(body, /setFrameRate\(30\)/);
  assert.match(body, /if \(shareWindowVisible && !shareWindowOffscreen\) win\.showInactive\(\)/);
});

test('an offscreen share window is never shown by the toggle or by navigate', () => {
  assert.match(main, /if \(shareWindowOffscreen\) \{\s*return \{ ok: false, error: 'The share window renders offscreen/);
  assert.match(main, /if \(!shareWindowOffscreen\) \{ try \{ whiteboardWindow\.showInactive\(\); \}/);
});
