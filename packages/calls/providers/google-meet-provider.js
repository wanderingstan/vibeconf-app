// google-meet-provider.js — GoogleMeetProvider: the CallProvider implementation
// for Google Meet. Owns ALL Meet DOM automation (selectors via MEET, the
// caption/speaker trackers, the join/admission flow, chat/share/mic/camera).
//
// Loaded by the host's preload via require(), so it runs in the Meet page
// world (contextIsolation:false) with direct DOM access. Requiring it installs
// the DOM trackers and the auto-join flow; startGoogleMeet(host) hands it the
// values it needs from the host (bot name, join mode, config).
//
// Like every other provider it knows nothing of the wire: commands arrive as
// method calls, and everything it reports leaves as provider events
// (meetProvider.on(CALL_EVENTS.x, fn)). The preload carries both over IPC,
// as preload-zoom.js does for ZoomProvider.

const { MEET } = require('./meet-selectors');
const { CallProvider, CALL_COMMANDS, CALL_EVENTS } = require('../core/call-provider');

// What the host supplies (startGoogleMeet). Null until then.
let host = null;

// EXPERIMENT: set while a realtime session owns this bot's voice. It changes
// one thing here: whether the bot's own captions are dropped. See the caption
// loop below for why that flips with the mode. Set by setRealtimeVoice().
let realtimeMode = false;
let realtimeBotName = '';

// ---------------------------------------------------------------------------
// DOM helpers (from content-script.js)
// ---------------------------------------------------------------------------

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Visibility check: skip elements that are display:none, visibility:hidden,
// or zero-size. Meet renders accessibility live regions and stale UI shells
// off-screen, so text-walk matches frequently hit invisible nodes that look
// clickable but aren't (#175 — autoJoin matched a hidden "Ask to join" before
// the visible "Join now" and silently no-op-clicked into "waiting" forever).
function isVisible(el) {
  if (!el) return false;
  if (el.offsetParent === null && el !== document.documentElement) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return false;
  // computed-style visibility check is the last defense — display:none is
  // already caught by offsetParent, but visibility:hidden is not.
  const style = window.getComputedStyle(el);
  if (style.visibility === 'hidden') return false;
  return true;
}

function findByText(text, { exact = false } = {}) {
  if (!document.body) return null;
  const lower = text.toLowerCase();
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) {
    const nodeText = walk.currentNode.textContent.trim().toLowerCase();
    const match = exact ? nodeText === lower : nodeText.includes(lower);
    if (!match) continue;
    let el = walk.currentNode.parentElement;
    let candidate = null;
    while (el && el !== document.body) {
      if (
        el.tagName === 'BUTTON' ||
        el.getAttribute('role') === 'button' ||
        el.hasAttribute('jsaction') ||
        el.tabIndex >= 0
      ) {
        candidate = el;
        break;
      }
      el = el.parentElement;
    }
    const result = candidate || walk.currentNode.parentElement;
    if (isVisible(result)) return result;
    // Keep walking — there may be a visible match later in the document.
  }
  return null;
}

function findByAriaLabel(label) {
  // No visibility filter here — Meet's toolbar buttons can be transiently 0×0
  // during initial layout (e.g. the captions button before the bot view has
  // its final dimensions), which made isVisible() reject them and broke the
  // auto-CC enable path. Unlike findByText (where invisible-duplicate text
  // nodes are real and motivated isVisible()), aria-labeled elements in
  // Meet's DOM don't have hidden-duplicate buttons. Add a visible-only
  // variant if a future caller needs one.
  return document.querySelector(MEET.ariaLabelSelector(label));
}

// ── Captions: Meet's old toggle and its new pop-up (2026-10-22) ──
//
// Old Meet: one toolbar button, "Turn on captions" / "Turn off captions".
// New Meet: a "Captions and translation" toolbar button (aria-haspopup=dialog)
// whose aria-pressed says whether captions are on; the toggle itself is inside
// the pop-up it opens ("Turn on captions" / "Turn off live captions"). Every
// caption check goes through these three, so both versions keep working.

// The new toolbar button: by its icon (language-independent), else its label.
function findCaptionsToolbarButton() {
  for (const b of document.querySelectorAll('button[aria-haspopup="dialog"][aria-pressed]')) {
    const icon = (b.querySelector('i') && b.querySelector('i').textContent || '').trim();
    if (MEET.captions.toolbarIcons.includes(icon)) return b;
  }
  return document.querySelector(`button[aria-label="${MEET.captions.toolbarLabelEn}"]`);
}

// 'on' | 'off' | 'unknown' (no captions control at all yet).
function captionsState() {
  const toolbar = findCaptionsToolbarButton();
  if (toolbar) return toolbar.getAttribute('aria-pressed') === 'true' ? 'on' : 'off';
  if (document.querySelector(MEET.captions.onSelector)
    || findByAriaLabel(MEET.captions.disableLabelEn) || findByAriaLabel(MEET.captions.disableLabelEs)) return 'on';
  if (findByAriaLabel(MEET.captions.enableLabelEn) || findByAriaLabel(MEET.captions.enableLabelEs)) return 'off';
  return 'unknown';
}

function captionsToggleAvailable() { return captionsState() !== 'unknown'; }

// The pop-up the toolbar button opens. Meet also opens it on its own right
// after admission, with no aria-expanded on the toolbar button, so it is found
// by what it is rather than by how it was opened: a dialog titled like the
// toolbar button, or one holding a captions toggle.
const CAPTIONS_TOGGLE_LABEL_RE = /^turn (on|off)( live)? captions$|^(activar|desactivar) subt[ií]tulos$/i;
function isCaptionsToggleButton(b) {
  return CAPTIONS_TOGGLE_LABEL_RE.test((b.getAttribute('aria-label') || '').trim());
}
function isCaptionsPopup(d, toolbar = findCaptionsToolbarButton()) {
  if (!d) return false;
  const title = (d.getAttribute('aria-label') || '').trim();
  const label = toolbar && toolbar.getAttribute('aria-label');
  if (title && (title === label || title === MEET.captions.toolbarLabelEn)) return true;
  return [...d.querySelectorAll('button')].some(isCaptionsToggleButton);
}
function findCaptionsPopup(toolbar = findCaptionsToolbarButton()) {
  for (const d of document.querySelectorAll('[role="dialog"]')) {
    // A closed pop-up can stay in the DOM, hidden; only an open one counts.
    if (d.offsetParent === null) continue;
    if (typeof d.getBoundingClientRect === 'function') {
      const r = d.getBoundingClientRect();
      if (!r.width || !r.height) continue;
    }
    if (isCaptionsPopup(d, toolbar)) return d;
  }
  return null;
}

// The toggle inside the pop-up: the button labelled "Turn on captions" /
// "Turn off live captions"; failing that, its first button that opens nothing
// (the translation and settings buttons both declare aria-haspopup).
function findCaptionsPopupToggle(toolbar) {
  const d = findCaptionsPopup(toolbar);
  if (!d) return null;
  const buttons = [...d.querySelectorAll('button')];
  return buttons.find(isCaptionsToggleButton)
    || buttons.find((b) => !b.hasAttribute('aria-haspopup'))
    || null;
}

// Close the pop-up the way a person would: the toolbar button that opened it
// when it says it is expanded, otherwise Escape (Meet's own auto-opened pop-up
// leaves the button unexpanded, and clicking it then could open a second one).
function closeCaptionsPopup(toolbar = findCaptionsToolbarButton()) {
  const d = findCaptionsPopup(toolbar);
  if (!d) return false;
  if (toolbar && toolbar.getAttribute('aria-expanded') === 'true') { toolbar.click(); return true; }
  try {
    const esc = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
    d.dispatchEvent(new KeyboardEvent('keydown', esc));
    d.dispatchEvent(new KeyboardEvent('keyup', esc));
  } catch (e) {
    console.warn('[electron-meet] [CC] could not send Escape to the captions pop-up: ' + e.message);
    return false;
  }
  return true;
}

let captionsPopupInUse = 0;
// Turn captions on or off. Does nothing when they already are, so it can never
// toggle them the wrong way. Resolves to whether it acted. Uses the pop-up if
// it is already open (Meet opens it by itself after admission), and always
// closes it afterwards: nobody in the bot's window is reading it.
function setCaptions(on) {
  const state = captionsState();
  if (state === (on ? 'on' : 'off')) return Promise.resolve(false);
  const toolbar = findCaptionsToolbarButton();
  if (!toolbar) {
    const btn = on
      ? (findByAriaLabel(MEET.captions.enableLabelEn) || findByAriaLabel(MEET.captions.enableLabelEs))
      : (findByAriaLabel(MEET.captions.disableLabelEn) || findByAriaLabel(MEET.captions.disableLabelEs));
    if (!btn) return Promise.resolve(false);
    btn.click();
    return Promise.resolve(true);
  }
  captionsPopupInUse++;
  return new Promise((resolve) => {
    const alreadyOpen = toolbar.getAttribute('aria-expanded') === 'true' || !!findCaptionsPopup(toolbar);
    if (!alreadyOpen) toolbar.click();
    let tries = 0;
    const step = () => {
      const toggle = findCaptionsPopupToggle(toolbar);
      if (!toggle && ++tries < 20) { setTimeout(step, 150); return; }
      if (toggle) toggle.click();
      else console.warn('[electron-meet] [CC] captions pop-up opened but its toggle was not found');
      let closeTries = 0;
      const close = () => {
        if (!findCaptionsPopup(toolbar)) { resolve(!!toggle); return; }
        if (closeTries++ >= 3) {
          console.warn('[electron-meet] [CC] captions pop-up is still open after', closeTries - 1, 'attempt(s) to close it');
          resolve(!!toggle);
          return;
        }
        closeCaptionsPopup(toolbar);
        setTimeout(close, 250);
      };
      setTimeout(close, 250);
    };
    setTimeout(step, alreadyOpen ? 0 : 150);
  }).finally(() => { captionsPopupInUse--; });
}

// The last-resort aria-label match for the JOIN button. `joinLabel` is "Join",
// and ariaLabelSelector is a SUBSTRING match, so a naive query also returns
// Meet's "Other ways to join" expander — clicking it opens a submenu and the
// bot never joins. Return the first substring match that is NOT one of the
// known decoys.
function findByJoinAriaLabel() {
  const decoy = MEET.join.joinAriaDecoyRe;
  for (const el of document.querySelectorAll(MEET.ariaLabelSelector(MEET.join.joinLabel))) {
    const label = (el.getAttribute('aria-label') || '').trim();
    if (decoy.test(label)) continue;
    return el;
  }
  return null;
}

// Auto-dismiss Meet's one-time onboarding/info modals that block the bot's join
// flow and button detection (#227, #240). Meet shows a whole FAMILY of these —
// "Others may see your video differently", "Your screen may not appear to others
// the way it appears for you", and more — each dismissed by a single "Got it"
// button. Enumerating every heading is a losing game (they change, and an
// uncaught one likely contributed to #240's cold-join failures), so this is a
// CATCH-ALL: in Meet, a visible "Got it" button is always a dismissible info
// modal, so we click any we find. The recording-consent dialog (#130) uses
// Leave / Join now (not "Got it"), so it's unaffected. Returns true if dismissed.
// A dialog's "just make this go away" control. Text and aria-label only — the
// jsname attributes Meet ships are minified build output and change whenever
// Google rebuilds, which is exactly how this file lost speaker detection once
// already.
function findCloseAffordance(dlg, isClose = (label) => MEET.modals.closeTexts.includes(label)) {
  return [...dlg.querySelectorAll('button, [role="button"]')].find((b) => {
    const lbl = (b.textContent || '').trim().toLowerCase();
    const aria = (b.getAttribute('aria-label') || '').trim().toLowerCase();
    return (isClose(lbl, b) || isClose(aria, b)) && isVisible(b);
  }) || null;
}

const KNOWN_MODAL_HEADINGS = MEET.modals.knownHeadings; // for clearer logging only — NOT a gate
// Set when the bot clicks "Continue as guest". Meet pops that dialog up when a
// signed-out visitor interacts with the name field, which can be mid-typing: it
// takes focus, and Meet keeps only the characters it saw by then (a bot joined
// as "Gue", 2026-12-12). The join loop retypes the name before clicking Join.
let _guestDialogClicked = false;
// Signed-out pre-join: "sign in ... or continue as a guest". A bot that isn't
// signed in can only continue as a guest, so pick that. Signed-in bots never
// see this dialog, so it can't downgrade an account join. Called from the modal
// sweep AND from autoJoin's name step: the "Your name" field only exists once
// this dialog is gone, so the join flow can't leave it to the sweep's timing.
//
// Two layouts. Until 2026-12-15 the choice came as a dialog. From 2026-12-17
// Meet also puts it inline on the pre-join panel ("Continue as guest", then
// "Or sign in to join"), with no dialog anywhere, and guest joins stalled at
// "join button not found" because only dialogs were searched. So: a dialog's
// button first, then the same button anywhere on the page, but only while the
// "Your name" field is absent. The field is what the button reveals, so once it
// is up the inline button has done its job, and the modal sweep (which runs all
// call long) can't keep clicking it.
function clickContinueAsGuest() {
  const want = MEET.modals.continueAsGuestText;
  // startsWith, not ===: the visible label carries an arrow ("Continue as guest →").
  const isGuestBtn = (b) =>
    (b.getAttribute('aria-label') || '').trim().toLowerCase().startsWith(want) ||
    (b.textContent || '').trim().toLowerCase().startsWith(want);
  const gdlg = [...document.querySelectorAll(MEET.modals.anyDialog)].find(isVisible);
  let btn = gdlg
    ? [...gdlg.querySelectorAll('button, [role="button"]')].filter(isVisible).find(isGuestBtn)
    : null;
  let where = 'the sign-in-or-guest dialog';
  if (!btn && !MEET.join.nameInputs.some((sel) => document.querySelector(sel))) {
    btn = [...document.querySelectorAll('button, [role="button"]')].filter(isVisible).find(isGuestBtn) || null;
    where = 'the pre-join panel (inline)';
  }
  if (!btn) return false;
  btn.click();
  _guestDialogClicked = true;
  console.log(`[electron-meet] Clicked "Continue as guest" on ${where}`);
  return true;
}

// The guest pre-join "Your name" field. Meet now puts the sign-in-or-guest
// dialog in front of it, so in guest mode a single look 3 s in found nothing:
// the bot warned, the sweep clicked "Continue as guest" a second later, and the
// join went ahead with the field empty, which leaves the bot on the pre-join
// screen without ever asking to be admitted (2026-12-11). So: clear the dialog
// here, and give the field time to render. Account mode has no such field
// (#170), so it gets one look and no wait.
const NAME_INPUT_WAIT_MS = 10000;
async function findNameInput({ wait }) {
  const deadline = Date.now() + (wait ? NAME_INPUT_WAIT_MS : 0);
  for (;;) {
    const input = MEET.join.nameInputs.map((sel) => document.querySelector(sel)).find(Boolean) || null;
    if (input) return input;
    if (wait && clickContinueAsGuest()) { await delay(500); continue; }
    if (Date.now() >= deadline) return null;
    await delay(250);
  }
}

let _lastModalDumpAt = 0;
// #141: distinct dialog titles we've already sampled — one DOM dump each.
const _unknownModalDumped = new Set();
function dismissBlockingModals({ captionsMode = false } = {}) {
  // Leave the popup alone while setCaptions is using its toggle.
  if (captionsMode && !captionsPopupInUse) {
    for (const captionDialog of document.querySelectorAll('[role="dialog"]')) {
      const title = captionDialog.getAttribute('aria-label') || '';
      if (!isVisible(captionDialog) || !/captions and translation/i.test(title + ' ' + captionDialog.textContent)) continue;
      const close = findCloseAffordance(captionDialog, (label, button) =>
        /^(close|dismiss)( (dialog|captions and translation))?$/.test(label) && button.closest('[role="dialog"]') === captionDialog);
      if (!close) continue;
      close.click();
      return true;
    }
  }

  // Click any visible "Got it" button (label may be nested in a span; match by
  // text or aria-label across all candidates).
  const clickables = document.querySelectorAll('button, [role="button"]');
  for (const el of clickables) {
    const label = (el.textContent || '').trim().toLowerCase();
    const aria = (el.getAttribute('aria-label') || '').trim().toLowerCase();
    if ((label === MEET.modals.gotItText || aria === MEET.modals.gotItText) && isVisible(el)) {
      el.click();
      const bodyText = (document.body && document.body.textContent || '').toLowerCase();
      const known = KNOWN_MODAL_HEADINGS.find((h) => bodyText.includes(h));
      console.log('[electron-meet] Dismissed info modal via "Got it"' +
        (known ? ' (' + known + ')' : ' (unrecognized heading)'));
      return true;
    }
  }

  // "Ready to present? — This will end your existing presentation." Meet raises
  // this when a share is triggered while already presenting (a redundant
  // start_share). Click Cancel to KEEP the existing presentation — tearing it
  // down would drop the whiteboard the bot is sharing. Swept every ~1s like the
  // rest, so it clears within a second of appearing mid-call. Matched on the
  // distinctive "existing presentation" phrase so it never hits a legit
  // first-share confirmation.
  const pdlg = document.querySelector(MEET.modals.dialogOrModal);
  if (pdlg && isVisible(pdlg) &&
      (pdlg.textContent || '').toLowerCase().includes(MEET.modals.presentTakeoverMarker)) {
    for (const b of pdlg.querySelectorAll('button, [role="button"]')) {
      const lbl = (b.textContent || '').trim().toLowerCase();
      const aria = (b.getAttribute('aria-label') || '').trim().toLowerCase();
      if ((lbl === MEET.modals.presentTakeoverCancelText ||
           aria === MEET.modals.presentTakeoverCancelText) && isVisible(b)) {
        b.click();
        console.log('[electron-meet] Dismissed "Ready to present?" takeover modal via Cancel (kept existing presentation)');
        return true;
      }
    }
  }

  // #416: safety net for a STUCK Settings dialog. setStudioSound opens Meet's
  // Settings dialog (⋮ → Settings → Audio) transiently; if its close step
  // fails — e.g. Studio Sound is unavailable on the account so the toggle is
  // never found and the flow races — the modal is left OPEN, blocking the
  // caption region so the bot goes deaf/laggy for minutes (2026-07-08
  // incident). The bot's Meet view has no human to close it. Since the bot
  // NEVER wants a Settings dialog open, closing any lingering one is always
  // safe and self-heals the stuck flow within a sweep (~1s).
  const settingsDlg = document.querySelector(MEET.studioSound.settingsDialog);
  if (settingsDlg && isVisible(settingsDlg) && !_settingsDialogInProgress) {
    const close = settingsDlg.querySelector(MEET.studioSound.settingsCloseAction) ||
      [...settingsDlg.querySelectorAll('button, [role="button"]')].find((b) =>
        (b.getAttribute('aria-label') || '').trim().toLowerCase() === MEET.studioSound.closeDialogLabel.toLowerCase());
    if (close && isVisible(close)) {
      close.click();
      console.log('[electron-meet] Safety-net closed a lingering Settings dialog (stuck studio-sound flow, #416)');
      return true;
    }
  }

  // #61: Meet's idle-timeout prompt — "Are you still there?" (Leave now / Stay
  // in the call). Meet raises it after a couple of idle minutes and EJECTS the
  // participant if nobody answers — which is exactly the bot's normal state
  // between turns (agent long-polling in wait_for_speech, nobody talking). The
  // bot IS still there, so always click Stay. Scans every open dialog rather
  // than the first one: this can appear alongside another toast-style dialog,
  // and getting it wrong costs us the call.
  for (const sdlg of document.querySelectorAll(MEET.modals.anyDialog)) {
    if (!isVisible(sdlg)) continue;
    const title = (sdlg.getAttribute('aria-label') || '').trim() ||
      (sdlg.querySelector('[role="heading"]')?.textContent || '').trim();
    if (!MEET.modals.stillThereRe.test(title) &&
        !MEET.modals.stillThereRe.test(sdlg.textContent || '')) continue;
    // Prefix match ("Stay in the call" / "Stay in call") so a wording tweak
    // doesn't drop us back to the eject path. Never matches "Leave now".
    const stay = [...sdlg.querySelectorAll('button, [role="button"]')].find((b) => {
      const lbl = (b.textContent || '').trim().toLowerCase();
      const aria = (b.getAttribute('aria-label') || '').trim().toLowerCase();
      return (lbl.startsWith('stay') || aria.startsWith('stay')) && isVisible(b);
    });
    if (stay) {
      stay.click();
      console.log('[electron-meet] Answered "Are you still there?" with Stay (#61)');
      return true;
    }
    // Recognized but no Stay button — don't fall through to the unknown-modal
    // dump; log it so we learn the new affordance.
    console.warn('[electron-meet] "Are you still there?" dialog found but no Stay button (#61):\n' +
      (sdlg.outerHTML || '').slice(0, 1500));
    return false;
  }

  // Meet's Gemini notice: "Gemini is available to answer questions about meeting
  // discussions…" with Learn more / Don't show again. Purely informational, but
  // it sits over the UI until answered.
  //
  // Click "Don't show again" rather than merely closing it: the close route
  // brings it back next call, and a bot that joins all day would meet it every
  // time. Nothing is given up by suppressing it — the notice describes a host
  // setting, it doesn't grant or withhold anything.
  //
  // Not folded into the "Got it" catch-all above because this dialog has no
  // "Got it"; its dismiss affordance is the suppress button itself.
  {
    const normalise = (s) => (s || '').replace(/[’ʼ]/g, "'").trim().toLowerCase();
    for (const gdlg of document.querySelectorAll(MEET.modals.anyDialog)) {
      if (!isVisible(gdlg)) continue;
      if (!MEET.modals.geminiNoticeRe.test(gdlg.textContent || '')) continue;
      const suppress = [...gdlg.querySelectorAll('button, [role="button"]')].find((b) =>
        (normalise(b.textContent) === MEET.modals.dontShowAgainText ||
         normalise(b.getAttribute('aria-label')) === MEET.modals.dontShowAgainText) && isVisible(b));
      if (suppress) {
        suppress.click();
        console.log('[electron-meet] Dismissed the Gemini notice via "Don\'t show again"');
        return true;
      }
      // Recognised but the button moved or was reworded. Log the DOM so we can
      // follow it, and don't fall through to the unknown-modal dump.
      console.warn('[electron-meet] Gemini notice found but no "Don\'t show again" button:\n' +
        (gdlg.outerHTML || '').slice(0, 1500));
      return false;
    }
  }

  // #404: Meet's free-tier time-limit warning ("Your call ends in N minutes /
  // Free group calls have a limit of 1 hour"). Dismiss it AND tell the agent —
  // it should know the clock is running so it can wrap up or suggest a fresh
  // meeting link. Notified once per distinct minute count (Meet shows later
  // warnings as the cutoff approaches).
  {
    const cdlg = document.querySelector(MEET.modals.anyDialog);
    if (cdlg && isVisible(cdlg)) {
      const title = (cdlg.getAttribute('aria-label') || '').trim() ||
        (cdlg.querySelector('[role="heading"]')?.textContent || '').trim();
      const m = MEET.modals.callEndsRe.exec(title) || MEET.modals.callEndsRe.exec(cdlg.textContent || '');
      if (m) {
        const minutes = m[1];
        if (!_callEndsNotified.has(minutes)) {
          _callEndsNotified.add(minutes);
          try {
            sendStatus('Notice: Meet says this call ends in ~' + minutes + ' minutes (free-tier group-call limit). ' +
              'Consider wrapping up, or suggest starting a fresh meeting link to continue.');
          } catch { /* status bar not ready */ }
        }
        const dismissBtn = [...cdlg.querySelectorAll('button, [role="button"]')].find((b) =>
          (b.textContent || '').trim().toLowerCase() === MEET.modals.dismissText && isVisible(b));
        if (dismissBtn) {
          dismissBtn.click();
          console.log('[electron-meet] Dismissed "call ends in ' + minutes + ' minutes" warning (#404)');
          return true;
        }
        return false; // recognized but no Dismiss button (auto-hide variant) — skip the unknown-modal dump
      }
    }
  }

  // #141: "Your screen is still visible to others. Click to resume presenting
  // or stop screen sharing." Its only control is Close, which nothing
  // recognised — so it sat over the call UI for 13 minutes on the 2026-07-29
  // call, covering the captions and re-dumping its DOM every 15s.
  //
  // Worth its own branch even though the general rule below would also catch
  // it: this one is a KNOWN dialog, so it gets a named log line, and it keeps
  // working if the general rule is ever tightened. It is also the dialog most
  // likely to be sitting over Meet's Stop-presenting button, which is the
  // leading explanation for #68's stop click failing to land.
  //
  // Matched on the body phrase, never on a jsname — those are minified build
  // output and rotate without notice.
  for (const vdlg of document.querySelectorAll(MEET.modals.anyDialog)) {
    if (!isVisible(vdlg)) continue;
    if (!MEET.modals.stillVisibleRe.test(vdlg.textContent || '')) continue;
    const closeBtn = findCloseAffordance(vdlg);
    if (closeBtn) {
      closeBtn.click();
      console.log('[electron-meet] Dismissed "screen is still visible to others" toast via Close (#141)');
      return true;
    }
    console.warn('[electron-meet] "still visible to others" dialog found but no Close affordance (#141):\n' +
      (vdlg.outerHTML || '').slice(0, 1500));
    return false;
  }

  if (clickContinueAsGuest()) return true;

  // General case (#141): a dialog whose ONLY actionable control is a
  // close/dismiss affordance has nothing to decide, so closing it is always
  // safe — and it covers the next variant of this without another round trip.
  //
  // The safety is in "only". A dialog offering Leave/Join, Stay/Leave now, or
  // Cancel/Confirm is asking a question, and picking for the user could cost us
  // the call — those must keep falling through to their own handlers or to the
  // unknown-modal dump. So this fires only when every visible button is
  // close-ish.
  {
    const gdlg = document.querySelector(MEET.modals.anyDialog);
    if (gdlg && isVisible(gdlg) && !_settingsDialogInProgress) {
      const txt = (gdlg.textContent || '').toLowerCase();
      const isRecordingConsent = txt.includes('being recorded') || txt.includes('taking notes');
      const buttons = [...gdlg.querySelectorAll('button, [role="button"]')].filter(isVisible);
      const closeish = (b) => {
        const lbl = (b.textContent || '').trim().toLowerCase();
        const aria = (b.getAttribute('aria-label') || '').trim().toLowerCase();
        return MEET.modals.closeTexts.includes(lbl) || MEET.modals.closeTexts.includes(aria);
      };
      if (!isRecordingConsent && buttons.length > 0 && buttons.every(closeish)) {
        buttons[0].click();
        const title = ((gdlg.getAttribute('aria-label') || '').trim() ||
          (gdlg.querySelector('[role="heading"]')?.textContent || '').trim() ||
          txt.slice(0, 60)) || '(untitled)';
        console.log('[electron-meet] Closed a dialog whose only control was Close/Dismiss: "' + title + '"');
        return true;
      }
    }
  }

  // No "Got it" found. If a modal dialog is nonetheless sitting open and
  // blocking (and it's not the recording-consent dialog handled elsewhere),
  // dump its DOM (throttled) so we can learn its dismiss button — maybe it uses
  // a different label we should add. This is how we finally capture the rare
  // ones we can't reproduce on demand. ALSO surface it to the agent/operator
  // (once per distinct title per session): even without knowing which button
  // to click, they should learn about an unhandled — possibly blocking —
  // dialog live, not in a post-mortem.
  // …but not while WE are driving a dialog. setStudioSound opens Meet's Settings
  // deliberately and walks it for several seconds; this sweeper runs every ~1s, so
  // it would see our own dialog, fail to recognise it, and tell the agent (and the
  // header banner) that an "unhandled Meet dialog" is blocking the call. It isn't:
  // we opened it. Reported live by Stan, 2026-07-09:
  //
  //   Notice: an unhandled Meet dialog appeared: "Settings" (buttons: Close dialog
  //   / Audio / Video / General / Captions / Meeting records)
  //
  // Guarding on the flag rather than on the dialog's title is deliberate — the
  // title varies ("Settings", "Video settings"), and while the flag is up ANY open
  // dialog belongs to us.
  // The captions pop-up is ours, not an unknown dialog: setCaptions opens it,
  // and Meet opens it by itself right after admission. While setCaptions is
  // using it, leave it be; once captions are on, it has done its job and is
  // closed. While they are still off, the caption waiter will use it.
  const captionsPopup = findCaptionsPopup();
  if (captionsPopup && captionsPopup === document.querySelector(MEET.modals.anyDialog)) {
    if (!captionsPopupInUse && captionsState() === 'on' && closeCaptionsPopup()) {
      console.log('[electron-meet] [CC] Closed the Captions and translation pop-up (captions are on)');
      return true;
    }
    return false;
  }
  const dlg = document.querySelector(MEET.modals.anyDialog);
  if (dlg && isVisible(dlg) && !_settingsDialogInProgress && Date.now() - _lastModalDumpAt > 15000) {
    const txt = (dlg.textContent || '').toLowerCase();
    const isRecordingConsent = txt.includes('being recorded') || txt.includes('taking notes');
    const title = ((dlg.getAttribute('aria-label') || '').trim() ||
      (dlg.querySelector('[role="heading"]')?.textContent || '').trim() ||
      (dlg.textContent || '').trim().slice(0, 80)) || '(untitled)';
    // #141: ONE sample per distinct title, not one every 15s forever. The
    // "still visible to others" toast sat open for 13 minutes and dumped ~82KB
    // of DOM into the session log — 52 copies of the same thing. One is all the
    // dev team needs to learn the affordance, and the log is the thing we read
    // to debug everything else.
    if (!isRecordingConsent && _unknownModalDumped.has(title)) {
      return false;
    }
    if (!isRecordingConsent) {
      _unknownModalDumped.add(title);
      _lastModalDumpAt = Date.now();
      console.warn('[electron-meet] Modal dialog open with no "Got it" button — DOM sample so we can handle it:\n' +
        (dlg.outerHTML || '').slice(0, 2500));
      if (!_unknownModalNotified.has(title)) {
        _unknownModalNotified.add(title);
        const buttons = [...dlg.querySelectorAll('button, [role="button"]')]
          .map((b) => (b.getAttribute('aria-label') || b.textContent || '').trim())
          .filter(Boolean).slice(0, 6);
        try {
          sendStatus('Notice: an unhandled Meet dialog appeared: "' + title.slice(0, 120) + '"' +
            (buttons.length ? ' (buttons: ' + buttons.join(' / ') + ')' : '') +
            '. It may be blocking the call UI; a DOM sample was logged for the dev team.');
        } catch { /* status bar not ready */ }
      }
    }
  }
  return false;
}
const _callEndsNotified = new Set();     // minute counts already announced (#404)
const _unknownModalNotified = new Set(); // unknown-dialog titles already surfaced to the agent

