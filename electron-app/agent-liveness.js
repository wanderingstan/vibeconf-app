// agent-liveness.js — is an agent actually driving this bot? (#38)
//
// A bot whose agent has died looks exactly like one that is listening politely:
// resting face, in the call, saying nothing. It is the last of the four silences
// in #155 with no face, and the only one that is a real malfunction rather than
// the system working as designed.
//
// The heartbeat already exists and did not need inventing. `wait_for_speech` is
// CAPPED at 55s (mcp-server/server.js: `Math.min(55, timeout_seconds || 55)`),
// so an agent running the conversation loop must call back at least that often
// even in a silent room. That cap is what makes this safe: a quiet call still
// checks in, so silence never reads as death. Treat it as load-bearing — raising
// it raises this detector's floor with it.
//
// NOT to be confused with HEARTBEAT_INTERVAL_MS in main.js, which is the
// 15-minute app→backend ping reporting the install as online to the website. It
// says nothing about whether an agent is attached.
//
// DELIBERATELY THIN — this is an interim reading, not an architecture. MCP
// 2026-07-28 (#113) models a call as a long-running Task with real state on the
// server, which gives us attachment as a fact instead of an inference from
// request timing. When that lands, the right change is to delete the inference
// and read the Task's state; the face and the thresholds below are the only
// things worth keeping. So: no reconnect logic, no backoff, no session
// bookkeeping here. Two timestamps and a threshold.

// A BACKSTOP, not the main signal. The common case — an agent killed while
// parked in wait_for_speech, which is where it spends most of its life — is
// caught by the socket closing, which is instant and is a fact rather than an
// inference (see agentSocketLost in local-server.js). This threshold only covers
// an agent that dies during its turnaround, with no poll open to drop.
//
// Why it can't be much tighter: activity is stamped when a request ARRIVES, and
// a wait_for_speech occupies up to 55s of that. So the moment a poll resolves,
// the clock already reads ~55s and the usable budget is (threshold - 55s). At
// 65s that leaves ~10s for the agent to think and issue its next call, which a
// single slow model turn would blow through — flagging a healthy bot as dead.
// 90s leaves ~35s, which is comfortably past a normal turnaround while still
// being half of what a pure elapsed-time detector needed.
const AGENT_AWAY_MS = 90_000;

// Below this the agent is between waits (the loop's own turnaround), which is
// normal and not worth distinguishing to the user.
const AGENT_SETTLING_MS = 5_000;

// → 'live' | 'settling' | 'busy' | 'away' | 'never'
//
// 'never' is a genuinely different failure from 'away' and worth keeping apart:
// it means the agent never attached at all (a launch that failed, a terminal
// that is not authenticated — #137), where 'away' means it was here and stopped.
// The user-facing distinction is "it never started" vs "it died".
function classifyAgent({ activeWaiters = 0, lastAgentActivityAt = null, now = Date.now() } = {}) {
  if (activeWaiters > 0) return 'live';
  if (!lastAgentActivityAt) return 'never';
  const quietMs = now - lastAgentActivityAt;
  if (quietMs < AGENT_SETTLING_MS) return 'settling';
  if (quietMs < AGENT_AWAY_MS) return 'busy';
  return 'away';
}

// The only states worth putting on the bot's face. 'busy' deliberately isn't
// one: a thinking agent is working correctly, and a face that flickers to
// "something is wrong" every time the bot takes a long turn would train people
// to ignore it.
function agentIsAbsent(state) {
  return state === 'away' || state === 'never';
}

// One sentence for the Troubleshooting readout, where the finer states DO matter
// because someone is already debugging.
function agentLabel(state, { quietSecs = 0, waiters = 0 } = {}) {
  switch (state) {
    case 'live': return `listening (${waiters} waiter${waiters === 1 ? '' : 's'})`;
    case 'settling': return `between waits (${quietSecs}s)`;
    case 'busy': return `idle ${quietSecs}s — agent may be processing or speaking`;
    case 'away': return `stale — agent likely stopped the wait_for_speech loop`;
    case 'never': return 'no wait_for_speech yet — agent may not have started the loop';
    default: return state;
  }
}

