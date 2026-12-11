// Notices a calling app's web client signing out under a bot (#964).
//
// The standby view already ticks to watch for calls; it feeds each tick's
// readSessionState() result here. A change is reported only once it has held:
// signed out for holdMs straight (a reload or a redraw passes through pages
// that are neither), signed in at once. 'unknown' (loading, mid-redraw) never
// counts either way. Each view reports "signed in" once when it first sees
// it; main ignores that unless the account was marked signed out.

const DEFAULT_HOLD_MS = 10 * 1000;

function createSessionWatch({ report, holdMs = DEFAULT_HOLD_MS, now = () => Date.now() } = {}) {
  let reported = null;     // last state handed to report()
  let signedOutSince = null; // when the current signed-out stretch began
  return function observe(state) {
    if (state === 'signed-in') {
      signedOutSince = null;
      if (reported !== 'signed-in') { reported = 'signed-in'; report('signed-in'); }
      return;
    }
    if (state !== 'signed-out') return; // unknown: neither confirms nor resets
    if (signedOutSince === null) signedOutSince = now();
    if (reported !== 'signed-out' && now() - signedOutSince >= holdMs) {
      reported = 'signed-out';
      report('signed-out');
    }
  };
}

module.exports = { createSessionWatch, DEFAULT_HOLD_MS };