// Auto-accept Meet's AI-recording disclosure dialog that blocks admission (#130).
// Premium Meet calls show a modal — "This video call is being recorded and
// transcribed. Gemini is taking notes." — with Leave / Join now buttons. Left
// unhandled, the bot sits stuck at 'waiting-to-be-admitted'. We click "Join now"
// (the dialog's data-mdc-dialog-action="ok" button) to consent on the user's
// behalf, gated on the recording heading so a stray "Join now" elsewhere can't be
// clicked. Returns true if accepted. Surfaces a one-time status so the operator
// knows the bot consented to recording for them.
let _recordingConsentNotified = false;
function acceptRecordingConsentIfPresent() {
  const dlg = document.querySelector(MEET.modals.dialogOrModal);
  if (!dlg) return false;
  const text = (dlg.textContent || '').toLowerCase();
  const isRecordingConsent = MEET.join.recordingConsentTexts.some((t) => text.includes(t));
  if (!isRecordingConsent) return false;

  // Accept = the dialog's "ok" action (labelled "Join now"); fall back to text.
  const okBtn = dlg.querySelector(MEET.modals.recordingOkButton)
    || [...dlg.querySelectorAll('button, [role="button"]')]
         .find((b) => /\bjoin now\b/i.test(b.textContent || ''));
  if (okBtn && isVisible(okBtn)) {
    okBtn.click();
    if (!_recordingConsentNotified) {
      _recordingConsentNotified = true;
      console.log('[electron-meet] Accepted call-recording disclosure (clicked "Join now") — recording/transcription consented on the user\'s behalf');
      try { sendStatus('Accepted recording disclosure (call is being recorded/transcribed)'); } catch { /* status bar not ready */ }
    }
    return true;
  }
  return false;
}

// Read the current text of the chat input regardless of its shape: a
// <textarea> exposes .value, a contenteditable div (history-on Meet) exposes
// .textContent. Used for typing-confirmation and the "input cleared = sent"
// check, both of which previously assumed .value and threw on a div.
function inputText(el) {
  return ((el.isContentEditable ? el.textContent : el.value) || '');
}

async function typeIntoInput(input, value) {
  input.focus();
  input.click();
  await delay(200);

  const isCE = input.isContentEditable;

  // Select existing content so insertText replaces rather than appends.
  if (isCE) {
    const range = document.createRange();
    range.selectNodeContents(input);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  } else if (typeof input.select === 'function') {
    input.select();
  }

  const ok = document.execCommand('insertText', false, value);
  if (ok && inputText(input).trim() === value.trim()) return true;

  if (isCE) {
    // Contenteditable fallback (no native value setter exists for a div): set
    // textContent and fire an input event so Meet's React handler (jsaction
    // input:q3884e) registers the change.
    input.textContent = value;
    input.dispatchEvent(new InputEvent('input', {
      bubbles: true, cancelable: true, data: value, inputType: 'insertText',
    }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return inputText(input).trim() === value.trim();
  }

  // <textarea>/<input>: calling HTMLInputElement's value setter on it throws
  // "Illegal invocation" because `this` is the wrong type. Pull the setter from
  // the element's own prototype chain, with fallbacks for either built-in type.
  const valueDescriptor =
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value') ||
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value') ||
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value');
  const nativeSetter = valueDescriptor?.set;
  if (!nativeSetter) throw new Error('Could not find native value setter');
  nativeSetter.call(input, '');

  for (const char of value) {
    const keyOpts = { key: char, code: `Key${char.toUpperCase()}`, bubbles: true, cancelable: true };
    input.dispatchEvent(new KeyboardEvent('keydown', keyOpts));
    input.dispatchEvent(new KeyboardEvent('keypress', keyOpts));
    nativeSetter.call(input, input.value + char);
    input.dispatchEvent(new InputEvent('input', {
      bubbles: true, cancelable: true, data: char, inputType: 'insertText',
    }));
    input.dispatchEvent(new KeyboardEvent('keyup', keyOpts));
    await delay(10);
  }

  input.dispatchEvent(new Event('change', { bubbles: true }));
  input.dispatchEvent(new Event('blur', { bubbles: true }));
  input.focus();
  return inputText(input).trim() === value.trim();
}

// ---------------------------------------------------------------------------
// Mic control
// ---------------------------------------------------------------------------

function getMicButton() {
  return document.querySelector(MEET.mic.button);
}

function isMicMuted() {
  const btn = getMicButton();
  return btn?.getAttribute(MEET.mic.mutedAttr) === 'true';
}

// Set when we toggle the mic ourselves (TTS unmute / re-mute) so the
// MutationObserver below doesn't interpret our own click as a user gesture.
let suppressMicMuteWatcher = false;

// Set while a chat read/send is mid-flight so the DOMSpeakerTracker's 2s
// people-pane self-heal (_ensurePeoplePaneOpen) doesn't slam the side panel
// back to People the instant we switch it to Chat — that race reopened People
// before isChatPaneOpen() could ever observe the chat input, so the pane
// "flashed" open but openChatPane() always gave up. Cleared in a finally.
let chatPaneBusy = false;

function setMicMuted(mute) {
  const btn = getMicButton();
  if (!btn) return;
  const currentlyMuted = btn.getAttribute(MEET.mic.mutedAttr) === 'true';
  if (mute !== currentlyMuted) {
    suppressMicMuteWatcher = true;
    btn.click();
    // Clear after a tick — the data-is-muted update is synchronous on click.
    setTimeout(() => { suppressMicMuteWatcher = false; }, 50);
    console.debug('[electron-meet] Mic', mute ? 'muted' : 'unmuted');
  }
}

// Watch for user toggling the mic via Meet's UI. When that happens we map
// it to a listening-mode change: muted = passive, unmuted = active. Calls
// from our own setMicMuted() set suppressMicMuteWatcher and are ignored.
function startMicMuteWatcher() {
  const btn = getMicButton();
  if (!btn) {
    setTimeout(startMicMuteWatcher, 1000);
    return;
  }
  const observer = new MutationObserver(() => {
    if (suppressMicMuteWatcher) return;
    const muted = btn.getAttribute(MEET.mic.mutedAttr) === 'true';
    console.log('[electron-meet] User toggled mic →', muted ? 'muted (passive)' : 'unmuted (active)');
    meetProvider.emit(CALL_EVENTS.micMuteChanged, { muted });
  });
  observer.observe(btn, { attributes: true, attributeFilter: [MEET.mic.mutedAttr] });
  console.log('[electron-meet] Mic mute watcher started');
}

// ---------------------------------------------------------------------------
// Camera control
// ---------------------------------------------------------------------------

// Meet's camera toggle swaps its aria-label between "Turn off camera" (when
// the camera is on) and "Turn on camera" (when it's off) — the label is the
// action you'd take by clicking. So we read the current state from the label.
function getCameraButton() {
  return (
    document.querySelector(MEET.camera.onButton) ||
    document.querySelector(MEET.camera.offButton)
  );
}

function isCameraOn() {
  return !!document.querySelector(MEET.camera.onButton);
}

function setCameraOff(off) {
  const btn = getCameraButton();
  if (!btn) {
    console.warn('[electron-meet] Camera button not found');
    return;
  }
  const currentlyOff = !isCameraOn();
  if (off !== currentlyOff) {
    btn.click();
    console.log('[electron-meet] Camera', off ? 'off' : 'on');
  }
}

// ---------------------------------------------------------------------------
// Chat — read & send Meet chat messages
//
// Opening chat CLOSES the people pane, which is what the DOMSpeakerTracker
// reads for speech detection. So every chat operation is discrete: open chat,
// do the thing, then reopen the people pane. The chat button's aria-label
// ("… - New message") is a passive unread signal we can read WITHOUT opening
// the pane, so monitoring for unread messages doesn't disturb speech tracking.
// ---------------------------------------------------------------------------

// Count participant tiles that are actually VISIBLE. Switching to the chat
// pane hides the people pane (display:none) but leaves the tile elements in the
// DOM, so a plain querySelectorAll count stays > 0 and falsely reads as "people
// pane open". getClientRects() is empty for display:none elements, so it's a
// reliable visibility test.
// Is this people-pane tile a screen share rather than a person?
//
// Meet marks it with the literal word in the tile's status row, appended after
// any badges. The class on that row is a minified token that changes between
// builds; the word does not, so match on text.
//
// Localised in a non-English Meet UI, which is why this is not the only defence:
// keying participants by device id means an unrecognised share tile becomes a
// harmless extra entry rather than something that displaces a real person.
function isPresentationTile(item) {
  try {
    const row = item.querySelector(MEET.people.presentationRow);
    if (!row) return false;
    return row.textContent.toLowerCase().includes(MEET.people.presentationText);
  } catch { return false; }
}

function visiblePeopleTileCount() {
  let n = 0;
  for (const el of document.querySelectorAll(MEET.people.tile)) {
    if (el.getClientRects().length > 0) n++;
  }
  return n;
}

// Positive proof that Meet has actually LET US IN. The waiting room renders a
// "Leave call" control of its own (#330/#376), so that button alone is not
// admission; the People / Chat toolbar buttons exist only once we're really in
// the room. Everything that must not run in the lobby — captions above all
// (#497) — gates on this.
// Proof of admission. People appears only in the call. Chat used to as well,
// but the waiting room now has its own "Chat with everyone" button, and
// trusting it marked a bot in the lobby as admitted two seconds after it
// knocked (Call 2, 2026-12-15): the panel swapped Cancel for Leave, and Leave
// ran a normal leave from the lobby. Chat still counts beside a control that
// only the call has (MEET.chat.inCallOnly), for layouts without People.
function inCallToolbarPresent() {
  if (document.querySelector(MEET.people.buttonFallback)) return true;
  return !!document.querySelector(MEET.chat.toggle) && !!document.querySelector(MEET.chat.inCallOnly);
}

// Diagnostic dump for the captions-button race (#247). When the "Turn on
// captions" button can't be found (or never confirms on), we go silently deaf —
// and we've only been logging "button never appeared", which doesn't tell us WHY.
// This captures what the toolbar ACTUALLY contains so we can SEE the failing view
// (suspected: the cross-org / guest layout from a personal-Gmail-hosted meeting,
// where the captions control may be missing, renamed, or tucked behind the
// "More options" ⋮ menu) instead of guessing. Cheap, read-only; safe to call on
// every failure path. Pairs with #246 (escalating the deaf state, not just logging it).
function dumpCaptionDiagnostics(reason) {
  try {
    const labelEls = document.querySelectorAll('button[aria-label], [role="button"][aria-label]');
    const uniqLabels = Array.from(new Set(
      Array.from(labelEls).map(b => b.getAttribute('aria-label')).filter(Boolean)
    ));
    const ccOn = !!findByAriaLabel(MEET.captions.enableLabelEn) || !!findByAriaLabel(MEET.captions.enableLabelEs);
    const ccOff = !!findByAriaLabel(MEET.captions.disableLabelEn) || !!findByAriaLabel(MEET.captions.disableLabelEs);
    const ccState = captionsState();
    const ccToolbar = !!findCaptionsToolbarButton();
    const moreMenu = !!findByAriaLabel(MEET.studioSound.moreOptionsLabelEn) || !!findByAriaLabel(MEET.studioSound.moreOptionsLabelEs);
    const guestNameInput = !!document.querySelector(MEET.join.nameInputLoose);
    console.warn('[electron-meet] [CC-diag] ' + reason +
      ' — tiles=' + visiblePeopleTileCount() +
      ' ccOnBtn=' + ccOn + ' ccOffBtn=' + ccOff + ' ccToolbar=' + ccToolbar + ' ccState=' + ccState + ' moreMenuBtn=' + moreMenu +
      ' guestNameInput=' + guestNameInput +
      ' totalToolbarBtns=' + uniqLabels.length +
      ' url=' + location.href);
    // The full label list is the money shot: it shows whether "Turn on captions"
    // is absent, renamed, or hidden in a submenu in this (guest) view.
    console.warn('[electron-meet] [CC-diag] button aria-labels: ' + JSON.stringify(uniqLabels));
  } catch (e) {
    console.warn('[electron-meet] [CC-diag] dump failed:', e && e.message);
  }
}

function getChatToggle() {
  // Label is "Chat with everyone" or "Chat with everyone - New message".
  return document.querySelector(MEET.chat.toggle);
}

function hasUnreadChat() {
  const btn = getChatToggle();
  return !!btn && MEET.chat.unreadRe.test(btn.getAttribute('aria-label') || '');
}

// Prefer the VISIBLE input. Meet keeps the chat composer mounted after the
// side panel switches back to People, so a bare querySelector can hand back a
// hidden leftover — which still accepts text and even posts, by accident.
function getChatInput() {
  const all = document.querySelectorAll(MEET.chat.input);
  for (const el of all) {
    if (el.getClientRects().length > 0) return el;
  }
  return all[0] || null;
}

// A Workspace-organized meeting backs its chat with a Google Chat SPACE, which
// Meet renders as an embedded CROSS-ORIGIN iframe (chat.google.com/embed/space/…)
// the top frame can't reach — so the bot can neither read nor post. Detect it so
// we can warn instead of failing opaquely. Returns the iframe src (truthy) or
// null. See #281 (root cause) / #288 (someday-support). Workaround: organize the
// meeting from a personal @gmail account, which creates no space.
function detectChatSpaceIframe() {
  const f = document.querySelector('iframe[src*="chat.google.com"], iframe[src*="/embed/space"]');
  return f ? (f.getAttribute('src') || 'chat.google.com space') : null;
}

// Build the right error when the chat pane wouldn't reach an input. If a Chat
// space iframe is present, it's the (known, unreachable) Workspace-space case —
// return a specific, actionable message + a machine-readable reason so callers
// can warn the operator and the agent can announce it aloud in the call.
function chatUnavailableError() {
  if (detectChatSpaceIframe()) {
    const e = new Error(
      "This meeting's chat is a Google Chat space (embedded, cross-origin), so the bot can't read or post in it. " +
      'Workaround: speak chat messages aloud, or have the organizer create the meeting from a personal @gmail account ' +
      '(Workspace-organized meetings auto-create the space). See #281/#288.'
    );
    e.reason = 'chat-space-unreachable';
    return e;
  }
  return new Error('Could not open the chat pane');
}

// "Open" means chat is the ACTIVE side panel and its input is on screen — not
// merely that an input exists. Meet leaves the composer in the DOM (hidden)
// after we switch back to People, so the old `!!getChatInput()` said "already
// open" on every send after the first. The flow then skipped opening chat,
// typed into the hidden input, and restorePeoplePane clicked People while
// People was already showing — toggling it SHUT, so every restore failed its
// first attempt and speech tracking went blind for ~1.4s per send (#572).
function isChatPaneOpen() {
  const input = getChatInput();
  if (!input || input.getClientRects().length === 0) return false;
  const btn = getChatToggle();
  return !btn || btn.getAttribute('aria-expanded') === 'true';
}

// Whether the chat side-panel is open, INDEPENDENT of the (lazy-rendered) input.
// The chat toggle is a panel button: aria-expanded flips true when chat is the
// active side panel. In Workspace/history-on Meets the contenteditable input
// isn't in the DOM the instant the pane opens, so gating "pane open" on the
// input (isChatPaneOpen) made openChatPane give up before the input rendered.
function isChatPaneToggleExpanded() {
  const btn = getChatToggle();
  return !!btn && btn.getAttribute('aria-expanded') === 'true';
}

// Nudge the lazy chat input to instantiate once the pane is open: focus the
// panel the toggle controls and wake any input-region candidate. Best-effort —
// a no-op if there's nothing to click yet.
function instantiateChatInput() {
  const btn = getChatToggle();
  const panelId = btn && btn.getAttribute('aria-controls');
  const panel = (panelId && document.getElementById(panelId)) || document;
  const candidate = panel.querySelector(
    '[contenteditable="true"][role="textbox"], [role="textbox"], [g_editable="true"], textarea'
  );
  if (candidate) {
    try { firePointerClick(candidate); if (candidate.focus) candidate.focus(); } catch { /* ignore */ }
  }
}

// Dump the chat-panel state on failure so a live (history-on) run is
// self-explanatory: is the pane open, and what editable elements actually exist
// (their real role/contenteditable/aria-label/maxlength)?
function dumpChatInputDiag() {
  try {
    const btn = getChatToggle();
    const editables = Array.from(document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]'))
      .map((e) => ({ tag: e.tagName, role: e.getAttribute('role'), ce: e.getAttribute('contenteditable'),
        aria: e.getAttribute('aria-label'), ml: e.getAttribute('aria-multiline'), maxlen: e.getAttribute('maxlength') }));
    console.warn('[chat] [chat-input-diag] toggle aria-expanded=' + (btn && btn.getAttribute('aria-expanded')) +
      ' editables=' + JSON.stringify(editables));
  } catch (e) { console.warn('[chat] [chat-input-diag] dump failed:', e && e.message); }
}

// Meet's chat toggle binds its handler to the pointerdown/pointerup jsaction,
// so a synthetic el.click() (which dispatches only a 'click' event) doesn't
// actuate it — confirmed live: a real user click opens the chat pane, but
// el.click() never does, so openChatPane polled and gave up ("Could not open
// the chat pane"). Dispatch the full pointer + mouse sequence so Meet's
// handlers fire the same way a trusted click would.
function firePointerClick(el) {
  if (!el) return;
  const base = { bubbles: true, cancelable: true, composed: true, view: window, button: 0, buttons: 1 };
  const ptr = { ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true };
  try { el.dispatchEvent(new PointerEvent('pointerdown', ptr)); } catch { /* PointerEvent unavailable */ }
  el.dispatchEvent(new MouseEvent('mousedown', base));
  try { el.dispatchEvent(new PointerEvent('pointerup', { ...ptr, buttons: 0 })); } catch { /* ignore */ }
  el.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }));
  el.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0 }));
}

async function openChatPane() {
  if (isChatPaneOpen()) {
    console.log('[chat] Chat pane already open');
    return true;
  }
  // The chat toggle can render late after admission (same toolbar race as the
  // captions/present buttons) — a one-shot lookup fails instantly when chat is
  // sent/read early in a call. Wait for the button instead of giving up.
  let btn = getChatToggle();
  if (!btn) {
    for (let i = 0; i < 30 && !btn; i++) { await delay(300); btn = getChatToggle(); } // up to ~9s
  }
  if (!btn) {
    console.warn('[chat] ❌ Chat toggle button not found (after ~9s wait)');
    // Instrument it like the captions race: dump every toolbar button's
    // aria-label so we can SEE whether "Chat with everyone" is relabeled, in the
    // "More options" (⋮) overflow menu, or genuinely absent (e.g. guest view).
    try {
      const labels = Array.from(new Set(
        Array.from(document.querySelectorAll('button[aria-label], [role="button"][aria-label]'))
          .map((b) => b.getAttribute('aria-label')).filter(Boolean)
      ));
      const moreMenu = !!findByAriaLabel(MEET.studioSound.moreOptionsLabelEn) || !!findByAriaLabel(MEET.studioSound.moreOptionsLabelEs);
      console.warn('[chat] [chat-diag] toolbar buttons=' + labels.length + ' moreMenu=' + moreMenu +
        ' — labels: ' + JSON.stringify(labels));
    } catch (e) { console.warn('[chat] [chat-diag] dump failed:', e && e.message); }
    return false;
  }
  // The first click sometimes doesn't open the pane (observed: click registers
  // but the pane never appears, while a later click works — a Meet click/animation
  // timing thing, especially soon after admission). RETRY the click a few times,
  // re-fetching the toggle each round (its label flips "…- New message" ↔ plain as
  // unread state changes). Guard against oscillation: if the pane DID open, return
  // immediately; only re-click while it's still closed.
  for (let attempt = 0; attempt < 3; attempt++) {
    btn = getChatToggle() || btn;

    // Only CLICK when the pane is CLOSED. Re-clicking an already-open toggle
    // TOGGLES IT SHUT — which for the slow history-on chat restarts the input
    // load and starves it, so the input never settles across retries (#284:
    // jimmy@'s "History is on" input failed for 45s while alice@'s instant
    // textarea passed on attempt 1, purely because each retry re-clicked and
    // reset the load). When the pane is already open, fall through and just keep
    // waiting for the lazy input — never re-click it shut.
    if (!isChatPaneToggleExpanded()) {
      console.log('[chat] → switching to Chat pane (clicking', JSON.stringify(btn.getAttribute('aria-label')), ', attempt', attempt + 1, ')');
      firePointerClick(btn);

      // Stage 1 — wait for the PANE to open (toggle aria-expanded), NOT the input.
      // If the input is already present (open-guest Meets), we're done immediately.
      let paneOpen = false;
      for (let i = 0; i < 16; i++) { // ~2.4s
        await delay(150);
        if (isChatPaneOpen()) { console.log('[chat] ✓ Chat pane open + input ready (attempt', attempt + 1, ')'); return true; }
        if (isChatPaneToggleExpanded()) { paneOpen = true; break; }
      }
      if (!paneOpen) { console.warn('[chat] pane did not open after click (attempt', attempt + 1, 'of 3) — retrying'); continue; }
    } else {
      console.log('[chat] pane already open — waiting for the lazy input WITHOUT re-clicking (attempt', attempt + 1, ')');
    }

    // Stage 2 — pane is open but the input is lazy (Workspace/history-on): give
    // it a longer, UNINTERRUPTED window to render (the next attempt won't
    // re-click, per the guard above), and nudge it to instantiate partway in.
    console.log('[chat] pane open; waiting for the chat input to render…');
    for (let i = 0; i < 30; i++) { // ~6s; with 3 attempts ≈ up to ~18s uninterrupted
      if (isChatPaneOpen()) { console.log('[chat] ✓ chat input ready (attempt', attempt + 1, ')'); return true; }
      if (i === 6) instantiateChatInput();
      await delay(200);
    }
    console.warn('[chat] pane open but input never rendered (attempt', attempt + 1, 'of 3) — waiting more');
  }
  console.warn('[chat] ❌ Chat pane did not reach an input-ready state after 3 attempts');
  dumpChatInputDiag();
  return false;
}

// Reopen the people pane so the DOMSpeakerTracker can resume reading speaking
// indicators. Clicking People also closes the chat pane (Meet's side panel
// shows one pane at a time). Verify the tiles actually appear and retry — a
// single click can be dropped mid-animation. The tracker's 2s self-heal is a
// backstop if all retries somehow fail.
async function restorePeoplePane() {
  for (let attempt = 0; attempt < 3; attempt++) {
    // Already showing? Then clicking People would TOGGLE IT SHUT (#572). Check
    // before every click, not just the first: a dropped click mid-animation can
    // still land late and open the pane on its own.
    if (visiblePeopleTileCount() > 0 && !isChatPaneToggleExpanded()) {
      console.log('[chat] ✓ People pane already showing — not clicking (attempt', attempt + 1, ')');
      return true;
    }
    const btn = findPeopleButton();
    if (!btn) {
      console.warn('[chat] ❌ People button not found (attempt', attempt + 1, 'of 3)');
    } else {
      const labelledby = btn.getAttribute('aria-labelledby');
      const labelText = labelledby ? document.getElementById(labelledby)?.textContent?.trim() : null;
      console.log('[chat] → switching to People pane (clicking button, aria-label=' +
        JSON.stringify(btn.getAttribute('aria-label')) + ', label=' + JSON.stringify(labelText) + ', attempt ' + (attempt + 1) + ')');
      btn.click();
    }
    for (let i = 0; i < 8; i++) {
      await delay(150);
      const tiles = visiblePeopleTileCount();
      if (tiles > 0) {
        console.log('[chat] ✓ People pane restored (' + tiles + ' visible tiles) after attempt', attempt + 1);
        return true;
      }
    }
    console.warn('[chat] People pane not visible after attempt', attempt + 1, '— retrying');
  }
  console.warn('[chat] ❌ Failed to reopen People pane after 3 attempts — speech tracking is blind');
  return false;
}

