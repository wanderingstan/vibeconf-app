// instant-call.js: "Call <bot> now" without a vibeconferencing.com sign-in (#976).
//
// The website makes the Meet when you're signed in. Signed out it answers 401,
// and the button used to stop there: the headline feature, gated on an account
// the user may have skipped in onboarding. But the user's own browser is almost
// always signed in to Google, and meet.google.com/new makes a room there. So:
// open that, remember we asked, and when browser detection sees a Meet that was
// not open at the press, send the bot into it.

const INSTANT_CALL_WINDOW_MS = 3 * 60 * 1000;

function startPending({ now = Date.now(), openUrls = [], spawnAgent = true, onboardingCall = false } = {}) {
  return { since: now, before: [...new Set(openUrls || [])], spawnAgent, onboardingCall };
}

// The Meet this press made, or null. Only a URL that wasn't open at the press
// counts: a call already in another tab is someone else's business.
function pickInstantCallUrl({ pending, urls = [], now = Date.now() }) {
  if (!pending) return null;
  if (now - pending.since > INSTANT_CALL_WINDOW_MS) return null;
  const before = new Set(pending.before || []);
  return (urls || []).find((u) => !before.has(u)) || null;
}

function expired(pending, now = Date.now()) {
  return !!pending && now - pending.since > INSTANT_CALL_WINDOW_MS;
}

module.exports = { INSTANT_CALL_WINDOW_MS, startPending, pickInstantCallUrl, expired, NEW_MEET_URL: 'https://meet.google.com/new' };