// #749: should a bot with nobody driving it leave the call? → null, or
// { why, reason } for _triggerAutoLeave.
//
// Two cases, deliberately treated differently:
//   'no-agent'   the agent never called wait_for_speech this call. Nothing to
//                wait for: an expired token, a failed launch, an unauthenticated
//                terminal. A short grace covers a slow start.
//   'agent-gone' it was here, and its wait_for_speech socket closed (a fact,
//                not an inference) and nothing has called back since. Longer
//                grace, because a restart that reattaches clears it.
// A merely QUIET agent never triggers it: that is as likely to be one blocked
// on a permission prompt (#955) or deep in work, and leaving would be wrong.
//
// `attached` must come from wait_for_speech itself, not from any HTTP request:
// hooks post here too, and on 2026-09-11 one of them made the detector log
// "agent back" for an agent sitting at a 401 prompt (#749).
//
// `expectAgent`: the app launched an agent for this call. Test fleets and
// harnesses drive a bot over MCP without a listening loop; they must not be
// thrown out of their own tests.
function noAgentLeaveDue({
  expectAgent = false, attached = false, inCallMs = 0,
  socketLost = false, socketLostForMs = 0, waiters = 0,
  neverSeconds = 0, goneMinutes = 0,
} = {}) {
  if (!expectAgent) return null;
  if (!attached) {
    if (neverSeconds > 0 && inCallMs >= neverSeconds * 1000) {
      return {
        why: 'no-agent',
        reason: `no agent attached within ${Math.round(inCallMs / 1000)}s of joining`,
      };
    }
    return null;
  }
  if (socketLost && waiters === 0 && goneMinutes > 0 && socketLostForMs >= goneMinutes * 60_000) {
    return {
      why: 'agent-gone',
      reason: `the agent disconnected ${Math.round(socketLostForMs / 60_000)} min ago and has not come back`,
    };
  }
  return null;
}

// #987: does a request to this bot's server show that its agent is alive?
//
// Only the agent's own MCP calls do. Everything else that talks to the server
// keeps going after the agent dies, and counting it kept a dead agent "alive"
// forever, so the agent-gone leave above never fired:
//   /api/panel/*           the supervisor window driving this bot's panel
//   /api/sync/*            the supervisor's 60 s probe, and room sync
//   /api/agent-stop, /api/agent-notification, /api/agent-session
//                          Claude Code hooks, which are global: any session
//                          on the machine fires them, live agent or not (#749)
//   /board/*               the local whiteboard page, polling every 700 ms
//
// But /api/sync/<room> is ALSO the agent's own main road: wait_for_speech is a
// GET on it with ?wait=, speak a POST. Excluding the prefix outright meant the
// agent only looked alive while a wait was open, so every gap between its
// calls (thinking, drawing on the board) read as "nobody home" and the face
// went 🫥 within seconds (hosted test call, 2026-12-16). So the MCP server
// marks its requests with AGENT_CLIENT_HEADER, which counts on any path; an
// unmarked request on /api/sync still counts when it is a long-poll (?wait=),
// which only wait_for_speech makes, so an older MCP server is covered too.
const AGENT_CLIENT_HEADER = 'x-open-meetings-client';
const AGENT_CLIENT_VALUE = 'agent';
const NOT_AGENT_PREFIXES = [
  '/api/panel/', '/api/sync/', '/api/agent-stop', '/api/agent-notification',
  '/api/agent-session', '/board/',
];
// /api/sync/no-room is excluded even when marked: the MCP server probes EVERY
// bot's port there to find the one in a call (instance-routing), and that must
// not make the other bots look driven.
function requestIsAgentActivity(url, headers = {}) {
  const [p, query = ''] = String(url || '').split('?');
  if (p === '/api/sync/no-room') return false;
  const h = headers && headers[AGENT_CLIENT_HEADER];
  if (String(h || '').toLowerCase() === AGENT_CLIENT_VALUE) return true;
  if (p.startsWith('/api/sync/') && /(?:^|&)wait=[1-9]/.test(query)) return true;
  return !NOT_AGENT_PREFIXES.some((pre) => p === pre.replace(/\/$/, '') || p.startsWith(pre));
}

// #955: is a Claude Code notification a permission prompt (the agent cannot act
// until a human approves a tool) or something milder (an idle "waiting for your
// input" nudge)? → 'permission' | 'notice'.
//
// The PermissionRequest hook says so outright (kind). Newer Notification events
// carry notification_type. Older ones carry only the message, whose wording
// for a prompt is "Claude needs your permission to use <Tool>".
function classifyAgentNotification({ kind = null, notificationType = null, message = '' } = {}) {
  if (kind === 'permission') return 'permission';
  if (notificationType) return /permission/i.test(String(notificationType)) ? 'permission' : 'notice';
  return /needs your permission|permission to use/i.test(String(message || '')) ? 'permission' : 'notice';
}

module.exports = {
  noAgentLeaveDue,
  requestIsAgentActivity,
  AGENT_CLIENT_HEADER,
  AGENT_CLIENT_VALUE,
  classifyAgentNotification,
  AGENT_AWAY_MS,
  AGENT_SETTLING_MS,
  classifyAgent,
  agentIsAbsent,
  agentLabel,
};