// A sender header is a div containing a timestamp child (e.g. "2:32 PM") with
// the participant name in a sibling child. Meet renders one header per run of
// consecutive messages from the same person. Detect structurally rather than
// by class/jsname, which rotate — but by PREDICATE, not by exact shape: the
// old `children.length === 2` check broke the moment Meet's pin affordance
// added chrome to the header, and every message under a broken header was
// silently attributed to the PREVIOUS sender (#397). Find the timestamp child
// by content, take the name from its sibling, ignore any extra chrome.
function senderFromHeader(el) {
  if (!el || el.tagName !== 'DIV') return null;
  const kids = Array.from(el.children || []);
  const timeIdx = kids.findIndex(
    (k) => k.tagName === 'DIV' && MEET.chat.timestampRe.test((k.textContent || '').trim())
  );
  if (timeIdx < 0) return null;
  // Name candidates: the child directly before the timestamp first (Meet's
  // order is name-then-time), then any other DIV child. Reject pin chrome —
  // "keep" (the pin glyph's icon ligature), "Pin message", the hover hint —
  // so a chrome child can never be mistaken for a participant name.
  const candidates = [];
  if (timeIdx > 0) candidates.push(kids[timeIdx - 1]);
  for (let i = 0; i < kids.length; i++) {
    if (i !== timeIdx && i !== timeIdx - 1) candidates.push(kids[i]);
  }
  for (const c of candidates) {
    if (c.tagName !== 'DIV') continue;
    const name = (c.textContent || '').trim();
    if (!name) continue;
    if (MEET.chat.pinMessageRe.test(name)) continue;
    if (/^keep$/i.test(name)) continue;
    if (name.toLowerCase().includes(MEET.chat.pinHoverText.toLowerCase())) continue;
    return name;
  }
  return null;
}

// A header for THIS message may be the sibling itself or nested one wrapper
// down. Crucially, a subtree that contains message bodies is a whole previous
// GROUP — its header belongs to ITS messages, and reading it from here is
// exactly the stale carry-forward #397 removed. Refuse those.
function headerFromSubtree(el) {
  if (!el || el.nodeType !== 1) return null;
  if (typeof el.matches === 'function' && el.matches(MEET.chat.messageBody)) return null;
  if (typeof el.querySelector === 'function' && el.querySelector(MEET.chat.messageBody)) return null;
  const own = senderFromHeader(el);
  if (own) return own;
  if (typeof el.querySelectorAll !== 'function') return null;
  for (const d of el.querySelectorAll('div')) {
    const s = senderFromHeader(d);
    if (s) return s;
  }
  return null;
}

// Attribute a message ONLY from a header structurally adjacent to it: walk
// previous siblings (skipping earlier messages of the same grouped run), then
// up a few ancestors and their previous siblings. Bounded depth so a failure
// stays local — no resolvable header means NO sender, never someone else's.
function resolveSenderForMessage(msgEl) {
  let node = msgEl;
  for (let depth = 0; node && node.tagName !== 'BODY' && depth < 6; depth++) {
    for (let sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) {
      const name = headerFromSubtree(sib);
      if (name) return name;
    }
    node = node.parentElement;
  }
  return null;
}

// Strip pin-affordance chrome Meet fuses onto a message body's innerText
// ("…issues/389keepPin message") — see pinChromeTailRe for the token rules.
// The freestanding hover hint is also removed wherever it appears; it's a
// 30-char verbatim UI string no human plausibly typed.
function stripPinChrome(text) {
  let out = String(text || '');
  if (MEET.chat.pinChromeOnlyRe.test(out)) return '';
  out = out.split(MEET.chat.pinHoverText).join('');
  out = out.replace(MEET.chat.pinChromeTailRe, '');
  return out.trim();
}

function scrapeChatMessages() {
  // Message bodies are divs carrying data-message-id="spaces/.../messages/...".
  // Pin BUTTONS share that attribute but have aria-label="Pin message" — skip
  // those (and any button). Each message is attributed from its OWN adjacent
  // header (resolveSenderForMessage); the old sort-and-carry-forward approach
  // let one missed header pin the previous person's name on someone else's
  // words, silently (#397). No header now means no sender — read_chat already
  // supports that shape — plus a warning so the regression is visible.
  const out = [];
  const seen = new Set();
  for (const el of document.querySelectorAll(MEET.chat.messageBody)) {
    if (el.tagName === 'BUTTON') continue;
    if (MEET.chat.pinMessageRe.test(el.getAttribute('aria-label') || '')) continue;
    const id = el.getAttribute(MEET.chat.messageIdAttr);
    if (!id || seen.has(id)) continue;
    const text = stripPinChrome(el.innerText || '');
    if (!text) continue;
    seen.add(id);
    const sender = resolveSenderForMessage(el);
    if (!sender) {
      console.warn('[chat] no resolvable sender header for message ' + id +
        ' — emitting it senderless rather than guessing (#397)');
    }
    out.push(sender ? { id, sender, text } : { id, text });
  }
  return out;
}

async function readChatFlow() {
  chatPaneBusy = true; // pause the people-pane self-heal while chat is open
  try {
    const opened = await openChatPane();
    if (!opened) throw chatUnavailableError();
    await delay(300); // let messages render
    const messages = scrapeChatMessages();
    await restorePeoplePane(); // close chat, restore speech tracking
    return messages;
  } finally {
    chatPaneBusy = false;
  }
}

// Chat sends must be SERIAL. The main process gives up on a send after a
// timeout and retries, but the flow it launched here keeps running — so two
// (or three) sendChatFlow calls used to type into the same input at once,
// and the interleaved keystrokes got posted as gibberish (a whiteboard link
// mashed together with two partial copies of itself).
let chatSendChain = Promise.resolve();
function sendChatSerial(text) {
  // TWO clocks, deliberately (#572). The caller's answer rides `settled`, which
  // sendChatFlow resolves the instant the send outcome is known. The QUEUE
  // rides `run`, which also covers the People-pane restore that follows the
  // send — so the next send still can't start typing while this one is still
  // clicking panes (the whole point of the chain, see above), but the caller is
  // no longer held behind housekeeping it can do nothing with.
  let settle;
  let fail;
  const settled = new Promise((resolve, reject) => { settle = resolve; fail = reject; });
  const run = chatSendChain.then(() => sendChatFlow(text, settle));
  // If the flow throws BEFORE it ever reported an outcome (chat pane never
  // opened, input never appeared), the caller has to hear that failure rather
  // than hang until the main process's 15s timeout. A throw AFTER the outcome
  // was reported — a restore that blew up — lands on an already-settled
  // promise and is correctly a no-op: the message went out either way.
  run.then(settle, fail);
  chatSendChain = run.catch(() => {}); // a failed send must not wedge the queue
  return settled;
}

// `onSent` is called with the send outcome the moment it is known, BEFORE the
// pane housekeeping below. It used to be that this function simply returned
// after awaiting restorePeoplePane(), so the main process didn't hear "sent"
// until the restore had finished too. The restore is not part of the send: it
// swaps the side panel back to People so the speaker tracker can read speaking
// indicators again, and it needed a retry on nearly every send in the
// 2026-08-27 call — ~1.4s of DOM churn AFTER the message was already posted.
// That was enough to push slow sends past chatRequest's 15s budget, so the
// caller was told "Chat operation timed out" for five messages that were sitting
// in the chat. The agent's correct response to a failed send is to send again,
// so one assessment went into the call chat three times, in front of everyone
// (#572). The restore's outcome is housekeeping the caller cannot act on, so it
// no longer gets a vote on whether the send succeeded.
async function sendChatFlow(text, onSent = () => {}) {
  chatPaneBusy = true; // pause the people-pane self-heal while chat is open
  try {
  const opened = await openChatPane();
  if (!opened) throw chatUnavailableError();
  const input = getChatInput();
  if (!input) throw chatUnavailableError();
  let typed = await typeIntoInput(input, text);
  if (!typed) typed = await typeIntoInput(input, text); // one retype; it clears the input first
  // Never post what we didn't intend: if the input holds anything other than
  // the exact message (leftovers from an interrupted earlier send, a user
  // draft, interleaved keystrokes), fail the send rather than click Send on it.
  if (!typed || inputText(input).trim() !== text.trim()) {
    console.warn('[electron-meet] sendChat aborted — input does not match intended text');
    onSent(false); // a real failure, and the caller can act on it — report it now
    await restorePeoplePane();
    return false;
  }
  await delay(100);

  // Prefer clicking the real send button — synthetic Enter keystrokes are
  // untrusted events that Meet's React handlers don't always honor, which
  // is the source of the intermittent "input not cleared" failures (#190).
  // findByAriaLabel only matches button/[role=button], so it can't collide
  // with the textarea (whose aria-label is also "Send a message").
  const trySend = () => {
    const sendBtn = findByAriaLabel(MEET.chat.sendLabelA) || findByAriaLabel(MEET.chat.sendLabelB);
    if (sendBtn && !sendBtn.disabled) {
      firePointerClick(sendBtn);
      return 'button';
    }
    const enter = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    input.dispatchEvent(new KeyboardEvent('keydown', enter));
    input.dispatchEvent(new KeyboardEvent('keypress', enter));
    input.dispatchEvent(new KeyboardEvent('keyup', enter));
    return 'enter';
  };

  let via = trySend();
  // Poll for the input to clear (= send succeeded) instead of a single
  // 200ms-later snapshot; retry through the other path halfway in.
  let sent = false;
  for (let i = 0; i < 15; i++) {
    await delay(100);
    if (inputText(input).trim() === '') { sent = true; break; }
    if (i === 7) via = trySend();
  }
  console.log('[electron-meet] sendChat via ' + via + ' — sent: ' + sent);
  onSent(sent); // #572: answer the caller HERE, at `sent:` — not after the restore
  await restorePeoplePane(); // close chat, restore speech tracking
  return sent;
  } finally {
    chatPaneBusy = false;
  }
}

// ---------------------------------------------------------------------------
// Present-button discovery
// ---------------------------------------------------------------------------
//
// Meet's toolbar share button cycles through four label states. We treat
// the first two as "OK to click to start a share" and surface the others
// as state, not failure:
//
//   "Share screen" / "Present now"          → idle, click to start
//   "<participant name> is presenting"      → someone ELSE sharing —
//                                             still clickable to take over
//                                             (or to view; Meet allows
//                                             concurrent presenters).
//   "You are presenting"                    → WE are sharing — clicking
//                                             would re-open the picker;
//                                             callers detect this state
//                                             separately and short-circuit.
//   anything else                           → unknown — error path.
//
// Both aria-label and data-tooltip carry the text depending on Meet's
// build. probePresentingState() extracts the semantic state from whichever
// is present; findPresentButton() returns the clickable element regardless
// of which label variant Meet is currently rendering.

const PRESENT_LABEL_IDLE_RE = MEET.present.idleRe;
const PRESENT_LABEL_SOMEONE_ELSE_RE = MEET.present.someoneElseRe;
const PRESENT_LABEL_SELF_RE = MEET.present.selfRe;

function presentButtonText(el) {
  // Prefer aria-label (used by current builds) but fall back to
  // data-tooltip (older builds). Either may be present, sometimes both.
  return (el.getAttribute('aria-label') || el.getAttribute('data-tooltip') || '').trim();
}

function findPresentButton() {
  // Iterate the small set of toolbar candidates and pick the one whose
  // text matches a known state. Sweeping every aria-label*="present" in
  // the DOM would also match "Stop presenting" overlays from active
  // shares, which is not what we want here.
  const candidates = [
    ...document.querySelectorAll('button[aria-label]'),
    ...document.querySelectorAll('[role="button"][aria-label]'),
    ...document.querySelectorAll('[data-tooltip]'),
  ];
  for (const el of candidates) {
    const t = presentButtonText(el);
    if (!t) continue;
    if (PRESENT_LABEL_IDLE_RE.test(t)) return el;
    if (PRESENT_LABEL_SOMEONE_ELSE_RE.test(t)) return el;
    if (PRESENT_LABEL_SELF_RE.test(t)) return el;
  }
  return null;
}

function probePresentingState() {
  const btn = findPresentButton();
  if (!btn) return { selfPresenting: false, presenterName: null, buttonFound: false };
  const t = presentButtonText(btn);
  if (PRESENT_LABEL_SELF_RE.test(t)) {
    return { selfPresenting: true, presenterName: null, buttonFound: true };
  }
  const m = t.match(PRESENT_LABEL_SOMEONE_ELSE_RE);
  if (m) return { selfPresenting: false, presenterName: m[1], buttonFound: true };
  // Idle ("Share screen" / "Present now") — nobody presenting.
  return { selfPresenting: false, presenterName: null, buttonFound: true };
}

// ---------------------------------------------------------------------------
// Consolidated call-health tick (#226)
// ---------------------------------------------------------------------------
//
// Single 1s setInterval that does ONE DOM pass per tick, diffs against the
// previous snapshot, and emits per-edge IPCs. Replaces five separate
// watchers that each ran their own setInterval + querySelector + previous-
// state tracking. Same IPC channel names as before so main.js consumers
// don't change.
//
// What's NOT folded in (different lifecycle / cadence):
//   - speakingPollInterval (200ms) — performance-sensitive
//   - caption text scraping inside CaptionScraper — content ingestion
//   - DOMSpeakerTracker.checkInterval (2s) — owns its own state machine
//   - startMicMuteWatcher — event-driven MutationObserver
//
// New signals slot in by adding a key to gatherCallHealthSnapshot() plus a
// diff/emit clause below — no new timer needed.

function gatherCallHealthSnapshot() {
  // Mic: button label + data-is-muted tell us whether the mic is wired up.
  // Single querySelector shared with the mic-mute watcher, but that one
  // operates on its own (MutationObserver), so reading here is independent.
  const micBtn = document.querySelector(MEET.mic.anyButton);
  let micHealth = 'unknown';
  if (micBtn) {
    const label = micBtn.getAttribute('aria-label') || '';
    const muted = micBtn.getAttribute(MEET.mic.mutedAttr);
    const ok = (label === MEET.mic.labelOn && muted === 'false')
            || (label === MEET.mic.labelOff && muted === 'true');
    micHealth = ok ? 'healthy' : 'problem';
  }

  // Presenting state — see probePresentingState() for the full label
  // taxonomy. Three states: self / other / none.
  const { selfPresenting, presenterName } = probePresentingState();

  // Participant list — domSpeakerTracker keeps the canonical map; we just
  // snapshot it here. After the recent edge-fired fix in _checkSpeakingChange
  // this is mostly redundant as a heartbeat, but cheap insurance against any
  // edge-emit miss.
  const participants = (typeof domSpeakerTracker !== 'undefined' && domSpeakerTracker.getParticipantList)
    ? domSpeakerTracker.getParticipantList()
    : [];

  // Everyone currently sharing, from the PEOPLE PANE rather than the toolbar.
  //
  // The toolbar has one slot: its label is "<name> is presenting", so it can
  // name exactly one person however many are sharing, and a two-presenter
  // phrasing ("2 people are presenting") would not even match the regex — it
  // would read as nobody presenting. The people pane lists every share as its
  // own tile, so it can say who, and how many.
  const screenShares = (typeof domSpeakerTracker !== 'undefined' && domSpeakerTracker.getScreenShares)
    ? domSpeakerTracker.getScreenShares()
    : [];

  return {
    micHealth,
    chatUnread: hasUnreadChat(),
    chatPaneOpen: isChatPaneOpen(),
    peoplePaneOpen: visiblePeopleTileCount() > 0,
    selfPresenting,
    presenterName, // null when nobody else is presenting (toolbar; single slot)
    screenShares,  // [{ name, id }] — every share, including the bot's own
    participants,
  };
}

// Clears the call-ended watchdog. Assigned by installCallHealthTick (the state
// lives in its closure) and called by autoJoin, which is module-level.
//
// A deliberate leave-and-rejoin — the ONLY way to change the bot's Meet display
// name — looks exactly like a call ending: the Leave button disappears while the
// page tears down, navigates and rejoins. Measured 2026-08-04 on a rename: the
// bot got back in at 20:22:07 and the watchdog declared "in-call UI gone for
// 12s" at 20:22:10, three seconds later, killing a healthy call. The counter had
// carried across the rejoin instead of starting fresh.
//
// It is a race, which is why renames "always seemed a little sketchy": it only
// bites when the new page takes long enough to render.
let resetCallEndedWatchdog = () => {};
// Set the moment WE click Leave. From then on this page's absence of in-call UI
// is expected, not a ghost — so its watchdog must stay quiet.
//
// This is the piece the join-side reset could not cover. On a rename the OLD
// page keeps ticking while the NEW one loads: measured 2026-08-04, the Leave
// button vanished at 21:01:15.5 and the old script fired "in-call UI gone for
// 12s" at 21:01:26.8, nine seconds AFTER the rejoin had already started and
// reset the new instance. Two script instances, and the fix was in the wrong one.
let markDeliberateLeave = () => {};

function installCallHealthTick() {
  let last = {};
  let lastMicReported = 'unknown';
  let lastParticipantsKey = '';
  let captionsMode = false;
  Promise.resolve().then(() => host.getConfig(['captionsMode'])).then((config) => {
    captionsMode = config?.captionsMode === true;
  }).catch(() => {});
  // #417 call-ended detection state (see the block near the end of tick()).
  let _everInCall = false;     // have we ever confirmed admission (seen Leave)?
  let _leaveGoneTicks = 0;     // consecutive ticks with no in-call ground truth
  let _callEndedFired = false; // fire the clean-end signal at most once
  let _leftOnPurpose = false;  // WE clicked Leave — later absence is not a ghost

  // Every join starts from zero. Without this the ticks accrued while leaving
  // are still on the clock when the bot comes back, so a rejoin can be killed by
  // its own predecessor's absence.
  // We clicked Leave. Everything after that is expected quiet.
  markDeliberateLeave = () => {
    if (!_leftOnPurpose) console.log('[electron-meet] left on purpose — call-ended watchdog stood down');
    _leftOnPurpose = true;
  };

  resetCallEndedWatchdog = () => {
    if (_leaveGoneTicks || _callEndedFired || _everInCall) {
      console.log('[electron-meet] call-ended watchdog reset (join starting)');
    }
    _everInCall = false;
    _leaveGoneTicks = 0;
    _callEndedFired = false;
    _leftOnPurpose = false;   // a fresh join is on the hook again
  };

  const tick = () => {
    // Dismiss any blocking Meet onboarding modal before probing the DOM —
    // the overlay sits on top of the UI and would otherwise skew pane /
    // present / button detection below (#227). Also accept the AI-recording
    // disclosure if it appears mid-call (e.g. recording toggled on later) (#130).
    try {
      // The health timer can outlive an admission during a same-page rejoin.
      const admittedCaptions = captionsMode && !_leftOnPurpose && inCallToolbarPresent() &&
        !!(findByAriaLabel(MEET.join.leaveCallLabel) || document.querySelector(MEET.join.leaveCallTooltip));
      dismissBlockingModals({ captionsMode: admittedCaptions });
    } catch { /* non-fatal */ }
    try { acceptRecordingConsentIfPresent(); } catch { /* non-fatal */ }

    // #242: clear a stale error banner once we're actually in the call. The
    // "join button not found" error (#240) could linger after a manual recovery
    // because the clear depends on enterInCallState having re-fired. If the
    // in-call toolbar is present but the status bar still shows .error, reset it.
    try {
      const inCallNow = !!(findByAriaLabel(MEET.join.leaveCallLabel) || document.querySelector(MEET.join.leaveCallTooltip));
      const statusEl = document.getElementById('vibeconf-status');
      if (inCallNow && statusEl && statusEl.classList.contains('error')) {
        sendStatus('Participating in Meet');
      }
    } catch { /* non-fatal */ }

    let next;
    try { next = gatherCallHealthSnapshot(); }
    catch (err) {
      console.warn('[health-tick] snapshot threw:', err.message);
      return;
    }

    // --- Mic ---
    // Original semantics: WARN once on transition into problem, re-broadcast
    // the to-panel error EVERY tick while in problem state (the panel uses
    // it as a persistent banner that needs continuous re-assertion), and
    // emit 'healthy' once on recovery.
    if (next.micHealth === 'problem') {
      if (lastMicReported !== 'problem') {
        const btn = document.querySelector(MEET.mic.anyButton);
        const label = btn?.getAttribute('aria-label') || '';
        const muted = btn?.getAttribute(MEET.mic.mutedAttr);
        console.warn('[electron-meet] Mic issue:', label, 'data-is-muted:', muted);
      }
      const btn = document.querySelector(MEET.mic.anyButton);
      const label = btn?.getAttribute('aria-label') || '';
      meetProvider.emit(CALL_EVENTS.notice, {
        action: 'error',
        message: `Microphone issue: "${label}". Try reloading the Meet window.`,
      });
    } else if (next.micHealth === 'healthy' && lastMicReported !== 'healthy') {
      meetProvider.emit(CALL_EVENTS.notice, { action: 'mic-status', status: 'healthy' });
    }
    lastMicReported = next.micHealth;

    // --- Chat unread ---
    if (next.chatUnread !== last.chatUnread) {
      meetProvider.emit(CALL_EVENTS.chatUnread, { unread: next.chatUnread });
    }

    // --- Pane state ---
    if (next.chatPaneOpen !== last.chatPaneOpen || next.peoplePaneOpen !== last.peoplePaneOpen) {
      meetProvider.emit(CALL_EVENTS.paneState, {
        chatPaneOpen: next.chatPaneOpen,
        peoplePaneOpen: next.peoplePaneOpen,
      });
    }

    // --- Presenting state ---
    // Match the previous watcher's emit pattern: self-presenting and
    // someone-presenting are independent channels. Self-presenting forces
    // someone-presenting=false (we're the one presenting).
    if (next.selfPresenting !== last.selfPresenting) {
      meetProvider.emit(CALL_EVENTS.selfPresenting, { presenting: next.selfPresenting });
    } else {
      // #68: RECONCILE, not just detect changes.
      //
      // `sharing` has other writers — the capture stream ending sets it false
      // optimistically, which says nothing about whether MEET stopped presenting.
      // When Meet's stop click doesn't take (blocked by the "still visible to
      // others" dialog, button missing after a re-render), the app believes the
      // share is off while Meet is still presenting.
      //
      // An edge detector cannot fix that: this probe still sees `true`, equal to
      // the `true` it saw last tick, so it stays silent — watching the truth once
      // a second and structurally unable to notice anyone disagrees with it.
      //
      // So on every tick where nothing CHANGED, re-assert what is actually on
      // screen. Flagged `reconcile` so the receiver applies the state without
      // re-running the edge-only side effects (the unexpected-drop warning).
      meetProvider.emit(CALL_EVENTS.selfPresenting, {
        presenting: next.selfPresenting,
        reconcile: true,
      });
    }
    // Screen shares, from the people pane. Emitted independently of the toolbar
    // events above because it answers a question they cannot: the toolbar names
    // ONE presenter (latest wins, measured live with three shares up), and it
    // reports nobody at all while the bot is presenting, since self-presenting
    // deliberately suppresses someone-else.
    const sharesKey = JSON.stringify(next.screenShares || []);
    if (sharesKey !== JSON.stringify(last.screenShares || [])) {
      meetProvider.emit(CALL_EVENTS.screenSharesUpdated, next.screenShares || []);
    }

    const someoneElse = !next.selfPresenting && !!next.presenterName;
    const lastSomeoneElse = !last.selfPresenting && !!last.presenterName;
    if (someoneElse !== lastSomeoneElse || next.presenterName !== last.presenterName) {
      meetProvider.emit(CALL_EVENTS.someonePresenting, {
        presenting: someoneElse,
        presenterName: someoneElse ? next.presenterName : null,
      });
    }

    // --- Participants ---
    // Keyed snapshot diff — re-emit only when the list actually changes
    // (name set or speaking flags). The edge-fired path in
    // _checkSpeakingChange handles most updates; this is the heartbeat.
    if (next.participants.length > 0) {
      const key = next.participants
        .map(p => `${p.name}:${p.speaking ? 1 : 0}:${p.isSelf ? 1 : 0}`)
        .sort()
        .join('|');
      if (key !== lastParticipantsKey) {
        lastParticipantsKey = key;
        meetProvider.emit(CALL_EVENTS.participantsUpdated, next.participants);
      }
    }

    // --- Call-ended detection (#417) ---
    // After the call ends (everyone leaves / the tab falls out of the call),
    // Meet collapses its in-call UI: the "Leave call" button vanishes and the
    // toolbar shrinks. The app used to keep reporting in-call and retried
    // captions for MINUTES (2026-07-08: ~9 min of "_enableCaptions: no captions
    // button in DOM"), a ghost state — wait_for_speech just timed out forever.
    // Once we've CONFIRMED admission (seen the Leave button), a SUSTAINED
    // absence of the in-call ground truth — and NOT because we're back on a
    // join/waiting screen — means the call is over. Fire a clean end so the
    // agent's loop exits (main maps this to the auto-left path).
    {
      const hasLeave = !!(findByAriaLabel(MEET.join.leaveCallLabel) || document.querySelector(MEET.join.leaveCallTooltip));
      const bodyLower = (document.body.innerText || '').toLowerCase();
      const onJoinOrWaiting = MEET.join.waitingTexts.some((t) => bodyLower.includes(t)) ||
        !!findByText(MEET.join.joinTextNow) || !!findByText(MEET.join.joinTextAsk) ||
        !!findByText(MEET.join.joinTextAnyway);
      if (hasLeave) { _everInCall = true; _leaveGoneTicks = 0; }
      else if (_everInCall && !onJoinOrWaiting) { _leaveGoneTicks++; }
      else { _leaveGoneTicks = 0; }
      // ~12 consecutive 1s ticks without the Leave button (and not on a
      // join/waiting screen) — long enough to ride out a mid-call re-render,
      // short enough to end the ghost promptly. Fire once.
      if (_leaveGoneTicks >= 12 && !_callEndedFired && !_leftOnPurpose) {
        _callEndedFired = true;
        console.warn('[electron-meet] Call ended — in-call UI gone for ' + _leaveGoneTicks + 's (collapsed toolbar / everyone left). Signaling clean leave (#417)');
        sendStatus('Call ended: the meeting is over (in-call controls disappeared).');
      }
    }

    last = next;
  };

  setInterval(tick, 1000);
  // Fire one immediately so consumers don't have to wait a full second for
  // the first snapshot (e.g. a still-loading panel asking for state).
  tick();
}

// ---------------------------------------------------------------------------
// Auto-join
// ---------------------------------------------------------------------------

// Placeholder until get-meet-bot-name resolves. Deliberately not a plausible
// name: if the race below is ever lost, this is what gets TYPED into Meet's
// name field, and "Unnamed bot" in a participant list is a visible bug rather
// than a bot that looks correctly configured. Keep in step with
// DEFAULT_BOT_NAME in preferences-schema.js (this file runs in the page and
// cannot require it).
let BOT_NAME = 'Unnamed bot';

