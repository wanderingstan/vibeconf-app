// leave-verify.js: did the bot actually leave the Meet? (#730)
//
// requestCleanLeave clicked Meet's Leave button and declared the call over one
// second later, on a timer. On 2026-09-09 the click landed under Meet's "Let
// Gemini take notes" dialog, and the bot stayed in the room, live and deaf,
// while the app moved on to after-call work. "I clicked it" is not "I left".
//
// So: look for the absence the leave is supposed to produce, and escalate when
// it does not come. The probe runs in the Meet page and answers from the same
// ground truth the join path uses for "admitted": the People and Chat toolbar
// buttons exist only inside a call (the lobby has Leave, not those).

const { MEET } = require('@vibeconferencing/calls/providers/meet-selectors');

// A script for webContents.executeJavaScript → true (still in the call),
// false (out), or null when the page can't tell.
function stillInCallProbe() {
  const people = JSON.stringify(MEET.people.buttonFallback);
  const chat = JSON.stringify(MEET.chat.toggle);
  return `(() => {
    try {
      const t = ((document.body && document.body.innerText) || '').toLowerCase();
      if (t.includes('you left the meeting') || t.includes('you left the call')) return false;
      return !!(document.querySelector(${people}) || document.querySelector(${chat}));
    } catch (e) { return null; }
  })()`;
}

// Is this view on a Meet call page at all? Only those can be "still in".
function isMeetCallUrl(url) {
  return /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}(?:[?#/]|$)/.test(String(url || ''));
}

// Poll until out or the deadline. probe() → Promise<true|false|null>.
// Resolves 'left' | 'stayed' | 'unknown'.
async function waitUntilLeft({ probe, timeoutMs = 4000, intervalMs = 400, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  for (;;) {
    try { last = await probe(); } catch { last = null; }
    if (last === false) return 'left';
    if (Date.now() >= deadline) return last === true ? 'stayed' : 'unknown';
    await sleep(intervalMs);
  }
}

module.exports = { stillInCallProbe, isMeetCallUrl, waitUntilLeft };
