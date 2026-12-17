// captions-popup.test.mjs: Meet's new captions control (2026-10-22).
//
// Meet replaced its "Turn on captions" / "Turn off captions" toolbar toggle
// with a "Captions and translation" button that opens a pop-up; the toggle is
// inside it ("Turn on captions" / "Turn off live captions"). The old code never
// found a button to click (the bot sat deaf for 60s, then escalated) and, once
// a person turned captions on, never saw them as on, so the 🙉 face stayed.
// The toolbar button's aria-pressed is the state now. These run the real
// helpers against a fake page shaped like the live one (inspected on Charlie's
// call, cgj-kfzh-yvy).
//
// Run: node --test tests/captions-popup.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { MEET } = require('../packages/calls/providers/meet-selectors.js');
const src = readFileSync(new URL('../packages/calls/providers/google-meet-provider.js', import.meta.url), 'utf8');
const START = src.indexOf("// ── Captions: Meet's old toggle and its new pop-up");
const END = src.indexOf('// The last-resort aria-label match for the JOIN button.');
assert.ok(START > 0 && END > START, 'could not slice the caption helpers');

// A button with real attributes. `attrs` are copied from Meet's DOM.
function fakeButton(attrs, onClick) {
  return {
    getAttribute: (a) => (a in attrs ? attrs[a] : null),
    hasAttribute: (a) => a in attrs,
    click: onClick,
  };
}

// The pop-up's three buttons, as the session log's DOM sample shows them
// (bot2 on vibeconf-stan, 2026-12-16 10:59:55, "Captions and translation"
// dialog): the toggle carries no aria-haspopup; the translation and settings
// buttons open further UI.
const SAMPLE_BUTTONS = [
  { 'aria-label': 'Turn on captions', 'aria-keyshortcuts': 'c shift+c', jsname: 'RrG0hf' },
  { 'aria-label': 'Turn on speech translation', 'aria-haspopup': 'menu' },
  { 'aria-label': 'Open speech translation settings', 'aria-haspopup': 'dialog' },
];

function newMeet({ on = false, label = 'Captions and translation', icon = 'translate_cc',
  autoOpened = false, dialogTitle = label } = {}) {
  // `open` is whether the pop-up is on screen; `expanded` is what the toolbar
  // button says. Meet's own auto-opened pop-up leaves the button unexpanded.
  const page = { on, open: autoOpened, expanded: false, toolbarClicks: 0, toggleClicks: 0, escapes: 0 };
  const toolbar = {
    getAttribute: (a) => ({ 'aria-pressed': String(page.on), 'aria-expanded': String(page.expanded), 'aria-label': label })[a] ?? null,
    querySelector: (s) => (s === 'i' ? { textContent: icon } : null),
    click: () => { page.toolbarClicks++; page.open = !page.open; page.expanded = page.open; },
  };
  const buttons = SAMPLE_BUTTONS.map((attrs, i) => fakeButton(
    i === 0 ? { ...attrs, 'aria-label': page.on ? 'Turn off live captions' : 'Turn on captions' } : attrs,
    i === 0 ? () => { page.toggleClicks++; page.on = !page.on; } : () => { throw new Error('clicked ' + attrs['aria-label']); },
  ));
  const dialog = {
    getAttribute: (a) => (a === 'aria-label' ? dialogTitle : a === 'role' ? 'dialog' : null),
    querySelectorAll: (s) => (s === 'button' ? buttons : []),
    dispatchEvent: (e) => { if (e.type === 'keydown' && e.key === 'Escape') { page.escapes++; page.open = false; page.expanded = false; } },
  };
  const document = {
    querySelectorAll: (s) => {
      if (s === 'button[aria-haspopup="dialog"][aria-pressed]') return [toolbar];
      if (s === '[role="dialog"]') return page.open ? [dialog] : [];
      return [];
    },
    querySelector: (s) => (s === `button[aria-label="${MEET.captions.toolbarLabelEn}"]` && label === MEET.captions.toolbarLabelEn ? toolbar : null),
  };
  class KeyboardEvent { constructor(type, init) { this.type = type; Object.assign(this, init); } }
  const helpers = new Function('MEET', 'document', 'findByAriaLabel', 'console', 'setTimeout', 'KeyboardEvent', `
    ${src.slice(START, END)}
    return { captionsState, captionsToggleAvailable, setCaptions, findCaptionsToolbarButton, findCaptionsPopup, closeCaptionsPopup };
  `)(MEET, document, () => null, { log() {}, warn() {} }, setTimeout, KeyboardEvent);
  return { page, dialog, ...helpers };
}