// Race-sensitive: if Meet's pre-join screen renders before this resolves,
// autoJoin would type the placeholder above into the name input even when the
// user has a different botName configured. Keep the promise around so the
// DOMContentLoaded handler can await it before reading BOT_NAME.
let botNameLoaded = Promise.resolve();
function loadBotName() {
  botNameLoaded = Promise.resolve().then(() => host.getBotName()).then((name) => {
    if (name) {
      BOT_NAME = name;
      console.log('[electron-meet] Loaded botName for this call:', BOT_NAME);
    }
  }).catch((err) => {
    console.warn('[electron-meet] Failed to load botName:', err.message);
  });
}

// (#407: the speaker-debug border that used to live here is gone, and not just
// unused: toggling a class on the tile fed the very MutationObserver that
// counts tile mutations as the speaking signal, so every verdict flip
// manufactured the mutation that flipped it back — a feedback loop that kept
// `speaking` oscillating at poll cadence for as long as the meter churned near
// threshold. If a tile-marking diagnostic ever returns, it must write only
// `vibeconf-`-prefixed classes, which the observer now discards as
// self-authored.)

// Which per-participant speaking signal(s) the tracker's verdict comes from
// (#142). Both signals always RUN and are always logged — this only decides
// which one the verdict is taken from, so the comparison data keeps accruing
// whatever the setting. See DOMSpeakerTracker for what each signal measures.
// Re-read on each 2s scan so it can be changed mid-call.
let speakingDetectionMode = 'meter';
function refreshSpeakingDetectionMode() {
  if (!host) return;
  Promise.resolve().then(() => host.getConfig(['speakingDetectionMode'])).then((r) => {
    const v = r?.speakingDetectionMode;
    if (v && v !== speakingDetectionMode && ['mutation', 'meter', 'either'].includes(v)) {
      console.log('[speaker-tracker] speakingDetectionMode →', v);
      speakingDetectionMode = v;
    }
  }).catch(() => {});
}
// Set by 'trigger-record' (below): the banner is clamped to one line while a
// recording runs — see the .recording rule in ensureStatusBar's stylesheet.
let recordingBannerClamp = false;
function setRecordingBannerClamp(on) {
  recordingBannerClamp = !!on;
  const bar = document.getElementById('vibeconf-status-bar');
  if (bar) bar.classList.toggle('recording', recordingBannerClamp);
}

function ensureStatusBar() {
  if (document.getElementById('vibeconf-status-bar')) return;
  const bar = document.createElement('div');
  bar.id = 'vibeconf-status-bar';
  bar.innerHTML = '<span class="icon"></span><span class="label">Bot\'s view —</span><span class="status" id="vibeconf-status">Initializing...</span>';
  // The bot's own face, as an image data URI the host app may set (this is
  // the Meet page's origin, so it can't fetch app files by URL); the plain
  // glyph otherwise.
  const iconEl = bar.querySelector('.icon');
  const faceUri = (host && host.statusIconUri) || null;
  if (faceUri) {
    const img = document.createElement('img');
    img.src = faceUri; img.alt = '';
    iconEl.appendChild(img);
  } else {
    iconEl.textContent = '🙂';
  }

  const style = document.createElement('style');
  style.textContent = `
    #vibeconf-status-bar {
      position: fixed; top: 0; left: 0; right: 0;
      /* Auto-grow for long messages instead of clipping them off the right
         edge (a full-sentence #404 notice ran past the viewport — unreadable). */
      min-height: 56px;
      /* SOLID cream, opaque: the app's own surface colour (--cream), so the
         window reads as ours at a glance (Stan, 2026-09-24). It replaced a
         Google blue (#8ab4f8) left over from the old dark-Material panel.
         Opaque matters: the old rgba(...,0.82) rendered patchy over the white
         Meet page. The ink rule along the bottom keeps it distinct from the
         cream idle page (/bot-view) it sits on when there is no call. The
         banner is click-through and auto-fades on hover, so Google's UI
         underneath stays usable. */
      background: #FFF4DA; color: #4A3140;
      border-bottom: 1.5px solid #4A3140;
      /* ...and click-through so they stay USABLE for debugging — the banner
         never intercepts pointer events (#bot-view banner is purely a label).
         KEEP THIS even though the banner now auto-fades on hover: an element at
         opacity:0 still receives pointer events, so dropping this would turn the
         faded banner into an invisible click-eater over Meet's top UI. */
      pointer-events: none;
      /* Fades out when the cursor is over it (see the mousemove handler below),
         so it never hides the Meet UI a human is trying to look at. */
      transition: opacity 0.15s ease;
      /* Drop shadow along the bottom edge so the banner reads as FLOATING above
         the real Meet/huddle content beneath it, rather than being part of it. */
      box-shadow: 0 6px 14px rgba(74, 49, 64, 0.28);
      font-family: 'Google Sans', 'Roboto', sans-serif; font-size: 22px;
      font-weight: 500;
      display: flex; align-items: center; padding: 8px 24px; box-sizing: border-box;
      /* The host page's alignment leaks in otherwise (/bot-view centres its body
         text, which floated the status into the middle of the bar). */
      text-align: left;
      z-index: 999999; user-select: none;
      letter-spacing: 0.3px;
    }
    #vibeconf-status-bar .icon { margin-right: 14px; font-size: 26px; flex: none; line-height: 0; }
    #vibeconf-status-bar .icon img { width: 32px; height: 32px; display: block; }
    /* Magenta (--magenta, 6.3:1 on cream), the panel's accent for labels, so
       "Bot's view" reads as a label and the status after it as the message. */
    #vibeconf-status-bar .label { color: #9F0BA4; margin-right: 12px; flex: none; white-space: nowrap; }
    /* The status text takes the remaining width and WRAPS (up to a few lines)
       so the whole message is readable rather than truncated. */
    #vibeconf-status-bar .status {
      color: #4A3140; flex: 1; min-width: 0;
      font-size: 17px; line-height: 1.3;
      white-space: normal; overflow-wrap: anywhere;
      display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 4; overflow: hidden;
    }
    #vibeconf-status-bar .status.error { color: #B31199; font-weight: 700; }
    /* While a call recording runs, the banner must not grow: the recording
       keeps Meet's video tiles (record-region.js), the banner overlays the top
       of the page, and a wrapped multi-line notice reached down over the top
       of the tiles (seen live 2026-09-03). One line, ellipsised — the full
       text is in the session log either way. */
    #vibeconf-status-bar.recording { max-height: 56px; overflow: hidden; }
    #vibeconf-status-bar.recording .status { -webkit-line-clamp: 1; white-space: nowrap; text-overflow: ellipsis; }
    #vibeconf-status-bar .status.active { color: #4A3140; }
    body { padding-top: 56px !important; }
  `;
  document.head.appendChild(style);
  if (recordingBannerClamp) bar.classList.add('recording');
  document.body.prepend(bar);

  // Fade the banner out while the cursor is over it, so it never gets in the
  // way of the Meet UI underneath when a human pokes at the bot's view.
  //
  // The banner is `pointer-events: none` (deliberately click-through), which
  // means it can NEVER receive mouseenter/mouseleave itself — so track the
  // cursor at the document level and compare against the banner's LIVE rect
  // (its height varies: long status messages wrap to several lines).
  // Capture-phase + passive so Meet's own handlers can't swallow the event and
  // we never delay scrolling.
  let barHidden = false;
  const setBarHidden = (hide) => {
    if (hide === barHidden) return;
    barHidden = hide;
    bar.style.opacity = hide ? '0' : '1';
  };
  document.addEventListener('mousemove', (e) => {
    // Full-width banner, so vertical position alone decides.
    setBarHidden(e.clientY <= bar.getBoundingClientRect().bottom);
  }, { capture: true, passive: true });
  // Cursor left the window entirely (possibly while over the banner) — restore,
  // else it could stay invisible until the next mousemove inside the page.
  document.addEventListener('mouseleave', () => setBarHidden(false), { capture: true, passive: true });
}

function sendStatus(status) {
  console.log('[electron-meet] Status:', status);
  ensureStatusBar();
  const el = document.getElementById('vibeconf-status');
  if (el) {
    el.textContent = status;
    el.className = 'status';
    if (status.startsWith('Error')) el.classList.add('error');
    else if (status === 'Participating in Meet') el.classList.add('active');
  }
  // Also notify main process for logging
  meetProvider.emit(CALL_EVENTS.statusUpdate, status);
}

// Poll for the captions button and click it as soon as it appears.
// At admission time the "Leave call" button often renders before "Turn on
// captions" does, so a single click attempt misses and we fall through to
// captionScraper's eventual retry (~30s later). This polls every 250ms
// for up to 30 seconds and clicks at the first opportunity.
// In some layouts (cross-org / guest views, #247) the captions button appears
// late, in a different node, or with a relabeled aria-label — so the old
// fixed-interval poll over a fixed 30s window raced and silently lost (= deaf
// bot). Instead: act immediately if present, then a MutationObserver (childList
// for late insertion, attributes for an existing button whose aria-label flips
// on) catches it whenever/wherever it renders, with a low-freq safety poll, and
// a backstop that ESCALATES the deaf state (#246) instead of giving up silently.
let captionsClickArmed = false;
function clickCaptionsWhenReady() {
  if (captionsClickArmed) return;
  captionsClickArmed = true;
  const startTime = Date.now();
  let settled = false;
  let observer = null;
  let safetyPoll = null;
  let backstop = null;

  const cleanup = () => {
    if (observer) { observer.disconnect(); observer = null; }
    if (safetyPoll) { clearInterval(safetyPoll); safetyPoll = null; }
    if (backstop) { clearInterval(backstop); backstop = null; }
  };

  const attempt = () => {
    if (settled) return true;
    const state = captionsState();
    if (state === 'on') {
      settled = true; cleanup();
      console.log('[electron-meet] [CC] Already on, no click needed (', Date.now() - startTime, 'ms after admission)');
      return true;
    }
    if (state === 'off') {
      settled = true; cleanup();
      setCaptions(true).then((acted) => {
        console.log('[electron-meet] [CC] Turned captions on at', Date.now() - startTime, 'ms after admission (observer;',
          findCaptionsToolbarButton() ? 'via the Captions and translation pop-up)' : 'via the toggle)', acted ? '' : '[nothing to click]');
      });
      return true;
    }
    return false;
  };

  if (attempt()) return;

  observer = new MutationObserver(() => { attempt(); });
  try {
    observer.observe(document.body, {
      childList: true, subtree: true, attributes: true, attributeFilter: ['aria-label'],
    });
  } catch { /* body not ready — the safety poll still covers it */ }

  safetyPoll = setInterval(attempt, 1000);

  // #497: this 60s clock used to start when we ARMED the waiter, which for a
  // bot admitted from the lobby is long before Meet has shown it a toolbar. It
  // spent the whole budget in the waiting room, escalated deaf, and — the part
  // that made it unrecoverable — ran cleanup(), tearing down the observer and
  // the poll. The captions button that rendered moments later was then never
  // clicked by anybody. Two changes: the clock starts at real ADMISSION, and
  // escalating is a REPORT, not a reason to stop watching.
  let admittedAt = inCallToolbarPresent() ? startTime : 0;
  let escalated = false;
  let toolbarGoneTicks = 0;
  backstop = setInterval(() => {
    if (settled) { cleanup(); return; }
    if (!admittedAt) {
      if (inCallToolbarPresent()) {
        admittedAt = Date.now();
        console.log('[electron-meet] [CC] Admitted after', admittedAt - startTime,
          'ms in the lobby — captions clock starts now (#497)');
      }
      return; // still in the lobby: there is no button to miss yet
    }
    // #417: once admitted, a sustained loss of the in-call toolbar means the
    // call ended. Stand down rather than polling for a button forever.
    if (!inCallToolbarPresent()) {
      if (++toolbarGoneTicks >= 60) {
        cleanup();
        console.log('[electron-meet] [CC] In-call toolbar gone for 60s — call over; captions waiter stood down');
      }
      return;
    }
    toolbarGoneTicks = 0;
    if (!escalated && Date.now() - admittedAt > 60_000) {
      escalated = true;
      console.warn('[electron-meet] [CC] Captions button never appeared 60s after admission — escalating deaf (still watching)');
      dumpCaptionDiagnostics('clickCaptionsWhenReady: button never appeared (60s after admission, observer+poll)');
      try { meetProvider.emit(CALL_EVENTS.captionsState, { on: false }); } catch { /* ignore */ }
    }
  }, 1000);
}

// #737 — put the bot's own camera in the GRID rather than in Meet's floating
// self view, so the recorded tile region is a plain rectangle.
//
// WHY: the floating self view overhangs the grid box (measured 2026-09-10, its
// right edge sat 15px past the box at a 1600x900 view), so the union of tiles
// is not the box, and none of the fixed insets bot-view-layout.js relies on
// hold. In the grid, region = (width - 400) x (height - 360) exactly, which is
// what makes a 16:9 recording possible at all (#735).
//
// This makes the raw region WIDER, not narrower — a 2-person call becomes a 2x1
// grid, 2.06:1 -> 2.58:1 — and that is fine and expected: it trades a shape
// nothing can correct for one the view size corrects exactly. It is also what
// Stan asked for on its own merits, so every participant tile is the same size
// in the recording.
//
// Best-effort throughout. Every failure here leaves the bot in a call with a
// floating self view, which is the status quo, so nothing is worth throwing or
// retrying forever over.
const SELF_VIEW_MENU_SETTLE_MS = 400;
let _selfViewInGridDone = false;

function selfGridTile() {
  const SV = MEET.selfView;
  // The local participant's id comes from the People pane row marked "(You)";
  // the grid tile is the element with that id that is NOT inside a panel.
  const row = Array.from(document.querySelectorAll(`[role="listitem"][${MEET.people.idAttr}]`))
    .find((li) => (li.textContent || '').includes(MEET.people.selfMarker));
  const id = row && row.getAttribute(MEET.people.idAttr);
  if (!id) return null;
  return Array.from(document.querySelectorAll(`[${MEET.people.idAttr}="${CSS.escape(id)}"]`))
    .find((el) => !el.closest('[role="complementary"], [role="region"], [role="dialog"], nav, header')) || null;
}

async function showSelfViewInGrid() {
  const SV = MEET.selfView;
  try {
    const tile = selfGridTile();
    if (!tile) return { ok: false, why: 'no self tile in the grid yet' };
    const btn = tile.querySelector(SV.moreOptions);
    if (!btn) return { ok: false, why: 'no More options button on the self tile' };

    // Toggle, not opener: clicking an already-open menu closes it.
    const before = new Set(document.querySelectorAll(SV.menu));
    if (btn.getAttribute(SV.expandedAttr) !== 'true') btn.click();
    await new Promise((r) => setTimeout(r, SELF_VIEW_MENU_SETTLE_MS));

    // Scope to the menu that APPEARED. Meet keeps three unrelated menus in the
    // DOM permanently (see meet-selectors.js selfView.menu), and a page-wide
    // query happily returns those instead.
    const opened = Array.from(document.querySelectorAll(SV.menu)).filter((m) => !before.has(m));
    const scope = opened.length ? opened : [document];
    let item = null;
    for (const root of scope) {
      item = Array.from(root.querySelectorAll(SV.menuItem)).find((el) => {
        const label = el.querySelector(SV.menuItemLabel);
        const text = ((label && label.textContent) || el.textContent || '').trim().toLowerCase();
        return text.includes(SV.showInTileText);
      });
      if (item) break;
    }
    if (!item) {
      // Almost always means it is ALREADY in the grid (Meet drops the item
      // rather than disabling it), which is success, not failure. Close up.
      if (btn.getAttribute(SV.expandedAttr) === 'true') btn.click();
      return { ok: true, why: 'no "Show in a tile" item — already in the grid' };
    }
    if (item.getAttribute('aria-disabled') === 'true') return { ok: false, why: 'item disabled' };
    item.click();
    return { ok: true, why: 'clicked "Show in a tile"' };
  } catch (err) {
    return { ok: false, why: String((err && err.message) || err) };
  }
}

// Meet renders the grid, the People pane and the self tile at different
// moments after admission, so a one-shot attempt at admission misses. Same
// shape as clickCaptionsWhenReady: retry on a slow tick, stop on success, and
// give up quietly rather than polling for the rest of the call.
function showSelfViewInGridWhenReady({ attempts = 20, everyMs = 1000 } = {}) {
  if (_selfViewInGridDone) return;
  let left = attempts;
  const timer = setInterval(async () => {
    if (_selfViewInGridDone) { clearInterval(timer); return; }
    if (!inCallToolbarPresent()) {
      if (--left <= 0) { clearInterval(timer); }
      return; // still in the lobby, or the call ended
    }
    const res = await showSelfViewInGrid();
    if (res.ok) {
      _selfViewInGridDone = true;
      clearInterval(timer);
      console.log('[electron-meet] [self-view] in grid —', res.why, '(#737)');
      return;
    }
    if (--left <= 0) {
      clearInterval(timer);
      console.warn('[electron-meet] [self-view] gave up putting the self view in the grid:', res.why,
        '— recording keeps the floating-self-view shape, which no view size corrects (#735/#737)');
    }
  }, everyMs);
}

// Diagnostic: snapshot the full page DOM when the bot is stuck on an
// unrecognized full-screen state — most importantly the "You can't join this
// video call" denial page, which Meet auto-dismisses after ~30s (too fast to
// catch live in DevTools). Captures once per page-load (the flag resets on the
// reload that navigation triggers), so each denial-retry reload re-captures.
// Fires from BOTH the join-click loop and the admission loop, so we get the DOM
// even when our string-match isn't detecting the denial. The full outerHTML is
// written to a file by the main process (capture-dom handler); the visible text
// is also logged inline so the exact wording lands in the session log.
let _denialDomCaptured = false;
function captureDenialDom(reason) {
  if (_denialDomCaptured) return;
  _denialDomCaptured = true;
  let innerText = '';
  let html = '';
  try { innerText = (document.body && document.body.innerText || '').slice(0, 4000); } catch { /* ignore */ }
  try { html = document.documentElement.outerHTML || ''; } catch { /* ignore */ }
  console.warn('[electron-meet] Denial/limbo DOM capture (' + reason + '). Visible text:\n' + innerText);
  try {
    meetProvider.emit(CALL_EVENTS.domCapture, { reason, url: location.href, innerText, html });
  } catch { /* ignore */ }
}

// Shared denial/removal handling for BOTH the join-click and admission loops
// (#263). The "You can't join this video call" denial can appear at the
// pre-join stage too — where there's no join button, so the bot never advances
// to the admission loop that originally held the #238 self-heal. Detection has
// to run in both places. Returns true if this was a denial/removal page (caller
// should stop its loop and return); on the spurious-denial path it reloads
// (retry count survives via sessionStorage) before returning true.
async function handleDenialPage(bodyText, stage) {
  if (bodyText.includes(MEET.join.denialCantJoin)) {
    console.warn('[electron-meet] Denial page detected (' + stage + '): "You can\'t join this video call"');
    captureDenialDom(stage + ': You cant join this video call');
    // #238: this denial is often SPURIOUS/intermittent — a reload commonly gets
    // straight in. Retry by reloading a few times with backoff before giving up.
    const MAX_DENIAL_RETRIES = 3;
    let tries = 0;
    try { tries = parseInt(sessionStorage.getItem('vibeconf-denial-retries') || '0', 10) || 0; } catch { /* ignore */ }
    if (tries < MAX_DENIAL_RETRIES) {
      tries++;
      try { sessionStorage.setItem('vibeconf-denial-retries', String(tries)); } catch { /* ignore */ }
      const backoff = 2000 * tries; // 2s, 4s, 6s
      sendStatus(`Denied — reloading to retry join (attempt ${tries}/${MAX_DENIAL_RETRIES})`);
      console.warn(`[electron-meet] Denial — reloading to retry (attempt ${tries}/${MAX_DENIAL_RETRIES}, backoff ${backoff}ms)`);
      await delay(backoff);
      window.location.reload();
      return true;
    }
    sendStatus("Error: can't join this video call (host blocked entry or call inaccessible)");
    console.warn('[electron-meet] Denial persisted after', MAX_DENIAL_RETRIES, 'retries — giving up');
    return true;
  }
  if (bodyText.includes(MEET.join.denialRemoved)) {
    sendStatus('Error: removed from the meeting');
    console.warn('[electron-meet] Removal page detected (' + stage + ')');
    return true;
  }
  return false;
}

