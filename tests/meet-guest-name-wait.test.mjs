// meet-guest-name-wait.test.mjs: the "Your name" field hides behind Meet's
// sign-in-or-guest dialog.
//
// 2026-12-11 live 2-bot run: autoJoin looked for the name field once, 3 s in,
// while Meet's "sign in ... or continue as a guest" dialog was still up. It
// found nothing and warned; the modal sweep clicked "Continue as guest" a
// second later; the join clicked "Join now" with the field empty; and both bots
// sat on the pre-join screen without ever asking to be admitted.
//
// These run the provider's REAL clickContinueAsGuest and findNameInput,
// sliced out of the source, against a fake page where the field only appears
// once the dialog's button is clicked.
//
// Run: node --test tests/meet-guest-name-wait.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const provider = readFileSync(join(root, 'packages/calls/providers/google-meet-provider.js'), 'utf8');
const { MEET } = require('../packages/calls/providers/meet-selectors.js');

// The two functions plus the constant between them, exactly as shipped.
const start = provider.indexOf('function clickContinueAsGuest()');
const end = provider.indexOf('let _lastModalDumpAt');
assert.ok(start > 0 && end > start, 'clickContinueAsGuest/findNameInput not found where expected');
const SRC = provider.slice(start, end);

// A pre-join page. With `guestDialog`, the field is absent until "Continue as
// guest" is clicked, and then shows up `renderMs` later, as Meet does.
function page({ guestDialog, renderMs = 300, field = true }) {
  const visible = { offsetParent: {}, getBoundingClientRect: () => ({ width: 10, height: 10 }) };
  const state = { dialogUp: guestDialog, fieldUp: field && !guestDialog, clicks: 0 };
  const input = { placeholder: 'Your name' };
  const guestBtn = {
    ...visible,
    textContent: 'Continue as guest →',
    getAttribute: () => '',
    click() {
      state.clicks++;
      state.dialogUp = false;
      if (field) setTimeout(() => { state.fieldUp = true; }, renderMs);
    },
  };
  const dialog = {
    ...visible,
    querySelectorAll: () => [guestBtn, { ...visible, textContent: 'Sign in with Google', getAttribute: () => '', click() {} }],
  };
  const document = {
    querySelector: (sel) => (state.fieldUp && MEET.join.nameInputs.includes(sel) ? input : null),
    querySelectorAll: (sel) => (sel === MEET.modals.anyDialog && state.dialogUp ? [dialog] : []),
  };
  const ctx = {
    document, MEET, console: { log() {}, warn() {} },
    isVisible: (el) => !!el && el.offsetParent !== null,
    delay: (ms) => new Promise((r) => setTimeout(r, ms)),
    Date, setTimeout,
  };
  runInNewContext(SRC + '\nthis.findNameInput = findNameInput; this.NAME_INPUT_WAIT_MS = NAME_INPUT_WAIT_MS;', ctx);
  return { ctx, state, input };
}

test('guest mode: clicks "Continue as guest", then finds the field that renders after it', async () => {
  const { ctx, state, input } = page({ guestDialog: true });
  const found = await ctx.findNameInput({ wait: true });
  assert.equal(found, input, 'must return the name field, not give up while the dialog is up');
  assert.equal(state.clicks, 1, 'clicks the guest button exactly once');
});

test('guest mode with no dialog: the field is there at once, no clicks, no wait', async () => {
  const { ctx, state, input } = page({ guestDialog: false });
  const t0 = Date.now();
  assert.equal(await ctx.findNameInput({ wait: true }), input);
  assert.equal(state.clicks, 0);
  assert.ok(Date.now() - t0 < 100);
});

test('account mode: one look, no wait, and never clicks "Continue as guest"', async () => {
  const { ctx, state } = page({ guestDialog: true });
  const t0 = Date.now();
  assert.equal(await ctx.findNameInput({ wait: false }), null);
  assert.equal(state.clicks, 0, 'a signed-in join must not be downgraded to guest');
  assert.ok(Date.now() - t0 < 100, 'account joins are not slowed down');
});

test('guest mode where the field never comes: gives up after the wait, not forever', async () => {
  const { ctx } = page({ guestDialog: true, field: false });
  ctx.NAME_INPUT_WAIT_MS; // sanity: the constant is exported into the context
  const t0 = Date.now();
  assert.equal(await ctx.findNameInput({ wait: true }), null);
  const took = Date.now() - t0;
  assert.ok(took >= ctx.NAME_INPUT_WAIT_MS - 50 && took < ctx.NAME_INPUT_WAIT_MS + 1500,
    `should stop near the ${ctx.NAME_INPUT_WAIT_MS}ms deadline (took ${took}ms)`);
});
