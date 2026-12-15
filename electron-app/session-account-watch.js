// session-account-watch.js: "connected but broken" for the providers whose
// sign-in is a browser session cookie in the bot's partition (#963).
//
// Slack (and Zoom, which follows) only ever had two states in the panel,
// read live from the cookie jar: signed in, or not connected. A bot whose
// session was revoked or expired therefore read as "Not connected", exactly
// like one that was never set up, and nobody was told. The fix is memory: the
// app records that the account WAS connected, so the cookie going away is a
// transition worth saying out loud, and the panel can say "signed out, sign in
// again" instead of "not connected".
//
// Pure: main.js owns the store, the cookie reads and the notification.

// The cookie check is a local read, so it can run often. Every 15 minutes
// catches a sign-out well before most next calls without any network traffic.
const CHECK_INTERVAL_MS = 15 * 60 * 1000;

// prev: the remembered account, null if never connected (or forgotten by a
// deliberate sign-out). signedIn: the cookie read, true / false / null (could
// not tell). → { next, transition } where transition is null (no change worth
// telling), 'connected', 'broken' or 'healthy' (fixed after being broken).
function nextAccountState(prev, signedIn, now = Date.now()) {
  if (signedIn === null || signedIn === undefined) return { next: prev, transition: null };
  if (signedIn === true) {
    if (!prev) return { next: { connectedAt: now }, transition: 'connected' };
    if (prev.problem) return { next: { connectedAt: prev.connectedAt }, transition: 'healthy' };
    return { next: prev, transition: null };
  }
  // Signed out. Never connected is the normal resting state, not a problem.
  if (!prev) return { next: prev, transition: null };
  if (prev.problem) return { next: prev, transition: null };
  return { next: { ...prev, problem: { reason: 'signed-out', since: now } }, transition: 'broken' };
}

// Positive evidence from a page (a join that landed on the provider's sign-in
// page). Only for an account that was connected; a sign-in page for one that
// never was is just the sign-in flow.
function markBroken(prev, reason = 'signed-out', now = Date.now()) {
  if (!prev || prev.problem) return { next: prev, transition: null };
  return { next: { ...prev, problem: { reason, since: now } }, transition: 'broken' };
}

module.exports = { nextAccountState, markBroken, CHECK_INTERVAL_MS };
