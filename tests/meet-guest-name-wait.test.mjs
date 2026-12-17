// meet-guest-name-wait.test.mjs: the "Your name" field hides behind Meet's
// sign-in-or-guest dialog.
//
// 2026-12-11 live 2-bot run: autoJoin looked for the name field once, 3 s in,
// while Meet's "sign in ... or continue as a guest" dialog was still up. It
// found nothing and warned; the modal sweep clicked "Continue as guest" a
// second later; the join clicked "Join now" with the field empty; and both bots
// sat on the pre-join screen without ever asking to be admitted.
//
// 2026-12-17 nightly on v0.8.75: Meet moved the choice out of the dialog. The
// pre-join panel itself carried "Continue as guest" and "Or sign in to join",
// with no [role=dialog] on the page. The dialog-only search found nothing, the
// field never came, and every guest bot stalled at "join button not found".
//
// These run the provider's REAL clickContinueAsGuest and findNameInput,
// sliced out of the source, against a fake page where the field only appears
// once the guest button (in a dialog, or inline on the panel) is clicked.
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
// With `inline`, the guest button sits on the page itself and no dialog exists
// (the 2026-12-17 layout); it stays rendered after the click, as a panel button
// can, so only the field appearing may stop further clicks.
function page({ guestDialog, inline = false, renderMs = 300, field = true }) {
  const visible = { offsetParent: {}, getBoundingClientRect: () => ({ width: 10, height: 10 }) };
  const gated = guestDialog || inline;
  const state = { dialogUp: guestDialog, fieldUp: field && !gated, clicks: 0 };
  const input = { placeholder: 'Your name' };
  const guestBtn = {
    ...visible,
    textContent: inline ? 'Continue as guestarrow_forward' : 'Continue as guest →',
    getAttribute: (a) => (inline && a === 'aria-label' ? 'Continue as guest' : ''),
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
    querySelectorAll: (sel) => {
      if (sel === MEET.modals.anyDialog) return state.dialogUp ? [dialog] : [];
      if (sel === 'button, [role="button"]') {
        const signIn = { ...visible, textContent: 'Sign in with Google', getAttribute: () => '', click() {} };
        return inline ? [{ ...visible, textContent: 'More options', getAttribute: () => '', click() {} }, guestBtn, signIn] : [];
      }
      return [];
    },
  };
  const ctx = {
    document, MEET, console: { log() {}, warn() {} },
    isVisible: (el) => !!el && el.offsetParent !== null,
    delay: (ms) => new Promise((r) => setTimeout(r, ms)),
    Date, setTimeout,
  };
  runInNewContext(SRC + '\nthis.findNameInput = findNameInput; this.clickContinueAsGuest = clickContinueAsGuest; this.NAME_INPUT_WAIT_MS = NAME_INPUT_WAIT_MS;', ctx);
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

test('inline layout (no dialog): clicks the panel\'s "Continue as guest", then finds the field', async () => {
  const { ctx, state, input } = page({ guestDialog: false, inline: true });
  const found = await ctx.findNameInput({ wait: true });
  assert.equal(found, input, 'the 2026-12-17 layout must not stall at "join button not found"');
  assert.equal(state.clicks, 1, 'clicks the inline guest button once, not "Sign in with Google"');
});

test('inline layout: once the field is up, the modal sweep leaves the button alone', async () => {
  const { ctx, state } = page({ guestDialog: false, inline: true, renderMs: 0 });
  assert.equal(ctx.clickContinueAsGuest(), true);
  await new Promise((r) => setTimeout(r, 20));
  for (let i = 0; i < 5; i++) assert.equal(ctx.clickContinueAsGuest(), false);
  assert.equal(state.clicks, 1, 'the sweep runs all call long and must not keep clicking');
});

test('inline layout, account mode: one look, never clicks', async () => {
  const { ctx, state } = page({ guestDialog: false, inline: true });
  assert.equal(await ctx.findNameInput({ wait: false }), null);
  assert.equal(state.clicks, 0);
});