async function autoJoin(botName) {
  console.log('[electron-meet] ===== AUTO-JOIN STARTING =====');
  // Before anything else: a join in progress is not a call that ended.
  resetCallEndedWatchdog();
  sendStatus('Joining Meet...');

  try {
    await delay(3000);

    // Dismiss dialogs
    for (const label of MEET.join.dismissTexts) {
      const btn = findByText(label);
      if (btn) {
        btn.click();
        await delay(300);
      }
    }

    // Fill name. The persona name should win — if the input is missing, the
    // Electron session is signed in to a Google account and Meet will show
    // the bot under that account's display name instead (see #167). Warn so
    // the mismatch isn't silent.
    let mode = 'guest';
    try {
      const info = await host.getMode();
      if (info?.mode) mode = info.mode;
    } catch (err) {
      console.warn('[electron-meet] get-meet-mode failed, assuming guest:', err.message);
    }
    const nameInput = await findNameInput({ wait: mode === 'guest' });

    if (nameInput) {
      await typeIntoInput(nameInput, botName);
      await delay(1000);
      if (nameInput.value !== botName) {
        const msg = `Persona name "${botName}" didn't stick on the pre-join input (got "${nameInput.value}"). Meet may overwrite it.`;
        console.warn('[electron-meet] ⚠️  ' + msg);
        meetProvider.emit(CALL_EVENTS.notice, { action: 'error', message: msg });
      } else {
        console.log('[electron-meet] Persona name set on pre-join input:', botName);
      }
    } else {
      // No "Your name" input is **expected** in account mode (#170) — the bot
      // is signed in to Google, so Meet skips the guest pre-join and uses the
      // account's display name. Only warn when we're actually in guest mode
      // and the input genuinely wasn't found (something's off).
      if (mode === 'guest') {
        const msg = `Guest mode but no "Your name" input on pre-join after ${NAME_INPUT_WAIT_MS / 1000}s — the bot will appear under whatever Meet picks. Persona was "${botName}".`;
        console.warn('[electron-meet] ⚠️  ' + msg);
        meetProvider.emit(CALL_EVENTS.notice, { action: 'error', message: msg });
      } else {
        console.log('[electron-meet] Account mode — using Google account display name (persona "' + botName + '" is informational).');
      }
    }

    // Check mic health before joining
    const micBtn = document.querySelector(MEET.mic.anyButton);
    if (micBtn) {
      const micLabel = micBtn.getAttribute('aria-label') || '';
      const micMuted = micBtn.getAttribute(MEET.mic.mutedAttr);
      const micHealthy =
        (micLabel === MEET.mic.labelOn && micMuted === 'false') ||
        (micLabel === MEET.mic.labelOff && micMuted === 'true');

      if (!micHealthy) {
        console.warn('[electron-meet] Mic problem on pre-join screen');
        sendStatus('Error: mic issue detected');
        meetProvider.emit(CALL_EVENTS.notice, {
          action: 'error',
          message: `Cannot join: mic issue detected ("${micLabel}").`,
        });
        return;
      }
    }

    // Click join. Use a TIME deadline, not a fixed attempt count (#240): the
    // modal/popup dismissals below each `continue` the loop, so a fixed budget
    // got exhausted by popups on a slow cold join before the real "Ask to join"
    // button finished rendering — and the bot bailed with "join button not
    // found". A wall-clock deadline keeps looking for the button for the full
    // window regardless of how many popups we cleared first.
    let clicked = false;
    let noJoinButtonSeconds = 0;
    const joinDeadline = Date.now() + 60000;
    while (!clicked && Date.now() < joinDeadline) {
      await delay(1000);
      // #263: the "You can't join" denial can show up here at the pre-join
      // stage (no join button to click), so detect + self-heal it in THIS loop
      // too — not just the admission loop below. Reloads on the spurious path.
      if (await handleDenialPage((document.body && document.body.innerText) || '', 'join-click')) return;
      // Clear blocking pre-join overlays before looking for the join button.
      // Known "Others may see your video differently" overlay (#227), gated by
      // heading so we never click an unrelated "Got it":
      if (dismissBlockingModals()) continue;
      // #130: if the AI-recording disclosure dialog is up at pre-join, accepting
      // it ("Join now") IS the join/consent — count it as clicked and move on.
      if (acceptRecordingConsentIfPresent()) { clicked = true; continue; }
      // Meet's "Sign in with your Google account" promo popup can also render
      // before the join panel and delay/overlay the join button (6232133). It
      // isn't in the gated heading list; on the pre-join screen any remaining
      // "Got it" is a promo we want gone, so dismiss it here.
      const gotIt = findByText(MEET.join.gotItText);
      if (gotIt) {
        console.log('[electron-meet] Dismissing pre-join sign-in popup');
        gotIt.click();
        continue;
      }
      // ORDER MATTERS. All EXACT-TEXT matchers run before the fuzzy aria-label
      // ones, because findByAriaLabel builds a SUBSTRING selector
      // (aria-label*="Join" i) and `joinLabel` is just "Join" — which also
      // matches Meet's "Other ways to join" EXPANDER. That greedy match used to
      // sit above the "Switch here" check, so on the lingering-presence pre-join
      // screen the bot clicked the expander and NEVER joined (2026-07-09:
      // `Clicking join: Other ways to joinexpand_more`, in-call never reached).
      //
      // "Switch here" replaces Join now when this Google account already has a
      // lingering presence in the meeting (another tab/device/old session, e.g.
      // a ghost from a hard-killed instance). It joins directly. The button has
      // no aria-label, but its text is reliable; findByText returns the
      // clickable <button> ancestor.
      const joinBtn =
        findByText(MEET.join.joinTextAsk) ||
        findByText(MEET.join.joinTextNow) ||
        findByText(MEET.join.joinTextAnyway) || // future-scheduled meeting ("Join anyway")
        findByText(MEET.join.joinTextSwitch) || // lingering presence — must beat the fuzzy aria match
        findByAriaLabel(MEET.join.joinTextAsk) ||
        findByJoinAriaLabel();

      if (joinBtn) {
        // The guest dialog may have cut the name short (see _guestDialogClicked).
        // The input can still show the whole name while Meet kept a prefix, so
        // retype it rather than trust .value.
        if (_guestDialogClicked) {
          _guestDialogClicked = false;
          const again = MEET.join.nameInputs.map((sel) => document.querySelector(sel)).find(Boolean) || null;
          if (again && botName) {
            await typeIntoInput(again, botName);
            await delay(500);
            console.log('[electron-meet] Retyped persona name after the guest dialog:', inputText(again));
            continue; // look for the join button again: the retype can re-render it
          }
        }
        const btnText = joinBtn.textContent.trim();
        console.log('[electron-meet] Clicking join:', btnText.slice(0, 30));
        joinBtn.click();
        clicked = true;

        if (btnText.includes('Ask to join')) {
          sendStatus('Waiting to be admitted...');
        } else {
          sendStatus('Joining...');
        }
      } else {
        // No join button this tick. On a normal pre-join it appears within a
        // few seconds; if it never comes we're likely stuck on a denial/limbo
        // page that has no join button — most importantly "You can't join this
        // video call" (#263). The #238 self-heal only runs in the admission
        // loop below, which we never reach without clicking join, so this loop
        // would otherwise spin silently until the deadline. Capture the DOM
        // (it auto-dismisses in ~30s) and log periodically so the stuck state
        // is visible.
        noJoinButtonSeconds++;
        if (noJoinButtonSeconds === 4) captureDenialDom('join-click: no join button after 4s');
        if (noJoinButtonSeconds % 10 === 0) {
          console.warn('[electron-meet] Still no join button after', noJoinButtonSeconds,
            's on pre-join (denial/limbo page? see denial-capture-*.html)');
        }
      }
    }

    if (!clicked) {
      sendStatus('Error: join button not found');
      console.warn('[electron-meet] Could not find join button');
      return;
    }

    // Wait for actual admission — keep waiting indefinitely while Meet shows
    // the "waiting to be admitted" UI. The host may take several minutes to
    // notice the request; we should not time out as long as Meet itself is
    // still asking us to wait. We only bail if waiting text disappears AND
    // in-call UI never appears within a grace period (denied / kicked / etc).
    //
    // Why the grace period: at the moment of admission, the waiting text
    // disappears a beat before the in-call toolbar (Leave call / captions
    // buttons) renders. Without slack, the loop sees "no waiting UI, no
    // in-call UI" and bails immediately even though admission succeeded.
    let admitted = false;
    let waitedSeconds = 0;
    let limboSeconds = 0; // consecutive seconds with neither waiting nor in-call UI
    // #243: consecutive seconds still showing the pre-join UI AFTER we clicked
    // join and told the app we were waiting to be admitted. Generous, because a
    // slow pre-join legitimately lingers for a few seconds; anything past this
    // is a click that did not take.
    let stuckOnJoinUISeconds = 0;
    const STUCK_ON_JOIN_UI_SECONDS = 10;
    // Post-admission, Meet shows a LOADING screen (no waiting/join/in-call UI) that
    // can run 20s+ on a slow join before the in-call toolbar renders. At 15s this
    // false-failed a bot that was still being admitted — it declared "couldn't
    // enter", the agent gave up, and the bot then appeared in-call ~7s later. A
    // false abandonment of a working call is worse than a slower real-failure
    // detection, so keep generous slack. (A genuine denial hits handleDenialPage
    // above and fails fast regardless of this grace.)
    const LIMBO_GRACE_SECONDS = 35;
    // #554: knocking on a meeting with nobody left to admit us. Meet itself
    // evicts after ~10.5 minutes; that held a bot (a profile, a port, a slice of
    // a shared box) for 4.5 minutes after the meeting had collapsed. The text is
    // unambiguous, but held for a minute anyway so a host who steps out and
    // straight back in does not lose their bot.
    const NO_HOST_BAIL_SECONDS = 60;
    let noHostSeconds = 0;
    let logEvery = 30;
    while (!admitted) {
      await delay(1000);
      waitedSeconds++;

      // #130: a premium call shows an AI-recording disclosure dialog ("…being
      // recorded and transcribed. Gemini is taking notes.") with a "Join now"
      // button. Its "Join now" also trips hasJoinUI below, so without accepting
      // it the loop waits forever. Click it to consent, then re-evaluate.
      if (acceptRecordingConsentIfPresent()) continue;
      // #240: a "Got it" info modal ("…screen may not appear…", etc.) can also
      // appear during admission and block — clear it before evaluating state.
      if (dismissBlockingModals()) continue;

      const bodyText = document.body.innerText;
      // #330/#376: case-INSENSITIVE — the lobby banner is "Asking to be let in"
      // (capital A) etc., which a case-sensitive match against the lowercase
      // needles missed, so the guard let the seat declare in-call on the lobby.
      const bodyLower = bodyText.toLowerCase();
      const waitingText = MEET.join.waitingTexts.some((t) => bodyLower.includes(t));
      const hasJoinUI = !!findByText(MEET.join.joinTextAsk) || !!findByText(MEET.join.joinTextNow) || !!findByText(MEET.join.joinTextAnyway) || !!findByText(MEET.join.joinTextSwitch);
      const inCallUI =
        findByAriaLabel(MEET.join.leaveCallLabel) ||
        findByAriaLabel(MEET.captions.enableLabelEn) ||
        findByAriaLabel(MEET.captions.disableLabelEn) ||
        findCaptionsToolbarButton() ||
        document.querySelector(MEET.join.leaveCallTooltip);
      // #330/#376: the WAITING ROOM shows a Leave-call control too (so `inCallUI`
      // is truthy there), but NOT the People / Chat toolbar buttons — those only
      // exist once genuinely admitted (confirmed live: 0 People/Chat buttons in
      // the lobby, Leave present). The banner text isn't in document.body.innerText
      // (shadow DOM), so text detection missed the lobby; require a real toolbar
      // button as positive proof of admission instead.
      const inCallToolbar = inCallToolbarPresent();

      // Explicit denial/removal pages — Meet shows one when the host blocks
      // entry or the call is inaccessible. Fail fast (with #238 reload-retry)
      // rather than burning the 15s limbo grace. Shared with the join-click
      // loop above via handleDenialPage (#263).
      if (await handleDenialPage(bodyText, 'admission')) return;

      const noHost = (MEET.join.noHostTexts || []).some((t) => bodyLower.includes(t));
      if (noHost && !inCallToolbar) {
        noHostSeconds++;
        if (noHostSeconds >= NO_HOST_BAIL_SECONDS) {
          sendStatus("Error: couldn't enter call (nobody left to admit the bot)");
          console.warn('[electron-meet] Gave up knocking: Meet says nobody can admit us (',
            noHostSeconds, 's), after', waitedSeconds, 's in the lobby');
          return;
        }
      } else {
        noHostSeconds = 0;
      }

      // #330: the waiting room can expose a "Leave call"-labelled control (and no
      // join UI), so `inCallUI && !hasJoinUI` alone once declared admission on the
      // LOBBY — the seat then played TTS to nobody and reported healthy. Require
      // the waiting-room text to be ABSENT too. This can only DELAY admission by a
      // loop (~1s) while the lobby banner lingers; once truly in-call the banner is
      // gone, so it never blocks a real join.
      if (inCallUI && inCallToolbar && !hasJoinUI && !waitingText) {
        admitted = true;
        try { sessionStorage.removeItem('vibeconf-denial-retries'); } catch { /* ignore */ } // #238: reset on success
        sendStatus('Participating in Meet');
        // Don't try a one-shot captions click here — the toolbar's "Leave
        // call" button often renders before "Turn on captions" does, so a
        // single click attempt at admission misses. Instead kick off a
        // separate waiter that retries every 250ms until the captions
        // button is in the DOM, then clicks it. captionScraper.start()
        // also retries via its own loop, so this is a fast-path overlap.
        clickCaptionsWhenReady();
        // #737: same reasoning as the captions waiter — the self tile and the
        // People pane render after the toolbar does, so this retries.
        showSelfViewInGridWhenReady();
        break;
      }

      if (!waitingText && !hasJoinUI && !inCallUI) {
        limboSeconds++;
        if (limboSeconds === 3) captureDenialDom('admission: limbo (no waiting/join/in-call UI)');
        if (limboSeconds >= LIMBO_GRACE_SECONDS) {
          // Genuine failure: waiting UI gone, never saw in-call UI.
          sendStatus("Error: couldn't enter call (denied or removed?)");
          console.warn('[electron-meet] Lost waiting UI without entering call after',
            waitedSeconds, 's (', limboSeconds, 's in limbo)');
          return;
        }
      } else {
        limboSeconds = 0; // reset whenever a known UI is visible
        _denialDomCaptured = false; // allow a fresh capture if we re-enter limbo
      }

      // #243: we already told the app "Waiting to be admitted..." the moment the
      // join button was CLICKED. If the join UI is still on screen well after
      // that, the click did not take and nobody has knocked — most often because
      // Meet's signed-out pre-join wants a name first and the field is empty, so
      // "Ask to join" is inert.
      //
      // Left alone, the app keeps asserting a knock that never happened. A host
      // then hunts for an admit prompt that cannot exist: measured at ~9 minutes
      // of a live call with an external guest present. Say it plainly instead.
      if (hasJoinUI && !waitingText && !inCallToolbar) {
        stuckOnJoinUISeconds++;
        if (stuckOnJoinUISeconds === STUCK_ON_JOIN_UI_SECONDS) {
          const nameEl = MEET.join.nameInputs.map((sel) => document.querySelector(sel)).find(Boolean);
          const needsName = !!nameEl && !String(nameEl.value || '').trim();
          sendStatus('Notice: NOT waiting to be admitted — still on Meet\'s pre-join screen '
            + stuckOnJoinUISeconds + 's after clicking join, so no request has reached the host. '
            + (needsName
              ? 'Meet is asking for a name and the field is empty, which makes "Ask to join" inert. '
                + 'Nobody will see an admit prompt until that is filled in.'
              : 'The join button is still on screen and the click did not take.')
            + ' Do not tell anyone to look for an admit prompt.');
        }
      } else {
        stuckOnJoinUISeconds = 0;
      }

      if (waitedSeconds % logEvery === 0) {
        console.log('[electron-meet] Still waiting to be admitted (', waitedSeconds, 's )');
        sendStatus(`Waiting to be admitted (${Math.floor(waitedSeconds / 60)}m ${waitedSeconds % 60}s)...`);
      }
    }
  } catch (err) {
    sendStatus('Error: ' + err.message);
    console.error('[electron-meet] Auto-join error:', err);
  }
}

// ---------------------------------------------------------------------------
// DOM Speaker Tracker (from content-script.js)
// ---------------------------------------------------------------------------

// Find the "People" toggle in the bottom bar. Match leniently — with
// participants present the accessible name often carries a count (e.g.
// "People3"), so an exact "People" check misses it. startsWith handles both.
function findPeopleButton() {
  for (const btn of document.querySelectorAll(MEET.people.labelledButton)) {
    const labelId = btn.getAttribute('aria-labelledby');
    if (!labelId) continue;
    const label = document.getElementById(labelId);
    if (label && label.textContent.trim().startsWith(MEET.people.labelPrefix)) return btn;
  }
  return document.querySelector(MEET.people.buttonFallback);
}

// ---------------------------------------------------------------------------
// Raw event capture (#422)
// ---------------------------------------------------------------------------
//
// Every constant in speaking detection was picked by reasoning over a handful
// of observed calls and corrected later when a call went wrong. What has been
// missing is a way to SCORE a change: [speaker-health] aggregates into 5s
// buckets, and timing inside the bucket is the entire subject. "27 mutations in
// these 5 seconds" cannot yield an onset latency, and "104 raised readings"
// cannot tell one 1s gap from twenty 50ms ones — which is exactly the question
// that decides whether METER_HOLD_MS is long enough.
//
// So when speakingEventCapture is on, every observation is written out with its
// timestamp, and the detectors can be re-scored offline at any parameter values
// (see scripts/score-speaking.mjs). None of these constants change what MEET
// does; they only change what we conclude from a recording, so one capture
// sweeps the whole parameter space.
//
// RAW VALUES, NEVER DERIVED BOOLEANS. The indicator is recorded as its actual
// background-position-x, not as "off rest": rest calibration is itself a
// parameter under test (it produced inverted-rest cases on 4% of beats), and a
// boolean has already baked in the answer. Same reason self-audio is recorded
// as loud/quiet edges rather than "suppressed".
//
// Off by default and batched: a 4-person call generates on the order of 300k
// rows an hour, which belongs in its own file, not the session log.
const CAPTURE_FLUSH_MS = 1000;
let speakingEventCapture = false;
let _capBuf = [];
let _capFlushTimer = null;

function refreshSpeakingEventCapture() {
  if (!host) return;
  Promise.resolve().then(() => host.getConfig(['speakingEventCapture'])).then((r) => {
    const on = r?.speakingEventCapture === true;
    if (on === speakingEventCapture) return;
    speakingEventCapture = on;
    console.log('[speaking-capture]', on ? 'ON — writing speaking-events.jsonl' : 'OFF');
    if (!on) { _capBuf = []; }
  }).catch(() => {});
}

// One observation. Kept to short keys because volume is the whole constraint:
// t=ms epoch, k=kind, p=participant, v=raw value, s=source.
function capture(kind, participant, value, source) {
  if (!speakingEventCapture) return;
  _capBuf.push({ t: Date.now(), k: kind, p: participant || null,
    ...(value !== undefined ? { v: value } : {}),
    ...(source ? { s: source } : {}) });
  if (_capFlushTimer) return;
  _capFlushTimer = setTimeout(() => {
    _capFlushTimer = null;
    if (!_capBuf.length) return;
    const rows = _capBuf;
    _capBuf = [];
    meetProvider.emit(CALL_EVENTS.speakingEvents, rows);
  }, CAPTURE_FLUSH_MS);
}

// Our own TTS envelope, published by page-inject (#378).
//
// It no longer gates anything — see _rawSpeaking for the guard that used to
// live there and the call recording that removed it. It is still tracked and
// still captured to speaking-events.jsonl, because "was the bot talking at this
// instant" is the axis every echo question is asked along, and losing it would
// make the next such question unanswerable.
let selfAudioLastLoudAt = 0;
function noteSelfAudioLoud(at) { selfAudioLastLoudAt = Math.max(selfAudioLastLoudAt, at); }

// Meter-level signal (#142). Meet draws each participant's mic meter as three
// divs that all share ONE background-image — a sprite of vertical bars at
// increasing heights — and animates `background-position-x` to pick which bar
// shows. That property IS the level, as a number, so it can be read directly
// instead of inferred from how often the tile churns.
//
// Read from COMPUTED style, on two triggers: every tile mutation (see
// _readMeterNow — the same events the mutation counter consumes, reused as
// "read now" rather than as evidence), and this poll as the backstop.
//
// Measured live 2026-08-12, in two rounds: the level is not an inline style
// (the bar's style attribute is empty) and not the bar's own class either (an
// observer scoped to it saw evt=0 for a whole call). Meet mutates an ANCESTOR
// and the bar's computed background-position-x follows from a stylesheet — so
// there is nothing on the element itself to observe, and getComputedStyle is
// the only route to the value.
const METER_SAMPLE_MS = 50;
// How long a raised reading keeps the meter verdict true — a hangover timer,
// re-armed by every raised reading, so it only counts down once the indicator
// STOPS being raised. Its job is to bridge the rests that occur DURING speech:
// Meet animates this indicator rather than driving it from amplitude, so it
// returns to its resting bar repeatedly mid-utterance.
//
// This hold is the ONLY smoothing on the meter's false edge — the 1s
// combine-layer grace that used to sit on top was deleted in #395 (the tracker
// now reports the true stop edge), so in 'meter' mode a release is real this
// many ms after the last raised reading. In 'mutation'/'either' the 1200ms
// mutation window still smooths.
//
// 400ms, measured (#422). Swept over a 9-call corpus — 2,415 labelled turns
// scored against per-speaker ground truth — which showed hold is purely a
// RELEASE parameter: onset latency and missed turns are invariant across it,
// and only fragmentation and stop latency move.
//
//   hold   missed   onset p50/p90   offset p50/p90   frag   fp s/min
//    150      457       40 / 180       90 /  200     1.91      4.9
//    250      454       40 / 180      190 /  320     1.42      7.5   <- was
//    400      449       40 / 170      340 /  810     1.13     11.3   <- now
//    600      434       10 / 150      560 / 3640     1.07     15.8
//
// At 250ms one human turn was being reported as 1.42 detections: the gaps in
// Meet's animation are routinely longer than that. 400ms cuts it to 1.13 for
// 150ms of added stop latency, and still reports a turn ENDING roughly five
// times faster than the mutation counter running beside it (1790ms p50).
const METER_HOLD_MS = 400;
// How long a raised level must persist (and across at least two readings)
// before the meter's verdict arms. See the attack note in _readPromoted.
const METER_ATTACK_MS = 50;
// Consecutive samples on ONE value that mark it as the meter's resting bar
// (20 x 50ms = 1s of not moving). See the rest note in _sampleMeter.
const METER_REST_SAMPLES = 20;
// Rediscovery cadence for a tile with no live meter element yet. Cheap enough
// at 1s (one querySelectorAll over one small tile) and stops the 50ms sampler
// from walking the subtree of every silent participant.
const METER_DISCOVER_MS = 1000;

class DOMSpeakerTracker {
  constructor() {
    this.participants = new Map();
    // [{ name, id }] for every screen share in the people pane. Rebuilt on each
    // scan so an ended share disappears rather than lingering.
    this.screenShares = [];
    this.observer = null;
    this.isTracking = false;
    this.checkInterval = null;
  }

  start() {
    if (this.isTracking) return;
    this.isTracking = true;
    console.log('[speaker-tracker] started — (debug) set __vibePauseHeal=true in this console to freeze the people-pane self-heal while investigating');
    this._ensurePeoplePaneOpen();
    this.checkInterval = setInterval(() => {
      this._scanParticipants();
      refreshSpeakingDetectionMode();
      refreshSpeakingEventCapture();
      // Self-heal: reopen the people pane whenever it's closed (e.g. a chat
      // read/send switched to the chat pane). _ensurePeoplePaneOpen no-ops when
      // tiles are already present, so this is cheap. Gating on participants.size
      // was wrong — the Map keeps stale entries after the pane closes, so it
      // stayed non-zero and the pane never reopened.
      this._ensurePeoplePaneOpen();
    }, 2000);
    this._startObserving();
    this.speakingPollInterval = setInterval(() => this._pollSpeakingState(), 200);
    this.meterPollInterval = setInterval(() => this._sampleMeters(), METER_SAMPLE_MS);
    // Diagnostic heartbeat (5s): makes a "deaf" window legible after the fact.
    // Per participant: is the tile still attached, is the indicator live, and
    // how many raw indicator class-changes (audio-meter animation) we've seen
    // since the last beat — chg>0 means that person's meter was animating (they
    // were speaking) even if our detection threshold missed it. See #229/#187.
    this.healthInterval = setInterval(() => this._logHealth(), 5000);
  }

  stop() {
    this.isTracking = false;
    if (this.observer) this.observer.disconnect();
    if (this.checkInterval) clearInterval(this.checkInterval);
    if (this.speakingPollInterval) clearInterval(this.speakingPollInterval);
    if (this.meterPollInterval) clearInterval(this.meterPollInterval);
    if (this.healthInterval) clearInterval(this.healthInterval);
  }

  _logHealth() {
    if (!this.isTracking) return;
    const parts = [];
    // info.name, not the map key: the key is Meet's device id now, and a health
    // line reading "spaces/…/devices/567[spk=0]" would be unreadable.
    for (const [, info] of this.participants) {
      const name = info.name;
      const itemLive = info.item ? document.contains(info.item) : false;
      const mut = info._hbSubtreeMut || 0;    // tile mutations since last beat (the detection signal)
      info._hbSubtreeMut = 0;
      // Meter state (#142): 'blind' means no sprite element has been found or
      // none has moved yet, so this participant's verdict is coming from the
      // mutation counter alone. A whole call of blind tiles is the canary that
      // Meet changed the meter DOM — the failure this signal must not repeat
      // silently.
      const st = info.meter;
      const off = st ? (st._hbOffRest || 0) : 0;   // readings off the resting bar since last beat
      // How many readings were triggered by a tile mutation rather than by the
      // 50ms poll. evt=0 while off>0 means the meter is moving with no mutation
      // to ride on (a CSS animation), and the poll alone is carrying it.
      const evt = st ? (st._hbEvents || 0) : 0;
      // Evaluations withheld as our own echo (#378) — not distinct rises: the
      // verdict is re-evaluated on every mutation and every poll, so a single
      // suppressed rise contributes several. Read it as "how much of this beat
      // was spent declining to believe this tile", not as an event count.
      const echo = info._hbEcho || 0;
      info._hbEcho = 0;
      const lvl = st ? (st._hbMaxLvl || 0) : 0;   // loudest excursion this beat
      const avg = st && off ? Math.round((st._hbLvlSum || 0) / off) : 0;
      if (st) { st._hbOffRest = 0; st._hbEvents = 0; st._hbMaxLvl = 0; st._hbLvlSum = 0; }
      // 'n/a' rather than 'blind' when the meter isn't driving the verdict: a
      // disabled signal reading "blind" was misread as the tracker having gone
      // deaf, when in mutation mode the meter's state is simply irrelevant.
      const meterOff = speakingDetectionMode === 'mutation';
      const mtr = !st || !st.calibrated
        ? (meterOff ? 'n/a' : 'blind')
        : `rest=${st.rest} off=${off} evt=${evt} lvl=${lvl}/${avg}`;
      parts.push(`${name}${info.isSelf ? '(self)' : ''}[spk=${info.speaking ? 1 : 0} item=${itemLive ? 'live' : 'STALE'} mut=${mut} mtr=${mtr}${echo ? ' echo=' + echo : ''}]`);
    }
    console.log('[speaker-health] mode=' + speakingDetectionMode
      + ' tiles=' + visiblePeopleTileCount() + ' | ' + (parts.join(' ') || '(no participants tracked)'));
  }

  _ensurePeoplePaneOpen() {
    // DEBUG escape hatch: set `__vibePauseHeal = true` in the Meet view's
    // DevTools console to FREEZE the people-pane self-heal while manually
    // investigating the chat / side panel (it otherwise keeps yanking the side
    // panel back to People). `__vibePauseHeal = false` resumes. Human-only
    // (console), not bot-reachable. contextIsolation:false → the console shares
    // this window. (#284 debugging)
    if (window.__vibePauseHeal) return;
    // Don't fight an in-flight chat read/send — it deliberately switched the
    // side panel to Chat and will restore People when done (#chat-race).
    if (chatPaneBusy) return;
    // Detect "pane is open" by the same structural marker _scanParticipants uses:
    // tiles only exist when the people list is rendered. The previous check used
    // jsname="jrQDbd" + a stale aria-label fallback; once Google rotated jsname
    // the "open" check always returned false and the 2-second loop toggled the
    // pane open→closed→open→closed forever (especially visible under throttling).
    // Only treat the pane as open if tiles are actually visible — switching to
    // chat hides them (display:none) but leaves them in the DOM.
    if (visiblePeopleTileCount() > 0) return;

    // Throttle clicks so a slow Meet load doesn't fire repeated opens before
    // the first click has finished animating. If we just clicked, give it a
    // second to settle before trying again.
    const now = Date.now();
    if (this._lastPeopleClickAt && now - this._lastPeopleClickAt < 1500) return;

    const btn = findPeopleButton();
    if (btn) {
      this._lastPeopleClickAt = now;
      console.log('[speaker-tracker] Opening People pane');
      btn.click();
    }
  }

  // How long a tracked participant may be absent from the people pane before
  // the tracker forgets them. Long enough that a Meet re-render (sub-second)
  // never evicts a live participant, short enough that someone who left stops
  // being reported as present.
  static get GONE_MS() { return 10_000; }

  _scanParticipants() {
    // Scope to the in-call region so "Also invited" and "Waiting to be admitted"
    // people (who share the same listitem markup) aren't registered as present
    // participants (#276). If the region isn't found (Meet DOM change, or the
    // pane is mid-render), fall back to the whole document rather than going
    // blind to speakers — log once so the regression is visible.
    const region = document.querySelector(MEET.people.inCallRegion);
    if (!region && !this._warnedNoInCallRegion) {
      console.warn('[speaker-tracker] in-call region not found — scanning all people tiles (may include also-invited/waiting)');
      this._warnedNoInCallRegion = true;
    }
    if (region) this._warnedNoInCallRegion = false;
    const items = (region || document).querySelectorAll(MEET.people.tile);
    const shares = [];
    // Keys present in THIS scan. Anything tracked but not in here has left the
    // pane, and after a grace period it is dropped (see the prune below).
    const seen = new Set();
    for (const item of items) {
      const name = item.getAttribute('aria-label');
      if (!name) continue;

      // A SCREEN SHARE, not a person. Meet gives each share its own listitem
      // carrying the sharer's name, so this list mixes people and presentations.
      //
      // Measured live 2026-08-04: with one person presenting, the pane held
      // three tiles for two people — the person (devices/555) and their share
      // (devices/567), both labelled "Stan James". Keyed by name, the share
      // overwrote the person, and because a share tile never pulses, that
      // participant read as silent for the ENTIRE call: 0 speaking flags,
      // wait_for_speech timing out at peakSpeakers=0, barge-in blind. Captions
      // still worked, so the bot answered them and nothing looked broken.
      if (isPresentationTile(item)) {
        shares.push({ name, id: item.getAttribute(MEET.people.idAttr) || null });
        continue;
      }

      // Not every listitem is a PERSON, but some non-people still carry audio.
      //
      // Meet renders pseudo-tiles in the same list: a "Merged audio" tile
      // appears when two participants share one microphone (co-located, or the
      // same person joined twice), carrying a data-cohort-id and NO participant
      // id. It was being reported to the agent as somebody in the room.
      //
      // Marked rather than dropped. Dropping it would have been the same bug in
      // a new place: if the merged tile is where those participants' speaking
      // signal lives, discarding it makes them undetectable. So it stays tracked
      // for speech and is filtered out of the list the agent sees.
      const pid = item.getAttribute(MEET.people.idAttr);
      const isPseudo = MEET.people.requireIdForPerson && !pid;
      if (isPseudo) {
        if (!this._loggedPseudoTiles) this._loggedPseudoTiles = new Set();
        if (!this._loggedPseudoTiles.has(name)) {
          this._loggedPseudoTiles.add(name);
          console.log('[speaker-tracker] tile tracked for audio but not a person:', name);
        }
      }
      // Register every participant tile. Detection is mutation-rate based
      // (_checkSpeakingChange), so we no longer need to locate a specific
      // indicator element — which also means a Meet DOM change can't make us
      // skip a participant and go blind to them.

      // Self-detection: Meet's own tile has a "(You)" text node next to the
      // display name (the aria-label is just the name, so we can't infer from
      // that alone). Without this flag the bot's TTS audio meter pulses get
      // counted as someone-is-speaking and cancel the silence timer.
      const isSelf = item.textContent.includes(MEET.people.selfMarker);

      // Keyed by Meet's own per-device id where it exists, falling back to the
      // name. Two people CAN share a display name, and the name-keyed map merged
      // them into one entry — the presentation case just made that reproducible.
      const key = pid || name;

      seen.add(key);
      if (!this.participants.has(key)) {
        if (isSelf) {
          console.log('[speaker-tracker] Identified self tile:', name);
        }
        this.participants.set(key, {
          name, isPseudo, speaking: false, isSelf, item,
          mutTimes: [], lastChange: Date.now(),
        });
      } else {
        const info = this.participants.get(key);
        info.item = item;
        info.isSelf = isSelf;
        info.isPseudo = isPseudo;
        info.name = name;   // a rename keeps the same device id
        info.missingSince = 0;
      }
    }

    // items.length, not seen.size: a pane holding only a SHARE tile is still a
    // rendered pane, and everyone in it has genuinely gone. Gating on people
    // seen would have made a lingering share keep its owner alive forever.
    this._pruneDeparted(seen, items.length > 0);

    // Shares are state, not people. Recomputed from scratch each scan so a share
    // that ENDS disappears — an incremental update would leave a phantom
    // presenter on the board after someone stopped sharing.
    const before = JSON.stringify(this.screenShares || []);
    this.screenShares = shares;
    if (JSON.stringify(shares) !== before) {
      console.log('[speaker-tracker] screen shares:',
        shares.length ? shares.map((s) => s.name).join(', ') : '(none)');
    }
  }