test('the toolbar button\'s aria-pressed is the captions state', () => {
  assert.equal(newMeet({ on: false }).captionsState(), 'off');
  assert.equal(newMeet({ on: true }).captionsState(), 'on');
  assert.equal(newMeet().captionsToggleAvailable(), true);
});

test('found by its icon, so a localized label still works', () => {
  const m = newMeet({ label: 'Subtítulos y traducción', icon: 'translate_cc' });
  assert.ok(m.findCaptionsToolbarButton());
  assert.equal(m.captionsState(), 'off');
});

test('turning captions on: open the pop-up, click its toggle, close the pop-up', async () => {
  const m = newMeet({ on: false });
  assert.equal(await m.setCaptions(true), true);
  assert.equal(m.page.on, true);
  assert.equal(m.page.toggleClicks, 1);
  assert.equal(m.page.open, false, 'the pop-up is closed again');
  assert.equal(m.captionsState(), 'on');
});

test('already on: nothing is clicked, so captions can never be toggled the wrong way', async () => {
  const m = newMeet({ on: true });
  assert.equal(await m.setCaptions(true), false);
  assert.equal(m.page.toolbarClicks + m.page.toggleClicks, 0);
});

test('turning captions off (the stall recovery\'s first half) uses the same pop-up', async () => {
  const m = newMeet({ on: true });
  assert.equal(await m.setCaptions(false), true);
  assert.equal(m.page.on, false);
  assert.equal(m.page.open, false);
});

test('every caption check in the provider goes through the helpers', () => {
  // Outside the helpers and the diagnostics dump, nothing reads the old labels directly.
  const rest = src.slice(0, START) + src.slice(END).replace(/function dumpCaptionDiagnostics[\s\S]*?\n}\n/, '');
  const direct = rest.split('\n').filter((l) => /MEET\.captions\.(enable|disable)Label|MEET\.captions\.onSelector/.test(l)
    && !/inCallUI|findByAriaLabel\(MEET\.captions\.(enable|disable)LabelEn\) \|\|$/.test(l));
  assert.deepEqual(direct.filter((l) => !/^\s+findByAriaLabel\(MEET\.captions\.(enable|disable)LabelEn\) \|\|$/.test(l)), []);
});

// 2026-12-16, bot2 on vibeconf-stan: Meet opened the "Captions and translation"
// pop-up by itself on admission. setCaptions saw the toolbar button
// unexpanded, clicked it (closing Meet's pop-up), and logged "captions pop-up
// opened but its toggle was not found"; the pop-up was then reported to the
// agent as an unhandled Meet dialog. An open pop-up is used as it is.
test('Meet\'s own auto-opened pop-up: use its "Turn on captions", then close it', async () => {
  const m = newMeet({ on: false, autoOpened: true });
  assert.ok(m.findCaptionsPopup(), 'the auto-opened pop-up is recognised');
  assert.equal(await m.setCaptions(true), true);
  assert.equal(m.page.on, true);
  assert.equal(m.page.toggleClicks, 1, 'the "Turn on captions" button was clicked');
  assert.equal(m.page.toolbarClicks, 0, 'the toolbar button was not clicked, which would have closed the pop-up first');
  assert.equal(m.page.open, false, 'the pop-up is closed afterwards');
  assert.equal(m.page.escapes, 1, 'closed with Escape, since the toolbar button never said it was expanded');
});

test('the pop-up is recognised by its captions toggle even under another title', async () => {
  const m = newMeet({ on: false, autoOpened: true, dialogTitle: 'Subtítulos y traducción' });
  assert.ok(m.findCaptionsPopup());
  assert.equal(await m.setCaptions(true), true);
  assert.equal(m.page.on, true);
  assert.equal(m.page.open, false);
});

test('the dialog sweeper treats the captions pop-up as known, and closes it once captions are on', () => {
  // dismissBlockingModals must ask about the pop-up before its unknown-dialog
  // report, or Meet's auto-opened pop-up reaches the agent as "unhandled".
  const body = src.slice(src.indexOf('function dismissBlockingModals('));
  const known = body.indexOf('captionsPopup === document.querySelector(MEET.modals.anyDialog)');
  const report = body.indexOf("sendStatus('Notice: an unhandled Meet dialog appeared");
  assert.ok(known > 0 && known < report, 'the captions pop-up is checked before the unhandled-dialog notice');

  const m = newMeet({ on: true, autoOpened: true });
  assert.equal(m.closeCaptionsPopup(), true);
  assert.equal(m.page.open, false);
});
