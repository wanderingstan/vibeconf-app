// meet-account-health.js: is the bot's Google account still signed in, checked
// while the bot is idle rather than discovered at the next join? (#963)
//
// Until now the app found out at join time: notifyMeetSignInNeeded when the
// auth cookies were gone, the identity-challenge errors when Google asked the
// bot to confirm who it is. Both arrive mid-join, which is the one moment
// nobody can fix it in time. And between calls the panel read a bot whose
// cookies had gone as "Joins as a guest", which is how #250 hid.
//
// The check has two parts, both cheap:
//   1. the cookie jar (isSignedInToGoogle in main.js): no auth cookies at all
//      means signed out;
//   2. Google's own account list, which is what a browser asks to draw its
//      account switcher. POST to ListAccounts, in the bot's session, returns
//      ["gaia.l.a.r", [entries]]; an entry's email is at index 3. With the auth
//      cookies present and the list empty, Google no longer honours them: the
//      session expired or was revoked. (GET 400s; POST works. Checked live
//      2026-12-14 against a jar with no session: ["gaia.l.a.r",[]].)
//
// Only positive evidence marks the account broken. A failed read, a response
// we cannot parse, or a list that names a different account is 'unknown' and
// changes nothing, because a false "signed out" alarm sent to an owner is worse
// than the late one we had.
//
// Pure, apart from the constants, so the judgment can be tested without
// Electron or Google.

const LIST_ACCOUNTS_URL = 'https://accounts.google.com/ListAccounts?gpsia=1&source=ChromiumBrowser&json=standard';

// Every few hours is plenty: sessions expire over days, and the join-time
// checks still catch anything this misses.
const CHECK_INTERVAL_MS = 3 * 60 * 60 * 1000;
// The first check, once the app has settled after launch.
const FIRST_CHECK_DELAY_MS = 60 * 1000;

// ListAccounts' text → { ok: true, emails: [...] } or { ok: false }.
function parseListAccounts(text) {
  let data;
  try { data = JSON.parse(String(text || '')); } catch { return { ok: false }; }
  if (!Array.isArray(data) || data[0] !== 'gaia.l.a.r' || !Array.isArray(data[1])) return { ok: false };
  const emails = [];
  for (const entry of data[1]) {
    if (!Array.isArray(entry)) continue;
    const email = typeof entry[3] === 'string' && entry[3].includes('@') ? entry[3]
      : entry.find((v) => typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v));
    if (email) emails.push(email.toLowerCase());
  }
  return { ok: true, emails, count: data[1].length };
}

// → { state: 'none' | 'healthy' | 'broken' | 'unknown', reason?, detail }
//
// boundEmail: the account this profile is bound to (store.meetAccountEmail).
// cookieSignedIn: isSignedInToGoogle's true / false / null.
// listed: parseListAccounts' result, or null when the request failed or was
// not made.
function judgeMeetAccount({ boundEmail, cookieSignedIn, listed } = {}) {
  // A guest bot by design (the test fleet's guest profiles): nothing to watch.
  if (!boundEmail) return { state: 'none', detail: 'no Google account bound' };
  if (cookieSignedIn === false) return { state: 'broken', reason: 'signed-out', detail: 'the Google sign-in cookies are gone' };
  if (cookieSignedIn !== true) return { state: 'unknown', detail: 'could not read the cookies' };
  if (!listed || !listed.ok) return { state: 'unknown', detail: 'could not read the account list' };
  if (listed.count === 0) return { state: 'broken', reason: 'expired', detail: 'Google lists no signed-in account for this session' };
  if (listed.emails.includes(String(boundEmail).toLowerCase())) return { state: 'healthy', detail: 'signed in as ' + boundEmail };
  // Signed in, but not as the bound address. Could be a mis-captured binding
  // (#401 once bound a meeting organiser's address), so not an alarm.
  return { state: 'unknown', detail: 'signed in, but not as ' + boundEmail + ' (' + listed.emails.join(', ') + ')' };
}

// The one line the panel and the notification show, per reason.
function problemText(reason, email) {
  const who = email ? ' (' + email + ')' : '';
  switch (reason) {
    case 'expired': return 'Google session expired' + who + '. Sign in again so the bot can be let into its meetings.';
    case 'identity-check': return 'Google wants the bot to confirm its identity' + who + '. Sign in again.';
    default: return 'Signed out of Google' + who + '. Sign in again so the bot can be let into its meetings.';
  }
}

module.exports = {
  LIST_ACCOUNTS_URL, CHECK_INTERVAL_MS, FIRST_CHECK_DELAY_MS,
  parseListAccounts, judgeMeetAccount, problemText,
};