  // Forget participants whose tile is gone for good.
  //
  // Nothing used to leave this Map. A participant who left the call stayed in
  // it forever — still reported to the agent as being in the room — and a
  // REJOIN made it worse: Meet issues a new device id, so the same human came
  // back as a second entry while the dead one lingered. Measured on the
  // 2026-08-13 call, which ended with five rows for four people, two of them
  // "Pepper", the dead one permanently reading `item=STALE mtr=blind`. That
  // pair of symptoms is also what made the logs look like the meter had gone
  // blind for long stretches when detection was in fact working.
  //
  // Two guards, because forgetting a LIVE participant is much worse than
  // keeping a dead one:
  //
  //   - Nothing is pruned when the scan saw no tiles AT ALL. The people pane is
  //     closed during a chat read/send (it shares the side panel), and every
  //     tile disappears from the DOM while it is — pruning then would wipe the
  //     roster, along with each meter's calibration, several times a call.
  //     "No tiles" means no listitems of any kind: a pane showing only a share
  //     is open and rendering, and the people in it really have left.
  //   - A tile must be absent for GONE_MS, not merely absent once. Meet
  //     re-renders tiles sub-second for reasons unrelated to leaving.
  _pruneDeparted(seen, paneRendered) {
    if (!paneRendered) return;       // pane closed / mid-render — see above
    const now = Date.now();
    for (const [key, info] of this.participants) {
      if (seen.has(key)) { info.missingSince = 0; continue; }
      if (!info.missingSince) { info.missingSince = now; continue; }
      if (now - info.missingSince < DOMSpeakerTracker.GONE_MS) continue;
      this.participants.delete(key);
      console.log('[speaker-tracker] forgot departed participant:', info.name,
        `(gone ${Math.round((now - info.missingSince) / 1000)}s)`);
    }
  }

  _startObserving() {
    this.observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (this._isSelfAuthoredMutation(mutation)) continue;
        if (mutation.type === 'attributes' && mutation.attributeName === 'class') {
          this._checkSpeakingChange(mutation.target);
        }
        if (mutation.type === 'childList') {
          for (const node of mutation.addedNodes) {
            if (node.nodeType === 1) this._checkSpeakingChange(node);
          }
        }
      }
    });
    this.observer.observe(document.body, {
      // attributeOldValue so the filter above can diff the class list and tell
      // OUR writes from Meet's — see _isSelfAuthoredMutation.
      attributes: true, attributeFilter: ['class'], attributeOldValue: true,
      childList: true, subtree: true,
    });
  }

  // #407: never let the app's own DOM writes feed the speaking counter. The
  // deleted debug border proved the failure mode — a class toggle on a tile is
  // indistinguishable from Meet's meter churn to a subtree observer, so the
  // tracker literally counted its own output as evidence and oscillated at
  // poll cadence. The contract that makes this checkable: every class the app
  // writes inside Meet's DOM is `vibeconf-`-prefixed. A class mutation whose
  // entire delta is vibeconf-* classes is ours; the tiniest Meet-authored
  // change alongside still counts. childList additions of our own elements
  // (id/class vibeconf-*) are skipped for the same reason.
  _isSelfAuthoredMutation(mutation) {
    if (mutation.type === 'attributes') {
      const oldClasses = String(mutation.oldValue || '').split(/\s+/).filter(Boolean);
      const newClasses = String(mutation.target.className || '').split(/\s+/).filter(Boolean);
      const oldSet = new Set(oldClasses);
      const newSet = new Set(newClasses);
      const delta = [
        ...newClasses.filter((c) => !oldSet.has(c)),
        ...oldClasses.filter((c) => !newSet.has(c)),
      ];
      return delta.length > 0 && delta.every((c) => c.startsWith('vibeconf-'));
    }
    if (mutation.type === 'childList') {
      const nodes = [...mutation.addedNodes, ...mutation.removedNodes];
      const ours = (n) => n.nodeType === 1
        && (String(n.id || '').startsWith('vibeconf-')
          || String(n.className || '').split(/\s+/).some((c) => c.startsWith('vibeconf-')));
      return nodes.length > 0 && nodes.every(ours);
    }
    return false;
  }

  // Detection signal (#229): count mutations WITHIN a participant's tile in a
  // rolling window. Meet's audio meter churns the bar classes 5-10 Hz while
  // someone speaks, so a high tile-mutation rate == speaking. This replaced the
  // old approach of pinning to one structurally-guessed indicator element and
  // watching its className — that broke intermittently when findSpeakingIndicator
  // matched the wrong "3 empty divs" element (mute/pin controls have them too)
  // or held a stale ref after a Meet re-render, going totally deaf (chg=0 in
  // [speaker-health] while the real meter churned). Counting mutations across the
  // whole tile is robust to which element animates, to class-name rotation, and
  // to node swaps.
  _checkSpeakingChange(element) {
    const now = Date.now();
    for (const [, info] of this.participants) {
      if (!info.item) continue;
      // Only count mutations that occur strictly WITHIN this tile — not on an
      // ancestor (e.g. a body-level class change), which isn't tile-specific
      // and would falsely mark everyone speaking at once.
      if (info.item === element || info.item.contains(element)) {
        (info.mutTimes || (info.mutTimes = [])).push(now);
        info._hbSubtreeMut = (info._hbSubtreeMut || 0) + 1;
        capture('mut', info.name);
        // Same event, two readings: count it for the mutation signal, and take a
        // fresh LEVEL off the meter (#142) so the verdict below sees the meter
        // as of this instant rather than as of the last 50ms poll tick.
        this._readMeterNow(info, now);
        this._evaluateSpeaking(info, info.name, now, 'observer');
      }
    }
  }

  // Raw speaking signal #1 of 2: enough tile mutations in the recent window.
  // The slower but battle-tested one; see _isSpeakingByMeter for the level
  // signal that reads Meet's meter directly, and _rawSpeaking for the combine.
  //
  // #407: a Schmitt trigger, not a bare threshold. Arm at >=ARM, release only
  // when the window drains BELOW RELEASE. With a single cutoff, a meter
  // churning right at the threshold rate flapped the verdict every poll tick
  // (drain to 2 -> false; one mutation lands -> 3 -> true; repeat) — 190
  // true/false pairs 1ms apart on one real call. The gap between the two
  // thresholds means one borderline mutation can no longer flip the verdict
  // in either direction: turning ON still takes the full arm count, turning
  // OFF requires the churn to genuinely die down, not momentarily dip.
  _isSpeakingByMutation(info, now) {
    const WINDOW_MS = 1200;
    const ARM_MUTATIONS = 3;     // meter does ~6-12 in this window; idle UI does <3
    const RELEASE_MUTATIONS = 2; // armed survives a dip to 2; drops off below it
    const t = info.mutTimes;
    if (t) while (t.length && now - t[0] > WINDOW_MS) t.shift();
    const count = t ? t.length : 0;
    if (info._mutArmed) {
      if (count < RELEASE_MUTATIONS) info._mutArmed = false;
    } else if (count >= ARM_MUTATIONS) {
      info._mutArmed = true;
    }
    return info._mutArmed === true;
  }

  // -------------------------------------------------------------------------
  // Meter-level signal (#142)
  // -------------------------------------------------------------------------
  //
  // Reads Meet's own mic meter as a LEVEL instead of inferring speech from how
  // much the tile churns. Where the mutation counter needs 3 events inside
  // 1200ms (so ~300-600ms at the meter's 5-10Hz), this arms once the meter has
  // sat off its resting bar for METER_ATTACK_MS — ~50ms from the bar rising.
  //
  // The element is found by BEHAVIOUR, never by class name — Meet's classes
  // rotate on every rebuild, and the last attempt to pin one element
  // (findSpeakingIndicator) is exactly what went deaf. Two properties do the
  // identifying: the meter bars carry a background-image data URI (the sprite),
  // and the real one is the only such element whose background-position-x ever
  // MOVES. A mute/pin decoration can match the first test but never the second,
  // so a static impostor can't be promoted.
  //
  // Until a tile's meter has been seen to move, this signal reports null (not
  // false) and the verdict falls back to the mutation counter. Going deaf is
  // the expensive failure here, so an undiscovered meter must never read as
  // silence.
  _meterState(info) {
    if (!info.meter) {
      info.meter = {
        el: null,             // promoted meter element, once one has moved
        candidates: null,     // sprite-bearing descendants, pre-promotion
        prev: new Map(),      // element -> last sampled background-position-x
        lastVal: null,        // last value from the promoted element...
        sameCount: 0,         // ...and how many samples running it has shown it
        rest: null,           // the resting bar: what this meter shows in silence
        offSince: 0,          // when the current raised-level run started
        calibrated: false,    // true once the meter has moved at least once
        lastMoveAt: 0,        // last reading that held the raised level (post-attack)
        lastDiscoverAt: 0,
        samples: 0,
      };
    }
    return info.meter;
  }

  // Sprite-bearing descendants of a tile: the candidate pool discovery picks
  // from. Deliberately cheap and deliberately dumb — the actual identification
  // is "which of these moves", done over subsequent samples.
  _discoverMeterCandidates(info, st, now) {
    st.lastDiscoverAt = now;
    st.candidates = [];
    st.prev.clear();
    let sawAnyElement = false;
    for (const el of info.item.querySelectorAll('*')) {
      sawAnyElement = true;
      let bg;
      try { bg = getComputedStyle(el).backgroundImage; } catch { continue; }
      if (bg && bg.includes('data:')) st.candidates.push(el);
    }
    if (sawAnyElement && !st.candidates.length && !this._warnedNoSprite) {
      this._warnedNoSprite = true;
      console.warn('[speaker-meter] no sprite-backed elements in participant tiles — '
        + 'Meet may have changed the mic-meter DOM; falling back to mutation counting (#142)');
    }
  }

  _sampleMeters() {
    const now = Date.now();
    for (const [, info] of this.participants) {
      if (!info.item || !document.contains(info.item)) continue;
      if (this._sampleMeter(info, now)) {
        // Only re-evaluate on a meter edge. Calling through on every 50ms
        // sample would be wasted work — _evaluateSpeaking emits only on a
        // change, and the 200ms poll already covers the falling edge.
        this._evaluateSpeaking(info, info.name, now, 'meter');
      }
    }
  }

  // One sample for one participant. Returns true when the meter's own verdict
  // changed, so the caller can re-evaluate immediately (this is the fast path
  // the whole issue is about — no window to fill first).
  _sampleMeter(info, now) {
    const st = this._meterState(info);
    const before = this._isSpeakingByMeter(info, now);

    // Pre-promotion: watch every candidate and promote the first one that
    // moves. Post-promotion: read only that element (one getComputedStyle per
    // participant per sample).
    //
    // Staleness is checked by containment on every sample, not by trusting the
    // reference: a detached node still answers getComputedStyle (with empty
    // strings), so a stale pool would sit there looking silent forever — the
    // exact way the old pinned-element approach went deaf.
    if (st.el && !info.item.contains(st.el)) { st.el = null; st.candidates = null; }
    let watched;
    if (st.el) {
      watched = [st.el];
    } else {
      const poolStale = !st.candidates || !st.candidates.length
        || !info.item.contains(st.candidates[0]);
      if (poolStale && now - st.lastDiscoverAt >= METER_DISCOVER_MS) {
        this._discoverMeterCandidates(info, st, now);
      }
      watched = st.candidates || [];
    }

    // Movers in THIS sample, pre-promotion. Measured live 2026-08-12: Meet's
    // meter is three bars that step together (0px -> -5px / -20px / -40px), so
    // "the first element that moves" is a DOM-order coin flip between them.
    // The centre bar travels furthest and reacts first to sound, so promote by
    // EXCURSION — biggest jump wins — rather than by whichever comes first.
    let best = null;
    for (const el of watched) {
      let v;
      try { v = getComputedStyle(el).backgroundPositionX; } catch { continue; }
      if (v == null) continue;
      const prev = st.prev.get(el);
      st.prev.set(el, v);

      if (st.el !== el) {
        // Still auditioning: a value CHANGE is what proves this is the live
        // meter rather than a static decoration.
        if (prev !== undefined && prev !== v) {
          const travel = Math.abs(parseFloat(v) - parseFloat(prev)) || 0;
          if (!best || travel > best.travel) best = { el, prev, v, travel };
        }
        continue;
      }

      // The resting bar is whatever this meter PARKS on: the same value held
      // for a full second without moving. A speaking meter steps between bars
      // several times a second, so it can't claim rest; a silent one sits still.
      //
      // (The obvious alternative — take the most common value — loses the first
      // utterance of a call, when a raised bar can out-count a rest that has
      // only been seen a few times.)
      this._readPromoted(st, v, now, info, 'poll');
    }

    if (best) {
      st.el = best.el;
      st.candidates = null;
      st.rest = best.prev;         // whatever it sat at before it moved
      st.lastVal = best.v;
      st.sameCount = 1;
      st.calibrated = true;
      st.run = 1;                  // one move seen; the attack still has to be met
      st.offSince = now;
      // The style attribute at promotion answers the question the poll exists
      // to work around: is the level INLINE (observable) or applied from a
      // stylesheet / CSS animation (not observable, poll-only)?
      let inline = '';
      try { inline = (best.el.getAttribute('style') || '').slice(0, 120); } catch { /* ignore */ }
      console.log('[speaker-meter]', info.name,
        'meter found — rest=' + best.prev + ' now=' + best.v + ' travel=' + best.travel
        + ' style="' + inline + '"');
    }

    return this._isSpeakingByMeter(info, now) !== before;
  }

  // Fold one reading of the promoted meter into its state. Shared by the poll
  // and the observer so both paths apply identical rest tracking and attack.
  _readPromoted(st, v, now, info, source) {
    // The raw sprite offset, before any rest comparison — see the capture
    // header on why a derived boolean would be useless here.
    if (info) capture('ind', info.name, v, source);
    // The resting bar is whatever this meter PARKS on: the same value held for
    // a full second without moving. A speaking meter steps between bars several
    // times a second, so it can't claim rest; a silent one sits still.
    //
    // (The obvious alternative — take the most common value — loses the first
    // utterance of a call, when a raised bar can out-count a rest that has only
    // been seen a few times.)
    st.samples++;
    if (v === st.lastVal) st.sameCount = (st.sameCount || 0) + 1;
    else { st.lastVal = v; st.sameCount = 1; }
    if (st.sameCount >= METER_REST_SAMPLES) st.rest = v;

    // Off the resting bar = a raised level. Deliberately NOT "the value
    // changed": the change back DOWN to rest is a change too, and counting it
    // would let a single blip arm the verdict on its way out.
    if (v !== st.rest) {
      st.run = (st.run || 0) + 1;
      if (!st.offSince) st.offSince = now;
      st._hbOffRest = (st._hbOffRest || 0) + 1;
      // How FAR off rest, in px of sprite travel — the loudness, which nothing
      // has ever recorded. The verdict is currently binary (off rest at all),
      // so a quiet sound counts the same as a shout; if the bot's own TTS
      // coming back through someone's speakers is quieter than that person
      // actually talking, a level threshold separates them where no amount of
      // time-smoothing can. This is the number that would show it (#378).
      const lvl = Math.abs(parseFloat(v) - parseFloat(st.rest)) || 0;
      if (lvl > (st._hbMaxLvl || 0)) st._hbMaxLvl = lvl;
      // The MEAN matters more than the max: any real utterance touches the top
      // bar sooner or later, so max saturates (measured: lvl=40 on every
      // speaking beat) and separates nothing. If echo is quieter than speech,
      // it shows up as a lower average excursion across the beat.
      st._hbLvlSum = (st._hbLvlSum || 0) + lvl;
      // Attack requirement: at least two readings, spanning METER_ATTACK_MS, of
      // a raised level before the verdict arms. One raised frame is a keystroke
      // or a chair creak, and with the hold and the grace on top it would have
      // bought 1.25s of "someone is speaking" — the failure that took the
      // analyser's fast path out of service (fastFloorDetection).
      //
      // Expressed in TIME, not in samples, because the two paths observe at
      // different rates: the poll every 50ms, the observer at whatever rate
      // Meet animates. A sample count would silently mean different things.
      if (st.run >= 2 && (now - st.offSince) >= METER_ATTACK_MS) st.lastMoveAt = now;
    } else {
      st.run = 0;
      st.offSince = 0;
    }
  }

  // Event-driven read. Once an element is promoted, the level does not have to
  // wait for the next poll tick: the tracker ALREADY has a document-wide
  // observer feeding the mutation counter, and every mutation inside this
  // participant's tile is exactly the moment Meet redrew their meter. So the
  // churn the old signal COUNTED is reused here as the trigger to READ.
  //
  // Two rounds of live measurement got us here, and both negatives are worth
  // keeping written down (2026-08-12):
  //   - the level is not an inline style — the promoted element's style
  //     attribute is empty, so a `style` observer never fires;
  //   - it is not the element's own class either — an observer scoped to the
  //     bar saw evt=0 across a whole call while the meter was plainly moving.
  // Meet changes something on an ANCESTOR and the bar's computed
  // background-position-x follows from a stylesheet rule. Nothing on the bar
  // itself mutates, which is why the poll exists at all.
  _readMeterNow(info, now) {
    const st = info.meter;
    if (!st || !st.el) return false;
    const before = this._isSpeakingByMeter(info, now);
    let v;
    try { v = getComputedStyle(st.el).backgroundPositionX; } catch { return false; }
    if (v == null) return false;
    st.prev.set(st.el, v);
    st._hbEvents = (st._hbEvents || 0) + 1;
    this._readPromoted(st, v, now, info, 'evt');
    return this._isSpeakingByMeter(info, now) !== before;
  }

  // true / false / null, where null means "this meter hasn't proved itself yet"
  // and the caller should fall back to the mutation counter.
  _isSpeakingByMeter(info, now) {
    const st = info.meter;
    if (!st || !st.calibrated) return null;
    return !!st.lastMoveAt && (now - st.lastMoveAt) < METER_HOLD_MS;
  }

  // The verdict, from whichever signal(s) speakingDetectionMode selects.
  //
  // Both signals are computed every time regardless of the mode, and their
  // disagreement is logged, so the comparison data that decides the eventual
  // default keeps accruing whatever the preference is set to. A blind meter
  // always falls back to mutation counting — no mode can make the tracker
  // deafer than it was before this signal existed.
  _rawSpeaking(info, now) {
    const mut = this._isSpeakingByMutation(info, now);
    const meter = this._isSpeakingByMeter(info, now);
    this._logSignalDisagreement(info, mut, meter, now);
    let verdict;
    if (meter === null || speakingDetectionMode === 'mutation') verdict = mut;
    else if (speakingDetectionMode === 'meter') verdict = meter;
    else verdict = mut || meter;   // 'either' — earliest rising edge of the two

    // NO ECHO GUARD HERE — removed deliberately (#378, and the measurement that
    // undid it). A blanket suppression of every rising edge for 700ms after our
    // own TTS used to sit at this point.
    //
    // A real call with two humans on SPEAKERS, recorded 2026-08-17 and kept at
    // ~/vibeconf-corpus/echo-speakers-2026-08-17 (see tests/fixtures/CORPUS.md),
    // shows nothing for the guard to catch. Of 838 verdict rises, four landed
    // while our own TTS was playing — and at every one of those four, a remote
    // track was LOUD: -13 to -16 dB against a -89 dB quiet floor.
    //
    // There is no moment in that recording where an indicator lit up in an
    // audibly silent room, which is what echo would look like. The guard was
    // withholding rising edges to prevent something the only relevant recording
    // does not contain, and the cost is real: a withheld rise is a late yield to
    // someone genuinely interrupting, which is exactly when yielding matters.
    //
    // Deliberately stated WITHOUT naming who spoke. Meet reassigns participants
    // between WebRTC tracks mid-call, and the track->name attribution (#209)
    // votes using the DOM speaking signal — the very signal under test. That
    // call recorded four participants onto three remote tracks, labelled
    // Stan/Seth/Stan with no track for the fourth, so any per-person claim from
    // it is unsound. "Some track was loud" needs no attribution and is enough.
    //
    // The same recording also shows WHY the original model was wrong: Meet's
    // acoustic echo cancellation strips our voice out of what it transmits.
    // Correlating our outgoing audio against each remote track finds no echo
    // (-0.09), and those tracks run 5-6x QUIETER while we talk. Whatever lights
    // a speaking indicator during our TTS, it is not audible echo in the stream
    // we receive, so a rule built on "they can hear us" was reasoning about a
    // mechanism that is not there.
    //
    // What the data does support is a targeted test rather than a window: the
    // app already runs a ParticipantAudio analyser on every remote track, and a
    // rise while THAT participant's own audio is silent is the actual echo
    // signature. That would have caught the single false rise and left the
    // three real ones alone. Tracked separately; not reinstated here on the
    // strength of one call.
    //
    // The self-audio envelope that fed the guard is KEPT: it is published,
    // captured in speaking-events.jsonl, and it is what made this measurement
    // possible in the first place.
    return verdict;
  }

  // Records how far the meter leads (or trails) the mutation counter on each
  // rising edge, in the shape of the existing [floor-latency] lines: the claim
  // is that reading a level beats counting churn by 300-600ms, and this is what
  // turns that into a measured number on real calls.
  _logSignalDisagreement(info, mut, meter, now) {
    const s = info._sig || (info._sig = { mut: false, meter: false, mutAt: 0, meterAt: 0 });
    if (mut && !s.mut) s.mutAt = now;
    if (meter && !s.meter) s.meterAt = now;
    const rising = (mut && !s.mut) || (meter && !s.meter);
    if (rising && s.mutAt && s.meterAt && Math.abs(s.mutAt - s.meterAt) < 5000) {
      const lead = s.mutAt - s.meterAt;   // >0 = meter got there first
      console.log('[meter-latency]', info.name, (lead >= 0 ? 'meter led by +' : 'meter trailed by ')
        + Math.abs(lead) + 'ms');
      s.mutAt = 0; s.meterAt = 0;
    }
    // Both falling: reset so the next turn measures its own edges.
    if (!mut && !meter) { s.mutAt = 0; s.meterAt = 0; }
    s.mut = mut; s.meter = meter === true;
  }

  // #395: report the TRUE edges — both of them — and nothing else.
  //
  // This used to hold `false` for a SPEAKING_GRACE_MS of 1000ms so a brief
  // animation pause mid-utterance couldn't escape as a premature "stopped"
  // (the 36s-late-response incident). That padding was real and still is —
  // but it belongs to the ONE consumer that needs it, the silence timer, not
  // baked into the shared flag where every other consumer inherits it blind.
  //
  // Barge-in needs the exact opposite bias: it has to know the instant someone
  // actually went quiet, so it can ride out a one-word interjection instead of
  // yielding the floor to it. With the pad in here, the shortest release this
  // tracker could ever report was ~2.1s — longer than the barge-in grace
  // itself — so the grace could never expire into a cleared flag and a single
  // word from a human reliably cut the bot off mid-sentence.
  //
  // The padding is gone entirely rather than relocated: the silence gate that
  // wanted it already has `silenceSeconds`, and a flicker shorter than that
  // threshold merely re-arms its timer. The pad was a second, unnamed silence
  // threshold stacked on the configured one. The rolling window in
  // _rawSpeaking still smooths the signal; what's gone is the one-sided margin
  // on top of it.
  _isSpeaking(info, now) {
    // (The lastTrueAt bookkeeping that lived here served only the deleted
    // grace branch — _logSignalDisagreement keeps its own edge timestamps in
    // info._sig — so it went with it.)
    return this._rawSpeaking(info, now);
  }

  // Shared flip: evaluate speaking, and on an edge emit the IPCs + toggle the
  // debug border. source distinguishes the observer (mutation-driven, catches
  // the true edge instantly) from the 200ms poll (catches the false edge once
  // the window drains, since the observer only fires while mutations arrive).
  _evaluateSpeaking(info, name, now, source) {
    const isSpeaking = this._isSpeaking(info, now);
    if (isSpeaking !== info.speaking) {
      info.speaking = isSpeaking;
      info.lastChange = now;
      console.log('[speaker-tracker] (' + source + ')', name, '→', isSpeaking);
      capture('verdict', name, isSpeaking ? 1 : 0, source);
      meetProvider.emit(CALL_EVENTS.speakingChanged, { name, speaking: isSpeaking });
      meetProvider.emit(CALL_EVENTS.participantsUpdated, this.getParticipantList());
      // #209: feed the page-world CallRecorder the real participant NAME so it can
      // attribute recorded tracks. Scoped action (not the vestigial
      // dom-speaker-change, which the provider round-trips into speakingChanged).
      try {
        window.postMessage({ __botsInCalls: true, __fromExtension: true,
          action: 'speaker-active', payload: { name, speaking: isSpeaking, at: Date.now() } }, '*');
      } catch { /* page not ready — next change re-posts */ }
    } else if (info.speaking && source === 'poll') {
      // Re-assert active speech so local-server's silence timer keeps resetting.
      meetProvider.emit(CALL_EVENTS.speakingChanged, { name, speaking: true });
    }
  }

  _pollSpeakingState() {
    const now = Date.now();
    for (const [, info] of this.participants) {
      if (!info.item) continue;
      this._evaluateSpeaking(info, info.name, now, 'poll');
    }
  }

  getSpeakingNames() {
    return Array.from(this.participants.values())
      .filter((info) => info.speaking)
      .map((info) => info.name);
  }

  // Everyone sharing right now, newest scan wins. Empty when nobody is.
  getScreenShares() {
    return (this.screenShares || []).map((s) => ({ name: s.name, id: s.id }));
  }

  // Everything the tracker watches, pseudo-tiles included and FLAGGED.
  //
  // They must stay in this list: anyoneSpeaking / activeSpeakerCount are derived
  // from it, and a merged-audio tile may be exactly where two co-located
  // people's speech shows up. Filtering happens at the reporting edge, where the
  // question is "who is in the room" rather than "is anyone talking".
  getParticipantList() {
    return Array.from(this.participants.values())
      .map((info) => ({
        name: info.name, speaking: info.speaking,
        isSelf: !!info.isSelf, isPseudo: !!info.isPseudo,
      }));
  }
}

const domSpeakerTracker = new DOMSpeakerTracker();

// ---------------------------------------------------------------------------
// Caption Scraper (from content-script.js)
// ---------------------------------------------------------------------------

