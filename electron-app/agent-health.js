// agent-health.js: can the agent that drives this bot actually run? (#966)
//
// A bot whose agent is signed out joins the call, puts its face up and then
// says nothing, and every layer above the agent reports success (#556, #706,
// #749). Three things here, all pure so they can be tested without a Claude:
//
//   1. classifyAgentOutput: read what the agent printed and name an auth
//      failure when there is one. The CLI says it in plain text ("Not logged
//      in", "Login expired", "401 OAuth access token has expired"), in a
//      stream we already have.
//   2. classifyEarlyExit: an agent that exits non-zero seconds after launch,
//      on a call we just joined, is never a normal outcome.
//   3. agentJoinBlock: whether to send a bot into a call at all. Only an
//      explicit "signed out" blocks; "couldn't tell" (null) never does, since a
//      wrong "please sign in" teaches people to ignore the warning.
//
// Per agent: only Claude Code is checked today. Codex and others plug in by
// returning the same shapes (agentId names which one).

// The CLI's own words. Lower-cased substring matches, kept narrow on purpose:
// a bot that quotes "please run /login" back in conversation must not be read
// as signed out, so classifyAgentOutput is only ever fed the agent's own
// diagnostics (stderr, an exit tail, a terminal pane), never its speech.
//
// Order matters: the specific causes first, because the CLI tends to end every
// auth message with the generic "Please run /login".
const AUTH_FAILURE_PATTERNS = [
  { re: /login expired/i, cause: 'expired' },
  { re: /oauth (access )?token has expired/i, cause: 'expired' },
  { re: /oauth token (has been )?revoked/i, cause: 'expired' },
  { re: /api error: 401/i, cause: 'expired' },
  { re: /authentication_error/i, cause: 'expired' },
  { re: /not logged in/i, cause: 'signed-out' },
  { re: /invalid api key/i, cause: 'signed-out' },
  { re: /please run \/login/i, cause: 'signed-out' },
];

