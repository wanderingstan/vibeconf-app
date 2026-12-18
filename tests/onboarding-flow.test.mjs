// onboarding-flow.test.mjs — the pure logic of the first-run wizard.
// Run: node --test tests/   (or `npm test`)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const {
  PERMISSIONS, STEPS, permissionsFor, normalizePermission, permissionsSummary,
  looksLikeElevenLabsKey, nextStep, prevStep, stepProgress, pickAgentBackend, pickCaptionLanguage,
} = require('../electron-app/onboarding-flow.js');
const { detectAgentClis } = require('../electron-app/agent-detect.js');

test('the wizard is as short as it can be: welcome (sign-in and permission), set up, done', () => {
  assert.deepEqual(STEPS, ['welcome', 'claude', 'done']);
  for (const gone of ['signin', 'permissions', 'logging', 'voice', 'language', 'bot']) {
    assert.ok(!STEPS.includes(gone), `${gone} is not a step of its own any more`);
  }
});

test('sign-in lives on the welcome page and says it brings the voice (#1027)', () => {
  const html = readFileSync(join(root, 'electron-app/renderer/onboarding.html'), 'utf8');
  const welcome = html.slice(html.indexOf('data-step="welcome"'), html.indexOf('data-step="claude"'));
  assert.match(welcome, /id="permList"/, 'Browser Automation sits under sign-in');
  assert.match(welcome, /id="signInBtn"/);
  assert.match(welcome, /id="calendarChk"/, 'the calendar opt-in moved with it');
  assert.match(welcome, /natural-sounding voice and sharable whiteboard\. Optional\./);
  assert.doesNotMatch(html, /id="elKey"/, 'no ElevenLabs key field');
  const js = readFileSync(join(root, 'electron-app/renderer/onboarding.js'), 'utf8');
  assert.match(js, /if \(step === 'welcome'\) \{ loadAuth\(\); loadPermissions\(\); \}/);
  assert.doesNotMatch(js, /ttsApiKey/, 'the wizard no longer reads or writes the key');
});