class CaptionScraper {
  constructor() {
    this.isRunning = false;
    this.onReady = null; // fires once when caption container is observed
    // Stable per-DOM-child turn IDs. Each caption-container child = one
    // speaker turn (which Meet may continue editing — appending text or
    // rewriting the tail — while it's the bottommost child). WeakMap keyed
    // by DOM node so dead nodes drop out.
    //
    // Snapshot model (#178): each tick we send the full current state of
    // visible turns to local-server, which upserts them and marks settled
    // anything that's no longer bottommost. The transcript stops being an
    // event log and becomes a map of {turnId → current best-guess text},
    // matching how Meet's caption UI actually behaves.
    //
    // #12 — READ THIS BEFORE TOUCHING ANYTHING DOWNSTREAM OF turnId. Six
    // recurrences of the caption-replay bug (07-22 through 08-11) all trace
    // back to one property of the line below: a turnId identifies a DOM
    // ELEMENT OBJECT, not an utterance and not a speaker.
    //
    // Consequences, in the order they bite:
    //
    //   • A turn's text GROWS. While someone talks, Meet appends to the SAME
    //     node, so one turnId walks "So" → "So the answer" → "So the answer
    //     is we should ship it" across polls. Re-delivering a turn because its
    //     text got longer is correct; the agent needs the new words.
    //   • Old turns never leave. Meet keeps every row in the document (221
    //     observed on the 08-11 call) and we re-send all of them every poll,
    //     so the vast majority of any snapshot is history by construction.
    //   • If Meet swaps the element, identity is LOST. A UI re-render (or
    //     virtualized-list recycling — we've never pinned down which) builds a
    //     fresh object for a row that looks identical on screen. The WeakMap
    //     has never seen it, so it mints a new turnId and the server sees
    //     minutes-old speech as brand new. That is the whole bug family.
    //
    // The "so dead nodes drop out" note above describes the intent, but note
    // what it does NOT give you: a WeakMap only releases a key once it's
    // garbage collected, and a row still in the container is strongly
    // reachable. So a miss on a row that's currently ON SCREEN cannot be a
    // dropped entry — it is proof the element was replaced.
    //
    // Fixed (2026-08-14, Stan): local-server.js's updateTurns() no longer
    // tries to recover turnId identity across a re-render at all (that
    // approach — content/position matching against history, "search:
    // lastKnownIdx" — is what recurred six times). It keys identity on the
    // PARTICIPANT instead: Meet never revises a speaker's older turn, so
    // per-speaker turn COUNT (not id) is what a re-render can't touch. See
    // the #12 comment in local-server.js's constructor and updateTurns().
    //
    // Corollary for anyone tempted to "fix" replay here in the scraper: you
    // still cannot. From inside this class a replayed row is indistinguishable
    // from a new one — same shape, same absence from the WeakMap. Only the
    // server, which holds the call's history, can tell them apart.
    //
    // To force a REAL re-render for live/manual testing (verified live
    // 2026-08-14): open DevTools on this BrowserView (`scripts/dev.sh
    // --devtools`) and run
    //   document.querySelector('div[role="region"][aria-label="Captions"]').innerHTML = ''
    // Meet notices within ~10s and self-heals, rebuilding the region with
    // entirely fresh DOM nodes/turnIds. See tests/caption-replay.test.mjs for
    // the full writeup and what to watch for in the session log.
    this._turnIdByChild = new WeakMap();
    this._nextTurnId = 1;
    this._lastSentSnapshot = ''; // for IPC dedup — skip sending if nothing changed
  }

  start() {
    if (this.isRunning) return;
    // Don't click here — clickCaptionsWhenReady (armed in the admission
    // loop) is already polling for the button. Clicking again risks a
    // double-toggle (off → on → off). Just wait for confirmation.
    this._waitForCaptions();
  }

  _enableCaptions() {
    const state = captionsState();
    if (state === 'off') {
      console.log('[electron-meet] [CC] _enableCaptions: turning captions on');
      setCaptions(true).then((acted) => console.log('[electron-meet] [CC] _enableCaptions: done at', Date.now(), acted ? '' : '(nothing to click)'));
    } else if (state === 'on') {
      console.log('[electron-meet] [CC] _enableCaptions: already on');
    } else {
      console.warn('[electron-meet] [CC] _enableCaptions: no captions button in DOM');
      dumpCaptionDiagnostics('_enableCaptions: no captions button in DOM');
    }
  }

  // D (self-heal, #259): a confirmed stall means captions report ON but the
  // stream is frozen — Meet re-rendered the region into a shape the per-child
  // parser reads as empty. Toggle captions OFF then back ON to force Meet to
  // tear down and rebuild the region with a fresh structure. Rate-limited so we
  // never thrash; best-effort — if it doesn't clear the stall, the next
  // detection retries. New caption text then auto-clears the deaf state.
  _recoverCaptions() {
    const now = Date.now();
    if (now - (this._lastRecoverAt || 0) < 45000) return; // at most once / 45s
    this._lastRecoverAt = now;
    if (captionsState() !== 'on') {
      console.warn('[caption-stall] recover: captions not on: trying enable only');
      try { this._enableCaptions(); } catch { /* non-fatal */ }
      return;
    }
    console.warn('[caption-stall] recover: toggling captions OFF→ON to rebuild a frozen caption region');
    setCaptions(false).catch((e) => console.warn('[caption-stall] recover off failed: ' + e.message)).then(() => {
      setTimeout(() => {
        try { this._enableCaptions(); } catch (e) { console.warn('[caption-stall] recover re-enable failed: ' + e.message); }
      }, 1200);
    });
  }

  // The toolbar's caption button labels itself "Turn off captions" only when
  // captions are actually ON — more reliable than the [aria-label="Captions"]
  // container (which exists earlier). Poll for that confirmation; if it never
  // flips, RE-CLICK and retry with backoff (the click can land before the button
  // is wired). After the last round, ESCALATE the deaf state (#246) rather than
  // silently giving up — a clicked-but-never-confirmed bot is still deaf.
  //
  // #497: the budget counts FAILED ATTEMPTS, not elapsed rounds. A bot invited
  // by a non-Google address is a guest on every join and is therefore always
  // admitted from Meet's lobby — where there is no toolbar and no captions
  // button at all. Rounds spent there used to consume the budget (30+40+50s
  // ≈ 90s of it), so a host who took longer than that to press admit got a
  // permanently deaf bot, giving up on the very round the real UI rendered.
  // How long the lobby lasts is a human's decision, so no fixed budget can be
  // right: a round with nothing to click is a NOT-YET. It re-arms the same
  // round and costs nothing.
  _waitForCaptions(round = 0) {
    // ×250ms = 6s, 44s, 70s: still three attempted rounds and 120s before
    // escalating deaf, as before (30+40+50). The short first round matters: the
    // first click can land on Meet's auto-opened "Captions and translation"
    // pop-up and not take, and with a 30s first round the bot was deaf for the
    // first half-minute of the call, missing the visitor's opening words
    // (2026-12-11, #971). Re-clicking is safe: setCaptions checks the state first
    // and never toggles captions the wrong way.
    const ROUND_POLLS = [24, 176, 280];
    // While there's no button to click yet (lobby, or the toolbar not rendered),
    // keep the old 30s cadence: those waits repeat for minutes and log as they go.
    const maxPolls = this._notYetRounds ? 120 : (ROUND_POLLS[round] || 200);
    let attempts = 0;
    const poll = setInterval(() => {
      const captionsAreOn = captionsState() === 'on';
      if (captionsAreOn) {
        clearInterval(poll);
        console.log('[electron-meet] [CC] Captions confirmed on at', Date.now(),
          'after', attempts * 250, 'ms (round', round, ')');
        this._observe();
        this._fireReady();
        return;
      }
      // Cheap and only until it's true: remember that we HAVE been in the real
      // room, so a later loss of the toolbar reads as "the call ended" rather
      // than "not admitted yet". Sampled every tick, because admission can come
      // and go well inside one 30s round.
      if (!this._sawToolbar && inCallToolbarPresent()) this._sawToolbar = true;
      if (++attempts > maxPolls) {
        clearInterval(poll);
        // Was there anything to click this round? No button (or no admission
        // yet) means we never actually attempted anything — don't spend budget.
        const admitted = inCallToolbarPresent();
        const buttonPresent = captionsToggleAvailable();
        if (!admitted || !buttonPresent) {
          // #417: waiting forever is only right while there is still a call to
          // wait for. Once we HAVE seen the in-call toolbar, its sustained
          // absence means the meeting ended — keep retrying then and we're the
          // ghost loop that logged "no captions button in DOM" for nine minutes.
          this._toolbarGoneRounds = admitted || !this._sawToolbar
            ? 0 : (this._toolbarGoneRounds || 0) + 1;
          if (this._toolbarGoneRounds >= 2) { // ~1 minute with no in-call UI
            console.warn('[electron-meet] [CC] In-call toolbar gone — the call is over; standing the caption waiter down');
            return;
          }
          this._notYetRounds = (this._notYetRounds || 0) + 1;
          // This can legitimately run for many minutes, so log sparingly.
          if (this._notYetRounds === 1 || this._notYetRounds % 4 === 0) {
            console.warn('[electron-meet] [CC] No captions button to click yet (' +
              (admitted ? 'admitted, button not rendered' : 'still in the lobby') +
              ') — round ' + round + ' costs nothing, still waiting (#497)');
            dumpCaptionDiagnostics('_waitForCaptions: not-yet (round ' + round + ')');
          }
          this._waitForCaptions(round); // same round, budget untouched
          return;
        }
        this._notYetRounds = 0;
        if (round < ROUND_POLLS.length - 1) {
          console.warn('[electron-meet] [CC] Captions never flipped (round', round, ') — re-clicking, retrying with backoff');
          dumpCaptionDiagnostics('_waitForCaptions: not confirmed, round ' + round);
          this._enableCaptions();
          this._waitForCaptions(round + 1);
        } else {
          console.warn('[electron-meet] [CC] Captions never confirmed after', round + 1,
            'attempted rounds — escalating deaf, watcher stays armed (#497)');
          dumpCaptionDiagnostics('_waitForCaptions: gave up after ' + (round + 1) + ' rounds');
          try { meetProvider.emit(CALL_EVENTS.captionsState, { on: false }); } catch { /* ignore */ }
          // #497(b): keep somebody looking at the button. _checkCaptionsButton
          // is the only thing that notices captions coming on later — including
          // a HUMAN clicking CC to rescue the bot — and it runs only from
          // _observe(), which used to be called on the success path alone. So a
          // bot that escalated deaf had nothing watching at all: Seth turned
          // captions on by hand mid-call and Pepper never heard the room again.
          // Deaf is a state to keep watching, not a terminal one.
          this._observe(false);
        }
      }
    }, 250);
  }

  // captionsOn=false is the deaf watch (#497): same polling, but starting from
  // "captions are off", so _checkCaptionsButton re-clicks the button whenever it
  // finally shows up and reports the flip if a human turns captions on for us.
  _observe(captionsOn = true) {
    this.isRunning = true;
    this._captionsOn = captionsOn;
    this._lastReenableAt = 0;
    this._pollInterval = setInterval(() => this._checkCaptions(), 1000);
    // Diagnostic heartbeat (5s): pairs with [speaker-health] to make a deaf
    // window legible — is the captions region present, how many turn nodes are
    // in it, and how long since new caption text actually arrived (#229/#187).
    this._healthInterval = setInterval(() => this._logHealth(), 5000);
  }

  // Captions became usable — tell main once, whether we got here by confirming
  // on the happy path or by being rescued long after escalating deaf (#497).
  _fireReady() {
    if (this._readyFired) return;
    this._readyFired = true;
    if (this.onReady) { try { this.onReady(); } catch {} }
  }

  _logHealth() {
    if (!this.isRunning) return;
    const container = document.querySelector(MEET.captions.region);
    const nodes = container ? [...container.children].filter(c => c.querySelector('img')).length : -1;
    const ageMs = this._lastNewTurnsAt ? (Date.now() - this._lastNewTurnsAt) : null;
    const age = ageMs == null ? 'never' : ageMs + 'ms';
    console.log('[caption-health] on=' + (this._captionsOn ? 1 : 0) +
      ' region=' + (container ? 'yes' : 'NULL') + ' turnNodes=' + nodes + ' lastNewText=' + age);

    // #229/#187: captions ON, region present, turns existed — but no new text for
    // a long time = a STALL (the bot is deaf). The blocker is often a mid-call
    // modal we don't recognize (e.g. one without a [role=dialog]). Auto-capture
    // the screen so it self-documents: list every visible button label (the
    // modal's dismiss button will be in there) + dump any dialog-ish element.
    const STALL_MS = 25000;
    if (this._captionsOn && nodes > 0 && ageMs != null && ageMs > STALL_MS &&
        Date.now() - (this._lastStallDumpAt || 0) > 30000) {
      this._lastStallDumpAt = Date.now();
      try {
        // The real signature seen live (2026-06-23, Samantha): captions ON,
        // turnNodes GROWING (Meet IS rendering), but our per-child span/text
        // extraction yields nothing → the snapshot freezes and the bot goes
        // silently deaf. Dump the caption region's last children so the parser
        // break self-documents — that's the one thing needed to fix it (#259).
        const capKids = container ? [...container.children].slice(-5).map((c, i) => {
          const hasImg = !!c.querySelector('img');
          const span = c.querySelector('span');
          const spanTxt = span ? JSON.stringify((span.textContent || '').trim().slice(0, 30)) : 'NONE';
          const text = JSON.stringify((c.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60));
          return `  [${i}] img=${hasImg} span=${spanTxt} text=${text}\n      html=${(c.outerHTML || '').slice(0, 400)}`;
        }) : [];
        console.warn('[caption-stall] DEAF — no new captions for ' + Math.round(ageMs / 1000) +
          's while captions ON with ' + nodes + ' nodes present (Meet still rendering, parser not reading). Last caption children:\n' + capKids.join('\n'));
        const btns = [...document.querySelectorAll('button, [role="button"]')]
          .filter(isVisible)
          .map(b => ((b.textContent || '').trim() || b.getAttribute('aria-label') || '').slice(0, 40))
          .filter(Boolean);
        const dialogs = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"]')]
          .map(d => (d.outerHTML || '').slice(0, 1500));
        console.warn('[caption-stall] context — visible buttons: ' + JSON.stringify(btns));
        if (dialogs.length) console.warn('[caption-stall] dialog DOM:\n' + dialogs.join('\n---\n'));
      } catch (err) { console.warn('[caption-stall] dump failed: ' + err.message); }
      // Report the stall to main (#259). Main decides whether it's REAL deafness
      // (a remote is speaking) vs a quiet room / the bot's own speech — and only
      // then escalates (🙉 + agent warning) and asks us to self-heal (D). We no
      // longer self-trigger recovery here: that toggled captions during silence.
      try { meetProvider.emit(CALL_EVENTS.captionStall, { ageMs, nodes }); } catch { /* non-fatal */ }
    }
  }

  // Captions can be toggled OFF mid-call (user click, Meet layout change,
  // etc). Before this watcher that failed silently: the container query
  // below returned null forever and the bot went deaf while
  // `wait_for_speech` kept reporting "no one spoke" (real incident,
  // 2026-06-05, 24 minutes). Detect the flip, notify main, try to re-click.
  // TODO(#226): fold into a consolidated health tick.
  _checkCaptionsButton() {
    const on = captionsState() === 'on';
    if (on !== this._captionsOn) {
      this._captionsOn = on;
      console.warn('[electron-meet] [CC] captions flipped', on ? 'ON' : 'OFF', 'mid-call');
      meetProvider.emit(CALL_EVENTS.captionsState, { on });
      if (on) this._fireReady(); // may be the first ready ever, if we escalated deaf (#497)
    }
    if (!on) {
      // Self-heal at most once per 5s — a user deliberately keeping them
      // off shouldn't fight a tight loop.
      const now = Date.now();
      if (now - this._lastReenableAt > 5000) {
        this._lastReenableAt = now;
        // #497: this watcher now also runs while deaf, where the button can be
        // absent for a long time. _enableCaptions() dumps the full toolbar
        // aria-label list every time it finds nothing, so calling it blind here
        // would write that dump to the session log every 5s for the rest of the
        // call. Click when there's a button; otherwise note it at most once a
        // minute and keep watching.
        if (captionsToggleAvailable()) {
          this._enableCaptions();
        } else if (now - (this._lastNoButtonNoteAt || 0) > 60000) {
          this._lastNoButtonNoteAt = now;
          console.warn('[electron-meet] [CC] captions off and no button in the DOM — watching for it (#497)');
        }
      }
    }
  }

  _checkCaptions() {
    try {
      this._checkCaptionsButton();
      const container = document.querySelector(MEET.captions.region);
      if (!container) return;

      // Snapshot every caption block currently in the DOM, in order. Each
      // child is one speaker turn. The bottommost may still be edited by
      // Meet; everything above it is settled (Meet doesn't revise non-current
      // speakers — confirmed empirically).
      //
      // Critical: determine bottommost based on the *DOM* state, then filter
      // out 'You' (the bot's own TTS, which we record separately via
      // addTranscript with the authoritative text). If we filtered before
      // checking bottommost, a Stan turn just above a "You" turn would look
      // bottommost to the server and stay unsettled forever.
      const allChildren = [...container.children].filter(c => c.querySelector('img'));
      const lastChild = allChildren[allChildren.length - 1] || null;
      const turns = [];
      for (const child of allChildren) {
        const span = child.querySelector('span');
        const speaker = span?.textContent?.trim() || 'unknown';
        let text = child.textContent.replace(/\s+/g, ' ').trim();
        if (text.startsWith(speaker)) text = text.slice(speaker.length).trim();
        if (!text) continue;

        // The bot's own speech. Meet labels it "You", and normally we drop it:
        // the app already holds an exact, immediate record of what it told TTS
        // to say, so the caption would be a lossy, laggy duplicate of a perfect
        // one.
        //
        // In realtime mode that perfect record does not exist. The model picks
        // its own words and the app never sees them, so these captions are the
        // ONLY account of what the bot actually said. They go through like
        // anyone else's, under the bot's own name rather than "You", so the
        // transcript reads as one conversation among named participants.
        //
        // Nothing double-counts: in realtime mode the old authoritative path is
        // never written, because TTS is never called.
        const isSelf = speaker === MEET.captions.selfSpeaker;
        if (isSelf && !realtimeMode) continue;
        const speakerName = isSelf ? (realtimeBotName || speaker) : speaker;

        // Assign a stable turn id the first time we see this DOM node.
        let turnId = this._turnIdByChild.get(child);
        if (!turnId) {
          turnId = this._nextTurnId++;
          this._turnIdByChild.set(child, turnId);
        }
        turns.push({ turnId, speaker: speakerName, text, isBottommost: child === lastChild });
      }

      if (turns.length === 0) return;

      // Dedup at the IPC boundary — no point firing on every poll if nothing
      // changed (the server-side updateTurns is idempotent, but skip the
      // serialization cost).
      const snapshot = turns.map(t => `${t.turnId}:${t.speaker}:${t.text}`).join('|');
      if (snapshot !== this._lastSentSnapshot) {
        this._lastSentSnapshot = snapshot;
        this._lastNewTurnsAt = Date.now(); // for [caption-health]
        meetProvider.emit(CALL_EVENTS.captionTurns, { turns });
      }

      // Live-growing caption display on the panel uses the bottommost turn's
      // full accumulated text, which is what users expect to see (matches
      // Meet's own caption UI). Always send — the panel does its own dedup
      // on identical text.
      const last = turns[turns.length - 1];
      meetProvider.emit(CALL_EVENTS.notice, {
        action: 'raw-caption',
        text: last.text,
        speaker: last.speaker,
      });
      meetProvider.emit(CALL_EVENTS.notice, {
        action: 'caption-update',
        payload: { speaker: last.speaker, text: last.text, timestamp: Date.now(), source: 'captions' },
      });
    } catch (err) {
      console.error('[captions] poll error:', err);
    }
  }

  stop() {
    if (this._pollInterval) clearInterval(this._pollInterval);
    if (this._healthInterval) clearInterval(this._healthInterval);
    this.isRunning = false;
  }
}

const captionScraper = new CaptionScraper();

// ---------------------------------------------------------------------------
// Page messages the provider itself needs. The plain relays to the host
// (self-audio, audio-floor, tts-ended, tts-stopped, logs, the avatar's face,
// transcripts, recording) are the preload's, as on every other platform.
// ---------------------------------------------------------------------------

window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  if (!event.data?.__botsInCalls) return;

  if (event.data.action === 'dom-speaker-change') {
    const { name, speaking } = event.data.payload;
    if (name) meetProvider.emit(CALL_EVENTS.speakingChanged, { name, speaking });
  }

  if (event.data.action === 'self-audio') {
    // #378: our own TTS envelope, from page-inject's VirtualMic analyser. Only
    // the LOUD edges matter — see noteSelfAudioLoud.
    const { loud, at, amp } = event.data.payload || {};
    if (loud) noteSelfAudioLoud(at || Date.now());
    // BOTH edges are captured (#422): the echo guard re-scores offline from our
    // own loud/quiet intervals, so the quiet edge is half the record.
    capture('self', null, loud ? 1 : 0, amp != null ? String(amp) : undefined);
  }
});

// ---------------------------------------------------------------------------
// Screen share — click "Present now" in Meet UI
// ---------------------------------------------------------------------------

async function clickPresentNow(shareType) {
  // Already presenting? Meet swaps "Present now" → "Stop presenting"/"Show", so
  // the present button vanishes. Without this check we'd report "Could not find
  // Present button" — which looks like an auth/permission failure when in fact
  // the share is already active (often with the infinity-mirror anti-loop
  // dialog showing). Detect it and tell the caller it's a no-op success.
  const alreadyPresenting =
    document.querySelector(MEET.present.stopAriaPresenting) ||
    document.querySelector(MEET.present.stopAriaSharing) ||
    document.querySelector(MEET.present.stopTooltipPresenting) ||
    document.querySelector(MEET.present.stopTooltipSharing);
  if (alreadyPresenting) {
    console.log('[electron-meet] Already presenting — skipping Present click');
    return 'already-presenting';
  }

  // Meet's "Present now" button — labels cycle through "Share screen" /
  // "Present now" (idle), "<name> is presenting" (someone else sharing),
  // or "You are presenting" (us). We can click the button in any of the
  // first two states; the "You are presenting" / Stop-presenting case
  // was handled by the alreadyPresenting check above. Pre-#226 selector
  // list missed the "<name> is presenting" case in some Meet builds
  // where the label moved from data-tooltip to aria-label, so the bot
  // reported "Could not find button" while the button was right there.
  // Wait for the present button to render. The Meet toolbar can appear a second
  // or two after admission, so a one-shot lookup loses the race when a share is
  // requested early (the automated test surfaced this: "Could not find Present
  // now" logged 1.5s BEFORE "In-call toolbar detected"). Poll up to 10s; also
  // re-check alreadyPresenting each tick in case it flips on mid-wait.
  let presentBtn = findPresentButton();
  if (!presentBtn) {
    const waitStart = Date.now();
    while (Date.now() - waitStart < 10_000) {
      await delay(300);
      if (document.querySelector(MEET.present.stopSelector)) {
        console.log('[electron-meet] Became already-presenting while waiting for Present button');
        return 'already-presenting';
      }
      presentBtn = findPresentButton();
      if (presentBtn) {
        console.log('[electron-meet] Present button appeared after', Date.now() - waitStart, 'ms wait');
        break;
      }
    }
  }

  if (presentBtn) {
    const label = presentButtonText(presentBtn);
    console.log('[electron-meet] Present button found, label="' + label + '"');
    presentBtn.click();
    console.log('[electron-meet] Clicked Present button');

    // Wait for the share picker to appear, then select share type
    await delay(500);

    if (shareType === 'screen') {
      // Full screen share
      const entireScreen =
        findByText(MEET.present.pickerEntireScreenA) ||
        findByText(MEET.present.pickerEntireScreenB);
      if (entireScreen) {
        entireScreen.click();
        console.log('[electron-meet] Selected "entire screen"');
      }
    } else {
      // Window share (for whiteboard)
      const windowOption =
        findByText(MEET.present.pickerWindow) ||
        findByText(MEET.present.pickerEntireScreenA) ||
        findByText(MEET.present.pickerEntireScreenB);
      if (windowOption) {
        windowOption.click();
        console.log('[electron-meet] Selected window/screen share type');
      } else {
        console.log('[electron-meet] Share picker will trigger getDisplayMedia directly');
      }
    }
    return 'started';
  }

  console.warn('[electron-meet] Could not find "Present now" button');
  return 'not-found';
}

// ---------------------------------------------------------------------------
// Studio sound (Meet's voice filter). Disabling it lets non-voice audio (sound
// effects / music via play_audio) pass through the bot's mic — Meet's pipeline
// otherwise suppresses anything that isn't speech. Navigates the in-call UI:
// More options (⋮) → Settings → Audio → toggle "Studio sound" → Close. (Steps
// confirmed live by Stan.) Best-effort with short waits, since menus/dialogs
// animate in.
// #416: true while one of OUR flows is deliberately driving the Settings dialog,
// so the modal sweeper's safety-net close (dismissBlockingModals) doesn't yank
// the dialog out from under it mid-flow. The sweeper only closes a Settings
// dialog that is NOT ours-in-progress = an abandoned/stuck one.
//
// Deliberately named for the DIALOG, not for studio sound: two flows now walk it
// (setStudioSound, setCaptionLanguage), and a flag named after one of them would
// have to be set by the other under a misleading name — or, worse, left unset,
// letting the sweeper slam the dialog shut mid-walk.
let _settingsDialogInProgress = false;

async function setStudioSound(enabled) {
  const waitFor = async (fn, ms = 5000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { try { const el = fn(); if (el) return el; } catch { /* ignore */ } await delay(150); }
    return null;
  };
  const findToggle = () => document.querySelector(MEET.studioSound.toggle);
  const findAudioTab = () =>
    document.querySelector(MEET.studioSound.audioTab) ||
    // a clickable item whose own text is exactly "Audio" (the settings left-nav)
    Array.from(document.querySelectorAll('[role="tab"], [role="menuitemradio"], button, [role="button"], [tabindex]'))
      .find((el) => el.textContent && el.textContent.trim().toLowerCase() === MEET.studioSound.audioTabText && isVisible(el)) || null;
  _settingsDialogInProgress = true; // #416: suppress the sweeper's safety-net close while we drive the dialog
  try {
    // 1) Open the toolbar ⋮ menu. EXACT aria-label match — a substring match also
    //    hits the per-participant "More options for <name>" tile buttons (which
    //    open a pin/remove menu with no Settings). The main toolbar button is
    //    exactly "More options".
    const more = await waitFor(() =>
      document.querySelector(MEET.studioSound.moreOptions));
    if (!more) { console.warn('[studio-sound] step1: toolbar "More options" not found'); return false; }
    more.click();
    console.log('[studio-sound] step1: clicked toolbar More options');

    // 2) Click "Settings" — scope to the just-opened menu's items so we don't
    //    grab some unrelated "Settings" text elsewhere on the page.
    const settings = await waitFor(() =>
      Array.from(document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], li, [role="button"]'))
        .find((el) => el.textContent && el.textContent.trim().toLowerCase().startsWith(MEET.studioSound.settingsText) && isVisible(el)));
    if (!settings) { console.warn('[studio-sound] step2: "Settings" menu item not found'); return false; }
    settings.click();
    console.log('[studio-sound] step2: clicked Settings');

    // 3) Wait for the Settings dialog, then make sure we're on the AUDIO tab.
    //    Meet may open it on a different tab — click Audio and VERIFY the Studio
    //    sound toggle actually appears, retrying the tab click a few times.
    await waitFor(() => document.querySelector('[role="dialog"]'));
    let sw = findToggle();
    for (let attempt = 0; attempt < 4 && !sw; attempt++) {
      const tab = findAudioTab();
      if (tab) { tab.click(); console.log('[studio-sound] step3: clicked Audio tab (attempt', attempt + 1, ')'); }
      else { console.log('[studio-sound] step3: Audio tab not found (attempt', attempt + 1, ')'); }
      sw = await waitFor(findToggle, 1500);
    }

    if (!sw) {
      // Diagnostic dump so we can see what the dialog actually offers.
      const tabs = Array.from(document.querySelectorAll('[role="tab"], [role="dialog"] [role="button"], [role="dialog"] li'))
        .map((el) => (el.getAttribute('aria-label') || el.textContent || '').trim()).filter(Boolean).slice(0, 30);
      console.warn('[studio-sound] step4: "Studio sound" toggle not found. Dialog items:', JSON.stringify(tabs));
    } else {
      const isOn = sw.getAttribute('aria-checked') === 'true' || sw.getAttribute('aria-pressed') === 'true';
      if (isOn !== enabled) { sw.click(); console.log('[studio-sound] step4: toggled Studio sound to', enabled); }
      else { console.log('[studio-sound] step4: Studio sound already', enabled); }
    }

    // 5) Close the dialog — VERIFY it actually closed and retry (#416). A single
    //    best-effort click could miss (Material button race / re-render), leaving
    //    Settings open to block the caption region for minutes. Retry until the
    //    dialog is gone, preferring the Material close action captured live.
    const dialogGone = () => !document.querySelector(MEET.studioSound.settingsDialog);
    for (let attempt = 0; attempt < 5 && !dialogGone(); attempt++) {
      const close = await waitFor(() =>
        document.querySelector(MEET.studioSound.settingsCloseAction) ||
        findByAriaLabel(MEET.studioSound.closeDialogLabel) ||
        document.querySelector(MEET.studioSound.closeDialogSelector), 1500);
      if (close) { close.click(); console.log('[studio-sound] step5: close click (attempt', attempt + 1, ')'); }
      await delay(250);
    }
    if (!dialogGone()) {
      // The sweeper's safety net will finish the job once we drop the guard.
      console.warn('[studio-sound] step5: Settings dialog still open after retries — leaving it to the modal sweeper (#416)');
    }
    return !!sw;
  } catch (e) {
    console.warn('[studio-sound] error:', e.message);
    return false;
  } finally {
    _settingsDialogInProgress = false; // #416: re-arm the sweeper's safety net
  }
}

