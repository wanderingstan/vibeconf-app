// owner-alert.js: tell a bot's owner it needs them, away from its machine (#965).
//
// The desktop notification a health problem already raises reaches someone
// sitting at this computer. A bot on an always-on Mac mini has nobody there,
// so the same moments also go to the website, which emails the owner at the
// address they signed in with (website: POST /api/owner/alert). The website
// picks the recipient from the session and rate-limits to one email per bot
// and kind every 6 hours, so callers here just report each transition.
//
// Pure apart from the injected request function (main.js websiteRequest:
// body as an object, resolves { status, json }), so it tests without Electron.

// The kinds the website accepts (api/lib/owner-alert.ts ALERT_KINDS).
const OWNER_ALERT_KINDS = [
  'account-signed-out', 'account-expired', 'agent-signed-out', 'agent-expired',
  'no-agent-leave', 'permission-blocked', 'loop-stopped', 'test',
];

// → { ok, outcome } where outcome is one of: sent, rate-limited, off,
// not-signed-in, not-configured, refused, failed. Never throws: an alert that
// could not be sent must not break the code path that noticed the problem.
async function sendOwnerAlert(alert, { enabled = true, request, log = console.log } = {}) {
  if (!enabled) return { ok: false, outcome: 'off' };
  if (!alert || !OWNER_ALERT_KINDS.includes(alert.kind)) {
    log('[owner-alert] unknown kind, not sent:', alert && alert.kind);
    return { ok: false, outcome: 'refused' };
  }
  let r;
  try {
    r = await request('/api/owner/alert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: {
        kind: alert.kind,
        botName: alert.botName || '',
        title: alert.title,
        body: alert.body,
        ...(alert.action ? { action: alert.action } : {}),
      },
    });
  } catch (err) {
    log('[owner-alert] request failed:', err.message);
    return { ok: false, outcome: 'failed' };
  }
  const status = r && r.status;
  const data = (r && r.json) || {};
  let outcome;
  if (status === 200 && data.sent) outcome = 'sent';
  else if (status === 200 && data.reason === 'rate-limited') outcome = 'rate-limited';
  else if (status === 401) outcome = 'not-signed-in';
  else if (status === 503) outcome = 'not-configured';
  else if (status === 400) outcome = 'refused';
  else outcome = 'failed';
  log(`[owner-alert] ${alert.kind} for ${alert.botName || 'the bot'}: ${outcome}${status ? ` (${status})` : ''}`);
  return { ok: outcome === 'sent', outcome };
}

module.exports = { sendOwnerAlert, OWNER_ALERT_KINDS };
