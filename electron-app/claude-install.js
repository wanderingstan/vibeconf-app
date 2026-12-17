// claude-install.js — detect the `claude` CLI and provide the official install command.
//
// Why this exists: the app launches `claude "/join-call …"` in a Terminal, but a user
// without Claude Code just gets "command not found". This detects that up front and
// offers to install it (see launchClaudeTerminal in main.js).
//
// PATH gotcha: a GUI-launched Electron app on macOS gets a MINIMAL PATH from launchd —
// NOT your shell's PATH — so a bare `which claude` can report "missing" when it isn't
// (the native installer puts `claude` in ~/.local/bin). So detection checks known install
// locations first, then asks the user's LOGIN shell (which has their real PATH, the same
// one the Terminal we launch into sees).

const { execFile } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');

// The official Claude Code install command per platform — the self-contained native
// installer (no Node prerequisite, auto-updates). See code.claude.com/docs/en/quickstart.
// Pure + testable.
function installCommandFor(platform = process.platform) {
  // Windows: install, THEN put the install dir on PATH ourselves.
  //
  // The official installer drops claude.exe in %USERPROFILE%\.local\bin and then
  // tells the user to add that to PATH by hand, through System Properties →
  // Environment Variables. That is a lot to ask mid-onboarding and it is the step
  // most likely to lose someone — and without it nothing works: `where claude`
  // fails, so the wizard says Claude isn't installed, and the app later launches
  // `claude` BY NAME to drive a call, so the bot would fail to start too.
  //
  // Writes the USER Path (persists, no admin rights) and also updates the current
  // session, so `claude --help` works in the same window without reopening it.
  // Guarded against duplicates, so re-running is safe and this becomes a no-op if
  // the installer ever starts doing it itself.
  if (platform === 'win32') {
    return 'irm https://claude.ai/install.ps1 | iex; '
      + '$b = "$env:USERPROFILE\\.local\\bin"; '
      + 'if (-not (($env:PATH -split \';\') -contains $b)) { '
      + '[Environment]::SetEnvironmentVariable(\'Path\', '
      + '([Environment]::GetEnvironmentVariable(\'Path\',\'User\').TrimEnd(\';\') + \';\' + $b), \'User\'); '
      + '$env:PATH += \';\' + $b }';
  }
  // macOS / Linux: the same fix (#915). The native installer drops `claude` in
  // ~/.local/bin and only PRINTS a note asking you to add that to PATH. A new
  // macOS user has no ~/.zshrc that does, so `claude` was "command not found"
  // right after "successfully installed" (the Mac mini, 2026-10-27), and the
  // wizard said installed (it checks the path directly) while the agent Terminal,
  // which runs it by name, could not start it.
  //
  // Appends the line to the rc file the user's shell reads, unless something
  // already mentions .local/bin (re-running is a no-op, and so is an installer
  // that one day does this itself), and exports it for the current window.
  // No backslashes and no double quotes inside single quotes: the command goes
  // through AppleScript `do script "…"` as well as being pasted by hand.
  const rc = platform === 'darwin' ? '.bash_profile' : '.bashrc';
  return 'curl -fsSL https://claude.ai/install.sh | bash'
    + ' && { f="$HOME/.zshrc"; [ "${SHELL##*/}" = bash ] && f="$HOME/' + rc + '";'
    + ' grep -qs ".local/bin" "$f" || echo \'export PATH="$HOME/.local/bin:$PATH"\' >> "$f";'
    + ' export PATH="$HOME/.local/bin:$PATH"; }';
}

// A value as one single-quoted shell word.
function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

// The CLI as a shell word for commands the app runs itself (#915): its absolute
// path when it is somewhere we know, so a PATH without ~/.local/bin cannot break
// the agent Terminal, the sign-in Terminal or the auth checks. Bare `claude`
// otherwise (a Homebrew or nvm install found only through the user's PATH).
function claudeShellWord({ paths = knownClaudePaths(), exists = fs.existsSync } = {}) {
  const p = paths.find((x) => { try { return exists(x); } catch { return false; } });
  return p ? shellQuote(p) : 'claude';
}

// Where the native installer / package managers commonly drop the binary — checked
// directly so a minimal GUI PATH can't produce a false "not installed".
function knownClaudePaths(home = os.homedir(), platform = process.platform) {
  // Windows first: the binary is claude.EXE, and every path below it is a Unix
  // one. Without this the fast check could never match on Windows, so a perfectly
  // good install fell through to `where claude` — which also fails, because the
  // installer does not put .local\bin on PATH. Both routes failed and the wizard
  // reported "not installed" for an install that had just succeeded.
  if (platform === 'win32') {
    return [
      path.join(home, '.local', 'bin', 'claude.exe'), // native installer (irm … | iex)
      path.join(home, 'AppData', 'Roaming', 'npm', 'claude.cmd'), // npm -g
    ];
  }
  return [
    path.join(home, '.local', 'bin', 'claude'),   // native installer (curl … | bash)
    '/opt/homebrew/bin/claude',                    // Homebrew (Apple Silicon)
    '/usr/local/bin/claude',                       // Homebrew (Intel) / npm global
    path.join(home, '.npm-global', 'bin', 'claude'),
  ];
}