// → { cause: 'signed-out' | 'expired', line } | null
function classifyAgentOutput(text) {
  const s = String(text || '');
  if (!s) return null;
  for (const { re, cause } of AUTH_FAILURE_PATTERNS) {
    const m = s.match(re);
    if (m) {
      // The whole line it was on, for the notice: "here is what it said".
      const start = s.lastIndexOf('\n', m.index) + 1;
      const endNl = s.indexOf('\n', m.index);
      let line = s.slice(start, endNl < 0 ? undefined : endNl).trim();
      // A stream-json or -p result line is one long JSON object: quote the
      // message, not the object around it.
      if (line.length > 160 || line.startsWith('{')) {
        line = s.slice(m.index).split(/["\n]/)[0];
      }
      return { cause, line: line.trim().slice(0, 200) };
    }
  }
  return null;
}

// Past this, an exit is an agent that ran and finished (or crashed mid-call),
// not one that never got going. Generous: a slow login shell plus MCP startup
// is ~10s on a loaded box.
const EARLY_EXIT_MS = 30_000;

// → null when the exit is not a launch failure, else
//   { cause: 'signed-out' | 'expired' | 'launch-failed', exitCode, line, message }
function classifyEarlyExit({ code = null, error = null, ranMs = 0, tail = '', botName = 'The bot' } = {}) {
  // Auth text counts on an early exit (the CLI has been seen to exit 0 right
  // after printing "Not logged in") or a failed one (a token that expires mid
  // call ends the run with a 401). A clean exit after a long call is the agent
  // finishing, and its tail is its own last words, which may quote anything.
  const auth = (ranMs < EARLY_EXIT_MS || (code !== 0 && code !== null)) ? classifyAgentOutput(tail) : null;
  if (auth) {
    return {
      cause: auth.cause,
      exitCode: code,
      line: auth.line,
      message: agentUnavailableMessage({ cause: auth.cause, botName, line: auth.line }),
    };
  }
  if (error) {
    const what = error.code || error.message || 'unknown error';
    return {
      cause: 'launch-failed',
      exitCode: null,
      line: String(what),
      message: agentUnavailableMessage({ cause: 'launch-failed', botName, line: `could not start (${what})` }),
    };
  }
  if (code && ranMs < EARLY_EXIT_MS) {
    return {
      cause: 'launch-failed',
      exitCode: code,
      line: `exit ${code}`,
      message: agentUnavailableMessage({ cause: 'launch-failed', botName, line: `the agent died on launch, exit ${code}` }),
    };
  }
  return null;
}

// One sentence a person can act on. No em-dashes in UI copy.
function agentUnavailableMessage({ cause, botName = 'The bot', line = '', agentLabel = 'Claude Code' } = {}) {
  const who = botName || 'The bot';
  switch (cause) {
    case 'signed-out':
      return `${who} can't think: ${agentLabel} is signed out. Sign in to ${agentLabel}, then try again.`;
    case 'expired':
      return `${who} can't think: its ${agentLabel} sign-in has expired. Sign in to ${agentLabel} again, then try again.`;
    default:
      return `${who} can't think: ${agentLabel} didn't start${line ? ` (${line})` : ''}. Check its terminal.`;
  }
}

// Should the app send a bot into a call? → null to go ahead, or
// { reason, message } to refuse.
//
// `managed`: the app launches this agent (appLaunchesAgent()). When it doesn't,
// the agent is the caller's business, and refusing on our cached guess would
// block a Codex user over Claude's sign-in.
// `viaAgent`: the request came from an agent over MCP. That agent IS the agent,
// so it is evidently running; never block it.
function agentJoinBlock({ authed = null, managed = true, viaAgent = false, botName = 'The bot', cause = null } = {}) {
  if (viaAgent || !managed) return null;
  if (authed !== false) return null;
  const c = cause === 'expired' ? 'expired' : 'signed-out';
  return {
    reason: 'agent-' + c,
    message: c === 'expired'
      ? `${botName || 'The bot'} is not joining calls: its Claude Code sign-in has expired. Sign in to Claude Code again.`
      : `${botName || 'The bot'} is not joining calls: Claude Code is signed out. Sign in to Claude Code first.`,
  };
}

// The round-trip probe's verdict (#556: "a real round-trip, not a process
// test"). Fed the stdout+stderr of `claude -p ... --output-format json`.
// → { authed: true|false|null, cause?, line? }
function parseProbeResult({ stdout = '', stderr = '', code = null, timedOut = false } = {}) {
  const both = `${stdout}\n${stderr}`;
  const auth = classifyAgentOutput(both);
  if (auth) {
    // Prefer the result's own text when stdout is the JSON result.
    let line = auth.line;
    try {
      const raw0 = String(stdout || '');
      const j0 = JSON.parse(raw0.slice(raw0.indexOf('{'), raw0.lastIndexOf('}') + 1));
      if (j0 && typeof j0.result === 'string' && classifyAgentOutput(j0.result)) line = j0.result.slice(0, 200);
    } catch { /* keep the matched line */ }
    return { authed: false, cause: auth.cause, line };
  }
  if (timedOut) return { authed: null };
  const raw = String(stdout || '');
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const j = JSON.parse(raw.slice(start, end + 1));
      if (j && j.type === 'result') {
        if (j.is_error) {
          const again = classifyAgentOutput(String(j.result || ''));
          if (again) return { authed: false, cause: again.cause, line: again.line };
          return { authed: null }; // an error, but not one that says auth
        }
        return { authed: true };
      }
    } catch { /* fall through */ }
  }
  // Exit 0 with no parseable result is an older CLI or a changed format.
  // Unknown, never a guess.
  return { authed: null };
}

module.exports = {
  AUTH_FAILURE_PATTERNS,
  EARLY_EXIT_MS,
  classifyAgentOutput,
  classifyEarlyExit,
  agentUnavailableMessage,
  agentJoinBlock,
  parseProbeResult,
};
