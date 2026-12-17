// stopped-loop.js: should the app send the agent back into the call when it
// tries to end its turn? (#780)
//
// The failure this exists for: on 2026-09-14 Scripty joined a call, saw an
// urgent error on a wait_for_speech result, and wrote a note about it to her
// operator as her final message. That ended her turn. Nobody was reading that
// terminal, so she sat in the call as a silent tile for two days.
//
// Claude Code's Stop hook runs at exactly that moment, and it can refuse: a
// reply of {"decision":"block","reason":…} keeps the agent going with the reason
// as its next instruction. So the nudge lands at the instant the loop stops, in
// every way the app runs an agent (macOS Terminal, Linux tmux, headless -p),
// with no typing into terminals and no polling.
//
// Pure, so the rules can be tested without a server or a Claude session.

// How many times in a row the agent is sent back before the app lets it stop.
// "In a row" means without a wait_for_speech in between: an agent that goes
// back to listening and later stops again gets fresh nudges. Two is enough for
// a model that simply forgot; one that refuses twice is doing it for a reason
// we cannot see, and looping it further only burns its context.
const MAX_CONSECUTIVE_NUDGES = 2;

// What the agent is told. Says what to do now, where the urgent note goes
// instead, and how to leave on purpose, so the one legitimate way out is named.
const NUDGE_REASON = [
  'You are still in the call, and nobody is listening for you: you ended your turn instead of calling wait_for_speech.',
  'Call wait_for_speech now to get back to the conversation.',
  'If you have something urgent for your operator, say it in the call or post it with send_chat, then go straight back to wait_for_speech. Text you write as a final message is not seen by anyone.',
  'To leave the call on purpose, call leave_call. Do not just stop.',
].join(' ');

// → { block: boolean, why: string }
//
// `why` is for the log, so a let-through says which rule let it through.
function stopDecision({
  callStatus,          // local-server's callStatus
  appSpawned,          // the session was started by the app (it carries VIBECONF_LOCAL_PORT)
  sessionId,           // the stopping session
  drivingSessionId,    // the session that last drove this bot's MCP tools
  activeWaiters = 0,   // open wait_for_speech long-polls
  consecutiveNudges = 0,
} = {}) {
  if (callStatus !== 'in-call') return { block: false, why: 'not in a call (' + (callStatus || 'unknown') + ')' };
  // A person running /join-call in their own terminal may stop the loop on
  // purpose to talk to the agent there. Only the agents the app started are
  // ours to send back; the skill rule covers the rest.
  if (!appSpawned) return { block: false, why: 'not an app-started agent' };
  // The hook is global: every Claude session on the machine fires it. Only the
  // one driving this bot is held. An unknown driver means nothing has driven
  // the bot yet, so there is no loop to keep going.
  if (!sessionId || !drivingSessionId || sessionId !== drivingSessionId) {
    return { block: false, why: 'not the session driving this bot' };
  }
  if (activeWaiters > 0) return { block: false, why: 'a wait_for_speech is open' };
  if (consecutiveNudges >= MAX_CONSECUTIVE_NUDGES) {
    return { block: false, why: 'already nudged ' + consecutiveNudges + ' times in a row' };
  }
  return { block: true, why: 'loop stopped in a live call' };
}

module.exports = { stopDecision, NUDGE_REASON, MAX_CONSECUTIVE_NUDGES };