// Resolve { installed: boolean, path: string|null }. Never rejects.
function detectClaude() {
  return new Promise((resolve) => {
    // 1) Known install paths (fast, no shell needed).
    for (const p of knownClaudePaths()) {
      try { if (fs.existsSync(p)) return resolve({ installed: true, path: p }); } catch { /* noop */ }
    }
    // 2) Ask the login shell — it has the user's real PATH.
    if (process.platform === 'win32') {
      execFile('where', ['claude'], { timeout: 4000, windowsHide: true }, (err, stdout) => {
        const p = String(stdout || '').split(/\r?\n/)[0].trim();
        resolve({ installed: !err && !!p, path: p || null });
      });
      return;
    }
    const shell = process.env.SHELL || '/bin/zsh';
    execFile(shell, ['-lc', 'command -v claude'], { timeout: 5000 }, (err, stdout) => {
      const p = String(stdout || '').trim().split(/\r?\n/).pop();
      resolve({ installed: !err && !!p, path: p || null });
    });
  });
}

// Is that CLI actually SIGNED IN? (#137)
//
// Installed ≠ usable. A user who has just installed Claude Code has usually never
// logged in, so the Terminal we spawn sits at the auth prompt: the bot tile appears,
// the agent does nothing, and from the call an unauthenticated agent is
// indistinguishable from a crashed one. That misread cost a live call several minutes
// on Jul 29 before the user diagnosed it himself.
//
// `claude auth status` answers this as JSON, non-interactively, in well under a second.
// Two traps, both found by testing rather than reading:
//   1. It exits 0 whether or not you are logged in — so parse `loggedIn`, never $?.
//   2. Auth can come from the ENVIRONMENT (ANTHROPIC_API_KEY et al), so the answer
//      depends on whose env you ask in. A GUI Electron app has launchd's minimal env,
//      NOT the user's. We must ask the LOGIN SHELL — the same environment the Terminal
//      we're about to spawn will have — or we'd cheerfully tell a signed-in user to
//      sign in.
//
// Tri-state on purpose: true / false / null = "couldn't tell". Callers must only warn
// on an explicit false. A wrong "please sign in" shown to someone already signed in is
// worse than staying quiet, because it teaches people to ignore the warning.
function detectClaudeAuth({ timeoutMs = 6000 } = {}) {
  return new Promise((resolve) => {
    const done = (authed, method = null) => resolve({ authed, method });
    if (process.platform === 'win32') return done(null); // no login-shell equivalent yet — see #468
    const shell = process.env.SHELL || '/bin/zsh';
    execFile(shell, ['-lc', `${claudeShellWord()} auth status`], { timeout: timeoutMs }, (err, stdout) => {
      const raw = String(stdout || '').trim();
      if (!raw) return done(null);
      // Be forgiving about anything a login shell prints before the JSON (motd, nvm chatter).
      const start = raw.indexOf('{');
      const end = raw.lastIndexOf('}');
      if (start < 0 || end <= start) return done(null);
      try {
        const parsed = JSON.parse(raw.slice(start, end + 1));
        if (typeof parsed.loggedIn !== 'boolean') return done(null);
        return done(parsed.loggedIn, parsed.authMethod || null);
      } catch {
        return done(null); // unparseable (older CLI, changed format) — stay quiet
      }
    });
  });
}

// #556: a real round-trip, not a process test. `claude auth status` reads the
// stored credentials, and a session whose OAuth token has expired or been revoked
// can still look signed in to it; the bot then joins and sits mute (#749). This
// asks the model for one word, which only works if the sign-in really works.
//
// Kept cheap on purpose (measured ~$0.0003): no tools, no MCP servers, no
// project settings (and so none of the app's own hooks, which live in the agent
// dir's settings.local.json), a one-line system prompt, the smallest model, and
// no session file left behind. User settings ARE loaded, because a box can keep
// its ANTHROPIC_API_KEY in ~/.claude/settings.json's env block (#772). Runs in
// the temp dir, through the login shell for the same PATH/env reason as
// detectClaudeAuth.
//
// Resolves { stdout, stderr, code, timedOut }; agent-health.js parseProbeResult
// turns that into a verdict. Unknown flags on an older CLI come back as an
// error that is not an auth error, which parses as "couldn't tell".
function probeClaudeRoundTrip({ timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    if (process.platform === 'win32') return resolve({ stdout: '', stderr: '', code: null, timedOut: false, skipped: true });
    const shell = process.env.SHELL || '/bin/zsh';
    const cmd = `${claudeShellWord()} -p ${shellQuote('Reply with the single word OK')}`
      + ' --model haiku --no-session-persistence --tools "" --setting-sources user'
      + ` --strict-mcp-config --system-prompt ${shellQuote('Reply OK.')} --output-format json`;
    execFile(shell, ['-lc', cmd], { timeout: timeoutMs, cwd: os.tmpdir(), maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      const timedOut = !!(err && err.killed);
      const code = err ? (typeof err.code === 'number' ? err.code : null) : 0;
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || ''), code, timedOut });
    });
  });
}

module.exports = { installCommandFor, knownClaudePaths, detectClaude, detectClaudeAuth, probeClaudeRoundTrip, claudeShellWord, shellQuote };