test('Set up holds the agent, the language and an off-by-default logs checkbox', () => {
  const html = readFileSync(join(root, 'electron-app/renderer/onboarding.html'), 'utf8');
  const setup = html.slice(html.indexOf('data-step="claude"'), html.indexOf('data-step="done"'));
  for (const id of ['agentBackend', 'captionLanguage', 'remoteLoggingChk']) assert.match(setup, new RegExp(`id="${id}"`));
  assert.doesNotMatch(setup, /id="remoteLoggingChk"[^>]*checked/, 'logs are off unless chosen');
  assert.match(setup, /Send diagnostic logs to Open Meetings/);
  const js = readFileSync(join(root, 'electron-app/renderer/onboarding.js'), 'utf8');
  assert.match(js, /set-config', 'remoteLogging', !!\$\('remoteLoggingChk'\)\?\.checked/);
  assert.match(js, /const SKIPPABLE = new Set\(\);/, 'nothing to skip: everything is optional or pre-filled');
});

test('pickAgentBackend: a saved choice, else what is installed, else Claude Code', () => {
  assert.equal(pickAgentBackend({ claude: true, codex: true }), 'claude');
  assert.equal(pickAgentBackend({ codex: true, gemini: true }), 'codex');
  assert.equal(pickAgentBackend({ gemini: true }), 'other', 'Gemini is driven as a plain MCP client');
  assert.equal(pickAgentBackend({}), 'claude', 'nothing found: the step can install Claude Code');
  assert.equal(pickAgentBackend({ claude: true }, 'codex'), 'codex', 're-running the wizard keeps the earlier choice');
  assert.equal(pickAgentBackend({ claude: true }, 'bogus'), 'claude');
});

test("pickCaptionLanguage: saved, else the computer's languages (exact, then same base), else English", () => {
  const opts = ['en-US', 'en-GB', 'de-DE', 'es-ES', 'es-MX', 'pt-BR'];
  assert.equal(pickCaptionLanguage(['en-GB'], opts), 'en-GB');
  assert.equal(pickCaptionLanguage(['de-AT', 'en-US'], opts), 'de-DE', 'same base language');
  assert.equal(pickCaptionLanguage(['de'], opts), 'de-DE');
  assert.equal(pickCaptionLanguage(['es_MX'], opts), 'es-MX', 'underscore tags too');
  assert.equal(pickCaptionLanguage(['sv-SE', 'pt-PT'], opts), 'pt-BR', 'first language with any match');
  assert.equal(pickCaptionLanguage(['sv-SE'], opts), 'en-US');
  assert.equal(pickCaptionLanguage(['de-DE'], opts, 'es-ES'), 'es-ES', 'a saved choice wins');
  assert.equal(pickCaptionLanguage(['de-DE'], opts, 'xx-XX'), 'de-DE', 'unless the wizard cannot show it');
});

test('detectAgentClis: install folders first, then one login-shell lookup for the rest', async () => {
  const asked = [];
  const found = await detectAgentClis({
    detectClaude: async () => ({ installed: true }),
    exists: (p) => p.endsWith('/codex'),
    shellLookup: async (names) => { asked.push(...names); return new Set(names.filter((n) => n === 'gemini')); },
  });
  assert.deepEqual(found, { claude: true, codex: true, gemini: true });
  assert.deepEqual(asked, ['gemini'], 'codex was found on disk, so only gemini goes to the shell');
  const none = await detectAgentClis({ detectClaude: async () => { throw new Error('boom'); }, exists: () => false, shellLookup: async () => new Set() });
  assert.deepEqual(none, { claude: false, codex: false, gemini: false });
});

test('the app window menu has Setup Assistant again', () => {
  // The bots' own menu had it, but bots run headless under the app window, so
  // it was never shown. The supervisor relays to the selected bot, as for Settings.
  const sup = readFileSync(join(root, 'electron-app/supervisor-app.js'), 'utf8');
  assert.match(sup, /label: 'Setup Assistant…', enabled: !!relay\.port, click: \(\) => openSetupAssistant\(\)/);
  assert.match(sup, /channel: 'open-onboarding'/);
  const main = readFileSync(join(root, 'electron-app/main.js'), 'utf8');
  assert.match(main, /ipcMain\.handle\('open-onboarding', \(\) => \{ createOnboardingWindow\(\);/);
});

// Microphone and Camera were removed after testing them rather than assuming.
// On a signed build with Camera reset and Microphone explicitly DENIED, the bot
// joined a Meet, rendered its avatar and was heard speaking by a human: the
// virtual mic is an AudioContext and the virtual camera is a <canvas>, and
// getUserMedia is intercepted before Chromium ever opens a device. Two prompts
// that bought nothing, shown to a first-time user before the wizard had
// explained anything. Don't add them back without repeating that test.
test('no permission is required, and mic/camera/screen are gone entirely', () => {
  assert.deepEqual(PERMISSIONS.filter((p) => p.required).map((p) => p.key), []);
  assert.deepEqual(PERMISSIONS.map((p) => p.key).sort(), ['automation']);
});

// Every permission row must be one the OS can actually answer. A row we can't
// evaluate either states something untrue or sits permanently indeterminate,
// and the user has no way to tell which — both were seen on Windows in beta4.
test('permissions are filtered to the platforms that can answer them', () => {
  assert.deepEqual(permissionsFor('darwin').map((p) => p.key), ['automation']);

  // The survivor is macOS-only, so every other platform now has an EMPTY
  // list. That's correct, not a bug: the automation probe shells osascript,
  // which Windows doesn't have.
  assert.deepEqual(permissionsFor('win32'), []);
  assert.deepEqual(permissionsFor('linux'), [], 'no media permission API on Linux');
});

// An empty list must render as a sentence, not as a blank step that looks broken.
test('the welcome page shows no permission row where there is nothing to grant', () => {
  const js = readFileSync(join(root, 'electron-app/renderer/onboarding.js'), 'utf8');
  const fn = js.slice(js.indexOf('async function loadPermissions'));
  assert.match(fn.slice(0, 900), /if \(!state\.rows\?\.length\) return;/);
});

test('a platform with no answerable permissions does not wedge the wizard', () => {
  // The failure this prevents: rows that can never be granted would leave
  // allRequiredGranted false forever, so Finish never unlocks.
  const linux = permissionsSummary({}, { platform: 'linux' });
  assert.deepEqual(linux.rows, []);
  assert.equal(linux.allRequiredGranted, true, 'nothing required is missing, so finishing is allowed');
});

test('Windows summary is empty, and says so rather than inventing rows', () => {
  const win = permissionsSummary(
    { automation: 'unknown' },
    { platform: 'win32' },
  );
  assert.deepEqual(win.rows, []);
  assert.equal(win.allRequiredGranted, true);
  assert.deepEqual(win.missingOptional, [], 'the rows are absent, not merely ungranted');
});

test('normalizePermission: granted vs needs-System-Settings vs promptable', () => {
  assert.equal(normalizePermission('automation', 'granted').granted, true);
  const denied = normalizePermission('automation', 'denied');
  assert.equal(denied.granted, false);
  assert.equal(denied.needsSystemSettings, true, 'denied requires a System Settings trip');
  const fresh = normalizePermission('automation', 'not-determined');
  assert.equal(fresh.granted, false);
  assert.equal(fresh.needsSystemSettings, false, 'not-determined can still be prompted');
  // missing/undefined status defaults to not-determined, not a crash
  assert.equal(normalizePermission('automation', undefined).status, 'not-determined');
});

test('permissionsSummary: nothing is required, so setup never blocks on a permission', () => {
  const D = { platform: 'darwin' };  // pin: these assertions are about the macOS row set
  const s1 = permissionsSummary({ automation: 'unknown' }, D);
  assert.equal(s1.allRequiredGranted, true);
  assert.deepEqual(s1.missingRequired, []);
  assert.deepEqual(s1.missingOptional.sort(), ['automation']);

  // Even granting nothing at all must leave the wizard finishable. The
  // permission left is a convenience: without automation it can't spot an
  // open Meet tab on its own, and it still joins, speaks and listens either way.
  assert.equal(permissionsSummary({}, D).allRequiredGranted, true);
  assert.deepEqual(permissionsSummary({}, D).missingRequired, []);
});

test('looksLikeElevenLabsKey: empty ok (skip → macOS TTS), sk_ ok, junk not', () => {
  assert.equal(looksLikeElevenLabsKey(''), true);
  assert.equal(looksLikeElevenLabsKey('   '), true);
  assert.equal(looksLikeElevenLabsKey('sk_0123456789abcdef'), true);
  assert.equal(looksLikeElevenLabsKey('not-a-key'), false);
  assert.equal(looksLikeElevenLabsKey('sk_short'), false);
});

test('step navigation is clamped at both ends', () => {
  assert.equal(nextStep('welcome'), 'claude');
  assert.equal(prevStep('claude'), 'welcome');
  assert.equal(prevStep('welcome'), 'welcome', 'clamped at start');
  assert.equal(nextStep('done'), 'done', 'clamped at end');
  assert.equal(nextStep('bogus'), STEPS[STEPS.length - 1]);

  const p = stepProgress('welcome');
  assert.equal(p.index, 0); assert.equal(p.isFirst, true); assert.equal(p.total, STEPS.length);
  assert.equal(stepProgress('done').isLast, true);
});

test('the last step offers one plain prompt, with a Copy button, for every agent', () => {
  // "/join-call" was a Claude Code command; a plain request maps to start_call
  // in any MCP client (Codex, Gemini, LM Studio...).
  const html = readFileSync(join(root, 'electron-app/renderer/onboarding.html'), 'utf8');
  const done = html.slice(html.indexOf('data-step="done"'));
  assert.match(done, /<code id="startPrompt"[^>]*>Start a call with Open Meetings<\/code>/);
  assert.match(done, /id="copyPromptBtn"[^>]*>Copy prompt</);
  assert.doesNotMatch(done.replace(/<!--[\s\S]*?-->/g, ''), /\/join-call/);
  const js = readFileSync(join(root, 'electron-app/renderer/onboarding.js'), 'utf8');
  assert.match(js, /navigator\.clipboard\.writeText\(text\)/);
});
