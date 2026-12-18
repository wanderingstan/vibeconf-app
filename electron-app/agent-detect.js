// agent-detect.js — which agent CLIs are installed on this machine, so the
// setup wizard can pre-pick one and label the choices ("installed" / "not
// found"). Claude Code has its own, longer-standing check (claude-install.js);
// Codex and the Gemini CLI are looked up here the same way: the usual install
// folders first (no shell needed), then the login shell, which has the user's
// real PATH (a GUI app gets launchd's minimal one).
//
// Never rejects; each answer is a plain boolean. A wrong "not found" only costs
// a label and a default, never a blocked step.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const OTHER_CLIS = ['codex', 'gemini'];

function knownPaths(name, { home = os.homedir(), platform = process.platform } = {}) {
  if (platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return [path.join(appData, 'npm', `${name}.cmd`)];
  }
  return [
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`,
    path.join(home, '.local', 'bin', name),
    path.join(home, '.npm-global', 'bin', name),
    path.join(home, '.bun', 'bin', name),
    path.join(home, '.volta', 'bin', name),
  ];
}

// One login-shell call for every name not already found on disk: prints the
// names it resolves, one per line.
function lookUpInShell(names, { timeoutMs = 5000 } = {}) {
  return new Promise((resolve) => {
    if (!names.length) return resolve(new Set());
    if (process.platform === 'win32') {
      execFile('where', names, { timeout: timeoutMs, windowsHide: true }, (_err, stdout) => {
        const hits = String(stdout || '').toLowerCase();
        resolve(new Set(names.filter((n) => hits.includes(`\\${n}`))));
      });
      return;
    }
    const shell = process.env.SHELL || '/bin/zsh';
    const script = names.map((n) => `command -v ${n} >/dev/null 2>&1 && echo ${n}`).join('; ');
    execFile(shell, ['-lc', `${script}; true`], { timeout: timeoutMs }, (_err, stdout) => {
      const out = String(stdout || '').split(/\r?\n/).map((l) => l.trim());
      resolve(new Set(names.filter((n) => out.includes(n))));
    });
  });
}

// { claude, codex, gemini } -> booleans.
async function detectAgentClis({ detectClaude = require('./claude-install.js').detectClaude, exists = fs.existsSync, shellLookup = lookUpInShell } = {}) {
  const found = { claude: false, codex: false, gemini: false };
  const claudeP = Promise.resolve().then(detectClaude).then((r) => !!r?.installed).catch(() => false);
  const missing = [];
  for (const name of OTHER_CLIS) {
    let hit = false;
    for (const p of knownPaths(name)) { try { if (exists(p)) { hit = true; break; } } catch { /* noop */ } }
    if (hit) found[name] = true; else missing.push(name);
  }
  const [claude, fromShell] = await Promise.all([claudeP, shellLookup(missing).catch(() => new Set())]);
  found.claude = claude;
  for (const n of fromShell) found[n] = true;
  return found;
}

module.exports = { detectAgentClis, knownPaths, lookUpInShell };
