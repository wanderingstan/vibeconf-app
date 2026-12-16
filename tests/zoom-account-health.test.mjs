// zoom-account-health.test.mjs: a bot signed out of Zoom says so (#963).
// Zoom still works as a guest, so this is a downgrade the owner should know
// about (the guest page and its reCAPTCHA come back, #318), not an outage.
// The state rules are session-account-watch.js, tested with Slack's.
//
// Run: node --test tests/zoom-account-health.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const main = readFileSync(join(root, 'electron-app/main.js'), 'utf8');
const panel = readFileSync(join(root, 'electron-app/renderer/panel.js'), 'utf8');

test('Zoom is watched like Slack', () => {
  assert.match(main, /'zoom': \{ name: 'Zoom', signedIn: \(sess\) => isSignedInToZoom\(sess\)/);
});

test('the cookie read is tri-state', () => {
  const fn = main.slice(main.indexOf('async function isSignedInToZoom('));
  assert.match(fn.slice(0, 400), /catch \{\n\s*return null;/);
});

test('the panel poll checks it, and a deliberate sign-out forgets it', () => {
  assert.match(main, /checkSessionAccount\('zoom', 'panel', signedIn\)/);
  const out = main.slice(main.indexOf("ipcMain.handle('zoom-sign-out'"));
  assert.match(out.slice(0, 1200), /forgetSessionAccount\('zoom'\)/);
});

test('the panel says it joins as a guest until signed in again', () => {
  const fn = panel.slice(panel.indexOf('async function refreshZoomIdentity('));
  assert.match(fn.slice(0, 1800), /'⚠ Signed out of Zoom\. It joins as a guest until you sign in again\.'/);
  assert.match(fn.slice(0, 1800), /problem \? 'Sign in again'/);
});
