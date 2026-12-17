// twilio-account-health.js: is the bot's Twilio connection still good? (#963)
//
// Twilio is not a browser session but an API key and a phone number, both
// checked once at connect (twilio-connect in main.js) and never again. A key
// revoked in the Twilio console, or a number released from the account, left
// the panel saying "✓ +1…" while every call to that number failed. So the app
// repeats the connect-time lookup on an idle tick: the same GET of the
// account's number record.
//
// Only an answer from Twilio counts as evidence. A network error, a 5xx or a
// 429 says nothing about the credentials and changes nothing.
//
// Pure: main.js makes the call and owns the stored account.

// Twilio is an API on the internet; every few hours is plenty.
const CHECK_INTERVAL_MS = 3 * 60 * 60 * 1000;
const FIRST_CHECK_DELAY_MS = 90 * 1000;

// result: { number } from findNumber (null when not on the account), or
// { error } when it threw (makeClient throws "Twilio <status>: <message>").
// → { state: 'healthy' | 'broken' | 'unknown', reason?, detail }
function judgeTwilioCheck({ number, error } = {}) {
  if (error) {
    const m = String(error.message || error).match(/^Twilio (\d{3})\b/);
    const status = m ? Number(m[1]) : 0;
    // 401: the key is wrong or revoked. 403: it no longer has access. 404 on
    // the account path: the Account SID is gone. All need new credentials.
    if (status === 401 || status === 403 || status === 404) {
      return { state: 'broken', reason: 'credentials-rejected', detail: `Twilio answered ${status}` };
    }
    return { state: 'unknown', detail: status ? `Twilio answered ${status}` : `no answer (${String(error.message || error).slice(0, 80)})` };
  }
  if (!number) return { state: 'broken', reason: 'number-gone', detail: 'the number is no longer on the account' };
  return { state: 'healthy', detail: 'key accepted, number on the account' };
}

// The panel's line for a broken Twilio account.
function twilioProblemText(reason, label) {
  if (reason === 'number-gone') return `⚠ ${label} is no longer on this Twilio account. Connect again to answer calls.`;
  return `⚠ Twilio no longer accepts this API key (${label}). Connect again with a current key to answer calls.`;
}

module.exports = { judgeTwilioCheck, twilioProblemText, CHECK_INTERVAL_MS, FIRST_CHECK_DELAY_MS };