// Set the caption language: ⋮ → Settings → Captions → "Meeting language".
//
// This is the bot's HEARING, not a display preference. It reads the room through
// Meet's caption region, so a wrong language means Meet emits nonsense from
// perfectly good speech and the agent answers the nonsense — worse than silence,
// and invisible until someone reads the transcript. Meet has no host-level push
// for this (every participant sets their own), so the bot sets its own.
//
// `language` is a BCP-47 tag as Meet spells it in each option's data-value:
// "es-ES", "es-MX", "en-GB", "cmn-Hans-CN", "ar-x-LEVANT". A bare "es" resolves
// to the first option whose tag starts with it, so callers can be lazy.
async function setCaptionLanguage(language) {
  const want = String(language || '').trim();
  if (!want) { console.warn('[caption-language] no language given'); return { ok: false, error: 'no language given' }; }
  const wantLc = want.toLowerCase();

  const waitFor = async (fn, ms = 5000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { try { const el = fn(); if (el) return el; } catch { /* ignore */ } await delay(150); }
    return null;
  };

  // Accessible name of an element, following aria-labelledby. Meet labels this
  // combobox by reference, not with an aria-label, so a plain attribute read
  // finds nothing.
  const accName = (el) => {
    if (!el) return '';
    const direct = (el.getAttribute('aria-label') || '').trim();
    if (direct) return direct;
    const ids = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
    return ids.map((id) => (document.getElementById(id)?.textContent || '').trim()).join(' ').trim();
  };

  const isLanguageLabel = (name) =>
    name.includes(MEET.captionLanguage.comboboxLabel) || name.includes(MEET.captionLanguage.comboboxLabelOld);
  const findCombobox = () =>
    Array.from(document.querySelectorAll(MEET.captionLanguage.combobox))
      .find((el) => isLanguageLabel(accName(el).toLowerCase()) && isVisible(el)) || null;

  const findCaptionsTab = () =>
    Array.from(document.querySelectorAll('[role="tab"], [role="menuitemradio"], button, [role="button"], [tabindex]'))
      .find((el) => (el.textContent || '').trim().toLowerCase() === MEET.captionLanguage.captionsTabText && isVisible(el)) || null;

  // The options live in the element the combobox CONTROLS. Resolve by
  // aria-controls rather than by searching inside the combobox: the wrapper
  // carries data-is-menu-hoisted, so Meet may portal the listbox somewhere else
  // in the document entirely (and data-is-menu-deferred means it may not exist
  // at all until opened). Fall back to any visible listbox.
  const findListbox = (combo) => {
    const id = combo && combo.getAttribute('aria-controls');
    const byId = id ? document.getElementById(id) : null;
    if (byId) return byId;
    return Array.from(document.querySelectorAll(MEET.captionLanguage.listbox)).find(isVisible) || null;
  };

  const optionsIn = (box) => Array.from(box ? box.querySelectorAll(MEET.captionLanguage.option) : []);

  // data-value is the BCP-47 tag and the one durable, semantic hook here. Exact
  // match first, then a prefix match so "es" finds "es-ES", then the visible
  // label as a last resort (Meet's own display text, e.g. "Spanish (Spain)").
  const pickOption = (opts) => {
    const tag = (o) => (o.getAttribute('data-value') || '').toLowerCase();
    return opts.find((o) => tag(o) === wantLc)
      || opts.find((o) => tag(o).startsWith(wantLc + '-'))
      || opts.find((o) => tag(o).startsWith(wantLc))
      || opts.find((o) => (o.getAttribute('aria-label') || '').toLowerCase().startsWith(wantLc))
      || opts.find((o) => (o.textContent || '').trim().toLowerCase().startsWith(wantLc))
      || null;
  };

  _settingsDialogInProgress = true; // #416: hold off the sweeper while we drive the dialog
  try {
    // 1) Toolbar ⋮ — EXACT aria-label, or the per-participant "More options for
    //    <name>" buttons match too and open a menu with no Settings in it.
    const more = await waitFor(() => document.querySelector(MEET.studioSound.moreOptions));
    if (!more) { console.warn('[caption-language] step1: toolbar "More options" not found'); return { ok: false, error: 'More options not found' }; }
    more.click();

    // 2) "Settings" in that menu.
    const settings = await waitFor(() =>
      Array.from(document.querySelectorAll('[role="menuitem"], [role="menuitemradio"], li, [role="button"]'))
        .find((el) => (el.textContent || '').trim().toLowerCase().startsWith(MEET.studioSound.settingsText) && isVisible(el)));
    if (!settings) { console.warn('[caption-language] step2: "Settings" menu item not found'); return { ok: false, error: 'Settings menu item not found' }; }
    settings.click();

    // 3) Captions tab. Meet may open the dialog on any tab, so click and VERIFY
    //    the combobox appears, retrying — the same shape setStudioSound needs for
    //    its Audio tab, and for the same reason (#416).
    await waitFor(() => document.querySelector('[role="dialog"]'));
    let combo = findCombobox();
    for (let attempt = 0; attempt < 4 && !combo; attempt++) {
      const tab = findCaptionsTab();
      if (tab) { tab.click(); console.log('[caption-language] step3: clicked Captions tab (attempt', attempt + 1, ')'); }
      combo = await waitFor(findCombobox, 1500);
    }
    if (!combo) {
      const items = Array.from(document.querySelectorAll('[role="tab"], [role="dialog"] [role="button"], [role="dialog"] li'))
        .map((el) => (el.getAttribute('aria-label') || el.textContent || '').trim()).filter(Boolean).slice(0, 30);
      console.warn('[caption-language] step3: "Meeting language" combobox not found. Dialog items:', JSON.stringify(items));
      return { ok: false, error: 'language dropdown not found' };
    }

    // Read the previous language AFTER opening the listbox (below), from the
    // option Meet marks aria-selected. combo.textContent looked obvious and was
    // wrong: Meet stacks three hidden duplicate label spans inside the combobox,
    // so it returned "Language of the meetingLanguage of the meeting…English"
    // with the real answer buried at the end. Verified live 2026-07-30.
    let before = null;

    // 4) Open the listbox and pick the option.
    combo.click();
    let box = await waitFor(() => findListbox(combo), 3000);
    let opts = optionsIn(box);
    // The currently-selected option is the honest source for "what was it
    // before" — one element, one label, no hidden duplicates.
    const selected = box ? box.querySelector(MEET.captionLanguage.selectedOption) : null;
    if (selected) {
      before = (selected.getAttribute('data-value')
        || (selected.getAttribute('aria-label') || '').trim()
        || (selected.textContent || '').trim()) || null;
    }
    let opt = pickOption(opts);

    // Fallback: the menu is deferred/virtualised and rendered nothing we can
    // match. Meet's listbox supports type-ahead (keydown handler on the ul), so
    // type the tag and let it jump. Deliberately a fallback — typing depends on
    // Meet's display spelling, where data-value does not.
    if (!opt && box) {
      console.log('[caption-language] step4: no matchable option rendered — trying type-ahead for', JSON.stringify(want));
      for (const ch of want) {
        box.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true }));
        await delay(60);
      }
      opts = optionsIn(box);
      opt = opts.find((o) => o.getAttribute('aria-selected') === 'true') || pickOption(opts);
    }

    if (!opt) {
      const sample = opts.slice(0, 8).map((o) => o.getAttribute('data-value')).filter(Boolean);
      console.warn('[caption-language] step4: no option matched', JSON.stringify(want),
        '— rendered options:', opts.length, JSON.stringify(sample));
      return { ok: false, error: 'no caption language matched "' + want + '"', optionCount: opts.length };
    }

    const chosen = opt.getAttribute('data-value') || (opt.getAttribute('aria-label') || '').trim();
    opt.click();
    console.log('[caption-language] step4: selected', JSON.stringify(chosen));

    // 5) Close the dialog, verifying it went (#416) — an abandoned Settings
    //    dialog covers the caption region and the bot goes deaf with no human
    //    there to close it.
    const dialogGone = () => !document.querySelector(MEET.studioSound.settingsDialog);
    for (let attempt = 0; attempt < 5 && !dialogGone(); attempt++) {
      const close = await waitFor(() =>
        document.querySelector(MEET.studioSound.settingsCloseAction) ||
        findByAriaLabel(MEET.studioSound.closeDialogLabel) ||
        document.querySelector(MEET.studioSound.closeDialogSelector), 1500);
      if (close) close.click();
      await delay(250);
    }
    if (!dialogGone()) {
      console.warn('[caption-language] step5: Settings dialog still open after retries — leaving it to the modal sweeper (#416)');
    }
    return { ok: true, language: chosen, previous: before || null };
  } catch (e) {
    console.warn('[caption-language] error:', e.message);
    return { ok: false, error: e.message };
  } finally {
    _settingsDialogInProgress = false; // #416: re-arm the sweeper's safety net
  }
}

// Detect Meet's intermittent screen-share error modal ("Can't share your screen
// / Something went wrong when screen sharing. Please try again."). Returns the
// matched text or null after watching for `ms`.
async function waitForShareError(ms) {
  const errorTexts = MEET.present.errorTexts;
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const txt = document.body?.innerText || '';
    for (const e of errorTexts) if (txt.includes(e)) return e;
    await delay(250);
  }
  return null;
}

// Dismiss that modal. Its button is "Ok" (the old selector only had Close/
// Dismiss/Got it and missed it). Try aria-labels first, then the Ok/OK button text.
function dismissShareErrorModal() {
  const byLabel = document.querySelector(MEET.present.errorDismissSelector);
  if (byLabel) { byLabel.click(); return true; }
  const ok = findByText(MEET.present.okTextA, { exact: true }) || findByText(MEET.present.okTextB, { exact: true });
  if (ok) { ok.click(); return true; }
  return false;
}

function findStopPresentingButton() {
  return document.querySelector(MEET.present.stopAriaPresenting)
    || document.querySelector(MEET.present.stopAriaSharing)
    || document.querySelector(MEET.present.stopTooltipPresenting)
    || document.querySelector(MEET.present.stopTooltipSharing);
}

// Robustly stop presenting (#174). A single click can miss: Meet's toolbar
// auto-hides and re-renders, so the Stop button often isn't in the DOM at the
// instant the agent calls stop_sharing — the old one-shot click then gave up
// and reported "stopped" while Meet was still presenting. Poll-click-verify for
// a few seconds against probePresentingState() (the same "You are presenting"
// ground truth status.sharing is derived from), retrying the click until Meet
// actually leaves the presenting state. For whiteboard shares onStopSharing has
// already closed the share window, so presenting usually ends on its own and we
// confirm on the first tick without needing a click.

// ---------------------------------------------------------------------------
// GoogleMeetProvider — the CallProvider implementation for Google Meet.
//
// The DOM automation must run in the Meet page world (contextIsolation:false),
// so the provider lives here in the preload. main.js is unchanged: it still
// drives the call over the same IPC channels, and the command handlers above
// now delegate to this object. Command methods wrap the existing DOM functions;
// the two screen-share loops moved in verbatim as _runScreenShare/_runStopShare.
//
// Its events are plain in-process events: the trackers, the join flow and the
// command methods call meetProvider.emit(CALL_EVENTS.x, payload), and whoever
// hosts it subscribes with on(). A payload-less event reaches handlers with no
// argument, so a host can forward it without inventing an `undefined`.
// ---------------------------------------------------------------------------
class GoogleMeetProvider extends CallProvider {
  static get id() { return 'google-meet'; }

  constructor() {
    super();
    this._handlers = new Map(); // channel -> Set of handlers
  }

  on(channel, handler) {
    if (!this._handlers.has(channel)) this._handlers.set(channel, new Set());
    this._handlers.get(channel).add(handler);
    return this;
  }
  off(channel, handler) {
    const set = this._handlers.get(channel);
    if (set) set.delete(handler);
    return this;
  }
  emit(channel, ...args) {
    const set = this._handlers.get(channel);
    if (!set) return;
    for (const h of set) {
      try { h(...args); } catch (e) { console.warn('[electron-meet] ' + channel + ' handler failed: ' + e.message); }
    }
  }

  async join(botName) { return autoJoin(botName ?? BOT_NAME); }

  // Click Meet's in-call "Leave call" button so Google registers a clean leave
  // and drops our participant tile immediately. The host calls it on hang-up,
  // before it navigates the view away (without it, tearing the page out from
  // under the call leaves a ghost participant tile for everyone else until
  // Google's server-side timeout reaps it). Returns true if a button was found
  // and clicked; navigating away is still the fallback if no button is here.
  leave() {
    // Before the click: this page is leaving deliberately, so its in-call UI is
    // about to disappear for a reason we already know. Without this the page goes
    // on counting and reports a ghost call ~12s later — landing in the middle of a
    // rename's rejoin and kicking the bot straight back out.
    markDeliberateLeave();
    // #730: a dialog over the toolbar can swallow the click and leave the bot
    // sitting in the call. Clear what we know how to clear first.
    try { dismissBlockingModals(); } catch { /* best effort */ }
    const clicked = this._clickLeave();
    console.log('[electron-meet] leave → Leave-call button ' + (clicked ? 'clicked' : 'NOT found'));
    return clicked;
  }
  _clickLeave() {
    const btn =
      findByAriaLabel(MEET.join.leaveCallLabel) ||
      document.querySelector(MEET.join.leaveCallTooltip);
    if (!btn) return false;
    try { btn.click(); } catch { return false; }
    return true;
  }

  // Fire-and-forget (matches the original handlers, which didn't await).
  setMicMuted(muted) { setMicMuted(muted); }
  setCameraOn(on) { setCameraOff(!on); }
  speak(payload) {
    window.postMessage({
      __botsInCalls: true,
      __fromExtension: true,
      action: CALL_COMMANDS.ACTIONS.playTts,
      payload,
    }, '*');
  }
  async setStudioSound(enabled) { return setStudioSound(enabled); }
  async setCaptionLanguage(language) { return setCaptionLanguage(language); }

  async enableCaptions() { clickCaptionsWhenReady(); }
  async recoverCaptions() { return captionScraper._recoverCaptions(); }

  async readChat() { return readChatFlow(); }
  async sendChat(text) { return sendChatSerial(text); }

  async startShare(shareType) {
    console.log('[electron-meet] Screen share triggered, type:', shareType);
    // The "Something went wrong … Please try again" error is intermittent, so on
    // it we dismiss the modal and RE-attempt the share a couple times before
    // giving up.
    const MAX_ATTEMPTS = 3;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const result = await clickPresentNow(shareType);
      if (result === 'already-presenting') { meetProvider.emit(CALL_EVENTS.selfPresenting, { presenting: true }); return; }
      if (result === 'not-found') { meetProvider.emit(CALL_EVENTS.screenShareError, 'Could not find Present button'); return; }

      const err = await waitForShareError(4000);
      if (!err) return; // no error modal → share proceeded

      console.warn('[electron-meet] Screen share error (attempt ' + attempt + '/' + MAX_ATTEMPTS + '):', err);
      dismissShareErrorModal();
      if (attempt < MAX_ATTEMPTS) {
        await delay(1200);
        console.log('[electron-meet] Retrying screen share…');
      } else {
        meetProvider.emit(CALL_EVENTS.screenShareError, err);
      }
    }
  }

  stopShare() {
    console.log('[electron-meet] Stop sharing triggered');
    const startTime = Date.now();
    let clicks = 0;
    const poll = setInterval(() => {
      if (!probePresentingState().selfPresenting) {
        clearInterval(poll);
        console.log('[electron-meet] Stop sharing confirmed (not presenting) after',
          Date.now() - startTime, 'ms,', clicks, 'click(s)');
        meetProvider.emit(CALL_EVENTS.screenShareStopped);
        return;
      }
      const stopBtn = findStopPresentingButton();
      if (stopBtn) {
        stopBtn.click();
        clicks++;
        console.log('[electron-meet] Clicked stop sharing button (attempt', clicks + ')');
      }
      if (Date.now() - startTime > 4000) {
        clearInterval(poll);
        console.warn('[electron-meet] Stop sharing: still presenting after 4s and',
          clicks, 'click(s) — giving up; the agent will see status.sharing is still true');
        meetProvider.emit(CALL_EVENTS.screenShareStopped);
      }
    }, 300);
  }

  getParticipants() { return domSpeakerTracker.getParticipantList(); }

  // --- Meet-only: the bot-view banner and the realtime voice ------------------

  // The banner stays (it shows status + errors), but its "🤖 Bot's view —"
  // PREFIX is redundant in the thumbnail column — the panel bar right above it
  // already says that. So the host hides just the icon+label there and shows
  // them only when the view is popped into its own window. The status text is
  // untouched, so errors are always visible.
  setBannerPrefixVisible(visible) {
    try {
      const disp = visible ? '' : 'none';
      const icon = document.querySelector('#vibeconf-status-bar .icon');
      const label = document.querySelector('#vibeconf-status-bar .label');
      if (icon) icon.style.display = disp;
      if (label) label.style.display = disp;
    } catch { /* body not ready — ensureStatusBar re-applies on next inject */ }
  }

  // While a recording runs the banner is clamped to one line (#209).
  setRecording(on) { setRecordingBannerClamp(!!on); }

  // EXPERIMENT: a realtime session owns the bot's voice (see realtimeMode).
  setRealtimeVoice(on, botName) {
    realtimeMode = !!on;
    realtimeBotName = realtimeMode ? (botName || '') : '';
  }
}

const meetProvider = new GoogleMeetProvider();

// ---------------------------------------------------------------------------
// In-call setup — idempotent, path-independent (#238)
// ---------------------------------------------------------------------------

// Everything that must happen once the bot is actually in the call: flip the
// app's callStatus to in-call (via the 'Participating' status), start the
// caption/speaker trackers + health tick, and kick off sync. Guarded so it runs
// exactly once per page load, and only when the in-call toolbar (Leave call) is
// actually present. Driven by BOTH the autoJoin success path AND a standalone
// watcher (installInCallWatcher) — so we recover cleanly no matter how we got
// in: normal admission, or manual recovery after a spurious "You can't join
// this video call" page that made autoJoin bail. Before this, a manual recovery
// left Meet in the call but the app stuck at not-joined (no trackers, no sync).
let inCallSetupDone = false;
let inCallWatcher = null;
function enterInCallState() {
  if (inCallSetupDone) return;
  const leaveBtn = findByAriaLabel(MEET.join.leaveCallLabel) ||
    document.querySelector(MEET.join.leaveCallTooltip);
  if (!leaveBtn) return; // not actually in the call yet
  // #330/#376: the "Leave call" control is ALSO on the WAITING ROOM, so leaveBtn
  // alone once made this watcher declare in-call on the lobby (TTS to nobody,
  // reported healthy). The lobby mini-toolbar has NO People/Chat buttons — those
  // appear only once genuinely admitted (confirmed live). Require one as positive
  // proof; no-op (retries next 1.5s tick) until then. The waiting-room BANNER isn't
  // in document.body.innerText (shadow DOM), so text detection alone missed it.
  if (!inCallToolbarPresent()) return; // lobby: Leave present but no People/Chat toolbar
  inCallSetupDone = true;
  if (inCallWatcher) { clearInterval(inCallWatcher); inCallWatcher = null; }
  console.log('[electron-meet] In-call toolbar detected — entering in-call state');

  // Flips the app's callStatus → in-call (main maps 'Participating' → in-call).
  sendStatus('Participating in Meet');

  // Captions: the toolbar's "Leave call" often renders before the captions
  // button, so a one-shot click misses; clickCaptionsWhenReady retries.
  clickCaptionsWhenReady();
  captionScraper.onReady = () => {
    console.log('[electron-meet] Captions ready');
    meetProvider.emit(CALL_EVENTS.captionsReady);
  };
  captionScraper.start();
  domSpeakerTracker.start();
  startMicMuteWatcher();
  installCallHealthTick();

  // Start sync + announce arrival.
  // Not pathname.replace('/', ''): on /meet/<code> that yielded "meet/<code>".
  const meetCode = MEET.meetingCodeFromPath(window.location.pathname);
  if (meetCode) {
    meetProvider.emit(CALL_EVENTS.botJoinedCall, { meetCode, botName: BOT_NAME });
  }
}

// Standalone safety net: poll for the in-call toolbar and run setup the moment
// it appears, regardless of how we entered. Catches manual recovery from the
// spurious denial page (where autoJoin already returned). No-ops once setup is
// done (enterInCallState clears the interval).
function installInCallWatcher() {
  if (inCallWatcher) return;
  inCallWatcher = setInterval(() => {
    if (inCallSetupDone) { clearInterval(inCallWatcher); inCallWatcher = null; return; }
    enterInCallState();
  }, 1500);
}

// ---------------------------------------------------------------------------
// Auto-start after DOM loads
// ---------------------------------------------------------------------------

window.addEventListener('DOMContentLoaded', () => {
  // ALWAYS show the bot-view banner first — on a Meet call, the Meet home, OR a
  // Google sign-in page (logged out, meet.google.com redirects to accounts.
  // google.com). Its whole job is to mark this as the bot's browser view,
  // independent of login state. ensureStatusBar is idempotent; the in-call path
  // refines the text later. Set text directly (not sendStatus, which would ping
  // main with a status update).
  try {
    ensureStatusBar();
    const el = document.getElementById('vibeconf-status');
    if (el) {
      const href = window.location.href;
      // No "Bot's view" prefix — the banner already shows a static "Bot's view —"
      // label, so prefixing here produced a doubled "Bot's view — Bot's view —".
      el.textContent = MEET.url.signInPage.test(href)
        ? "Sign the bot in to Google here"
        : MEET.url.meetingCodePath.test(window.location.pathname)
          ? "Google Meet"
          : href.includes(MEET.url.host)
            ? "Google Meet home (not in a call)"
            // The idle landing page (vibeconferencing.com/bot-view) or any other
            // non-Meet page: don't claim it's Google Meet home.
            : "Not in a call";
    }
  } catch { /* body not ready */ }

  // #346: classify what we ACTUALLY landed on before deciding to automate. See
  // MEET.classifyLanding for why sign-in is tested first and why the host test
  // is on hostname rather than a substring of the href.
  //
  // Join automation runs ONLY on a meeting-code URL. Everything else is
  // reported to main, which is the side that knows whether a join was in
  // flight — a landing that is perfectly normal when idle (the bot-view page,
  // Meet home after a call) is a hard failure when we were mid-join. Reporting
  // the fact and letting main judge it keeps that decision in one place.
  const landing = MEET.classifyLanding({
    href: window.location.href,
    hostname: window.location.hostname,
    pathname: window.location.pathname,
  });
  if (landing !== 'meeting') {
    if (landing === 'sign-in') {
      console.warn('[electron-meet] Google identity/sign-in challenge at ' + window.location.pathname
        + ' — join automation cannot proceed until a human signs the bot in.');
    } else if (landing === 'not-meet') {
      console.log('[electron-meet] Not a Meet page (banner shown), skipping automation');
    } else {
      console.log('[electron-meet] Meet home/landing (no meeting code) — skipping join automation');
    }
    try {
      meetProvider.emit(CALL_EVENTS.landing, { landing, url: window.location.href });
    } catch { /* ignore */ }
    return;
  }

  // Watch for pre-join screen
  (async () => {
    sendStatus('Loading Meet...');

    // Make sure the config-loaded botName has had a chance to land before we
    // type into Meet's name field. Without this await the IPC roundtrip can
    // lose to Meet's pre-join render and we'd type the placeholder name.
    await botNameLoaded;

    // Standalone safety net runs the whole time, so even if autoJoin bails on a
    // spurious "You can't join" page and the operator manually recovers, the
    // moment the in-call toolbar appears we set up trackers + sync + status
    // (#238). enterInCallState is idempotent, so the normal path below and this
    // watcher converge without double-setup.
    installInCallWatcher();

    for (let i = 0; i < 30; i++) {
      const nameInput =
        MEET.join.nameInputs.map((sel) => document.querySelector(sel)).find(Boolean) || null;
      const joinBtn = findByText(MEET.join.joinTextAsk) || findByText(MEET.join.joinTextNow) || findByText(MEET.join.joinTextAnyway) || findByText(MEET.join.joinTextSwitch);

      if (nameInput || joinBtn) {
        await autoJoin(BOT_NAME);
        break;
      }
      await delay(1000);
    }

    // Normal path: if admission succeeded, set up now (don't wait up to 1.5s for
    // the watcher tick). No-ops if the watcher already ran it, or if we're not
    // actually in the call yet (the watcher will catch it later).
    enterInCallState();
  })();
});

// Hand the provider what it needs from the host. Call once, right after
// require() and before the page's DOMContentLoaded:
//   getBotName()       → Promise<string>, the name to join as
//   getMode()          → Promise<{ mode: 'guest' | 'account' }>
//   getConfig(keys)    → Promise<object>, the app's values for those keys
//                        captionsMode: true opts in to post-admission captions popup dismissal
//   statusIconUri      optional data: URI for the bot-view banner's face
function startGoogleMeet(h) {
  host = h;
  loadBotName();
  refreshSpeakingDetectionMode();
  refreshSpeakingEventCapture();
  return meetProvider;
}

module.exports = { meetProvider, GoogleMeetProvider, startGoogleMeet };
