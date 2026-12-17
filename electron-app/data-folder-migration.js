// data-folder-migration.js — one-time move of the app's data folder from the
// old product name to the new one.
//
// The app was "Vibeconferencing" until Dec 2026; productName is now
// "Open Meetings", so Electron's userData moved from
//   ~/Library/Application Support/Vibeconferencing      (macOS; %APPDATA% / ~/.config elsewhere)
// to
//   ~/Library/Application Support/Open Meetings
// Without this, every existing install would come up with no bots.
//
// What it does, once, before anything reads userData:
//   1. renames the old folder to the new one (same volume: instant, 12 GB or not);
//   2. leaves a symlink at the old path, so an older build, an MCP server
//      bundled with one, or a script that still names the old folder keeps
//      working;
//   3. rewrites agentSessionCache keys in each config.json (they embed the
//      agent dir's absolute path), so a bot resumes its ongoing Claude session;
//   4. adds a symlink in ~/.claude/projects for each of the app's folders,
//      new-path name -> old-path dir, so `claude --resume` from the new path
//      finds the session's history. Nothing of Claude Code's is moved.
//
// Cookies and sign-ins move with the folder: they are not encrypted (no
// cookie-encryption fuse, no safeStorage), so a new app name loses nothing.
// Trust in ~/.claude.json is re-applied per agent dir at launch.
//
// Never throws: a failed migration is logged and the app carries on.

const fs = require('fs');
const os = require('os');
const path = require('path');

const OLD_NAME = 'Vibeconferencing';

// Claude Code's project-folder name for a cwd (agent-session.js sessionExists).
const claudeProjectName = (dir) => String(dir).replace(/[^A-Za-z0-9]/g, '-');

function hasData(dir) {
  try {
    return fs.existsSync(path.join(dir, 'profiles')) || fs.existsSync(path.join(dir, 'config.json'));
  } catch { return false; }
}

// Re-key agentSessionCache entries whose cwd sits under oldDir.
function rewriteSessionCache(file, oldDir, newDir) {
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return false; }
  const cache = data && data.agentSessionCache;
  if (!cache || typeof cache !== 'object') return false;
  let changed = false;
  const next = {};
  for (const [k, v] of Object.entries(cache)) {
    if (k === oldDir || k.startsWith(oldDir + path.sep) || k.startsWith(oldDir + '\n')) {
      next[newDir + k.slice(oldDir.length)] = v;
      changed = true;
    } else {
      next[k] = v;
    }
  }
  if (!changed) return false;
  data.agentSessionCache = next;
  const tmp = file + '.migrate-tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
  return true;
}

function configFiles(root) {
  const out = [path.join(root, 'config.json')];
  let profiles = [];
  try { profiles = fs.readdirSync(path.join(root, 'profiles')); } catch { /* none */ }
  for (const p of profiles) {
    out.push(path.join(root, 'profiles', p, 'config.json'));
    out.push(path.join(root, 'profiles', p, 'agent', 'config.json'));
  }
  return out.filter((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } });
}

function linkClaudeProjects(oldDir, newDir, home) {
  const projects = path.join(home, '.claude', 'projects');
  let names = [];
  try { names = fs.readdirSync(projects); } catch { return 0; }
  const oldPrefix = claudeProjectName(oldDir);
  const newPrefix = claudeProjectName(newDir);
  let linked = 0;
  for (const name of names) {
    if (name !== oldPrefix && !name.startsWith(oldPrefix + '-')) continue;
    const target = path.join(projects, newPrefix + name.slice(oldPrefix.length));
    if (fs.existsSync(target)) continue;
    try { fs.symlinkSync(path.join(projects, name), target, 'dir'); linked++; } catch { /* best effort */ }
  }
  return linked;
}

/**
 * @param {object} opts
 * @param {string} opts.appData   app.getPath('appData')
 * @param {string} opts.userData  app.getPath('userData'): the NEW folder
 * @param {string} [opts.home]    defaults to os.homedir()
 * @returns {{ migrated: boolean, reason?: string, configs?: number, claudeLinks?: number, error?: string }}
 */
function migrateDataFolder({ appData, userData, home = os.homedir(), log = console.log } = {}) {
  try {
    const oldDir = path.join(appData, OLD_NAME);
    const newDir = userData;
    if (path.resolve(oldDir) === path.resolve(newDir)) return { migrated: false, reason: 'same-folder' };

    let st;
    try { st = fs.lstatSync(oldDir); } catch { return { migrated: false, reason: 'no-old-folder' }; }
    if (st.isSymbolicLink()) return { migrated: false, reason: 'already-migrated' };
    if (!st.isDirectory()) return { migrated: false, reason: 'old-not-a-folder' };

    if (fs.existsSync(newDir)) {
      if (hasData(newDir)) {
        // Both have real data: never merge or overwrite. Leave both, say so.
        log(`[migrate] both "${oldDir}" and "${newDir}" hold app data; leaving both untouched`);
        return { migrated: false, reason: 'both-have-data' };
      }
      // Electron creates an empty userData folder at startup, before this
      // runs. Empty: remove it. Anything in it (a crash report, say): park it.
      if (fs.readdirSync(newDir).length === 0) fs.rmdirSync(newDir);
      else fs.renameSync(newDir, `${newDir}.pre-migration-${Date.now()}`);
    }

    fs.renameSync(oldDir, newDir);
    try {
      fs.symlinkSync(newDir, oldDir, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (e) {
      log(`[migrate] moved, but could not leave a link at the old path: ${e.message}`);
    }

    let configs = 0;
    for (const f of configFiles(newDir)) {
      try { if (rewriteSessionCache(f, oldDir, newDir)) configs++; } catch (e) { log(`[migrate] ${f}: ${e.message}`); }
    }
    const claudeLinks = linkClaudeProjects(oldDir, newDir, home);

    log(`[migrate] moved "${oldDir}" -> "${newDir}" (${configs} session caches re-keyed, ${claudeLinks} Claude project links)`);
    return { migrated: true, configs, claudeLinks };
  } catch (e) {
    log(`[migrate] data folder migration failed: ${e.message}`);
    return { migrated: false, reason: 'error', error: e.message };
  }
}

// ── Asking first ─────────────────────────────────────────────────────────────
//
// The move is announced, not silent: on macOS the first process to start asks
// "Move my bots" / "Start fresh" / "Quit" before anything reads userData. The
// question is an osascript dialog because Electron can't show one before
// ready, and this has to run before ready. Every process runs this (the test
// fleet or /join-call can start a bot with no supervisor), so a lock file makes
// one of them ask while the rest wait for the answer. Windows and Linux move
// without asking. VIBECONF_MIGRATE=move|fresh answers for scripts and tests.

const DECLINED_MARKER = '.declined-vibeconferencing-migration';

function migrationPending({ appData, userData }) {
  const oldDir = path.join(appData, OLD_NAME);
  if (path.resolve(oldDir) === path.resolve(userData)) return false;
  try {
    const st = fs.lstatSync(oldDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  } catch { return false; }
  if (!hasData(path.join(appData, OLD_NAME))) return false;
  if (fs.existsSync(path.join(userData, DECLINED_MARKER))) return false;
  if (hasData(userData)) return false;
  return true;
}

const PROMPT = 'Vibeconferencing is now Open Meetings.\n\n'
  + 'Move your bots, their sign-ins and your settings over from Vibeconferencing? '
  + 'It takes a moment, and nothing is deleted.\n\n'
  + 'Start fresh leaves the old Vibeconferencing data where it is.';

// The dialog gives up after 10 minutes and the app quits, touching nothing, so
// a launch nobody is watching (a nightly lane, a bot started by /join-call)
// fails instead of hanging. It must stay under the 15-minute lock timeout
// below, or a waiting process would take the lock and ask a second time.
const ASK_GIVE_UP_SECONDS = 600;

// osascript prints "button returned:Move my bots, gave up:false".
function parseAskAnswer(out) {
  const s = String(out || '');
  if (/gave up:\s*true/.test(s)) return 'quit';
  if (/button returned:\s*Start fresh/.test(s)) return 'fresh';
  if (/button returned:\s*Move my bots/.test(s)) return 'move';
  return 'quit'; // anything unexpected: change nothing
}

function askMac() {
  const { execFileSync } = require('child_process');
  const script = `display dialog ${JSON.stringify(PROMPT)} with title "Open Meetings" `
    + 'buttons {"Quit", "Start fresh", "Move my bots"} default button "Move my bots" '
    + `cancel button "Quit" with icon note giving up after ${ASK_GIVE_UP_SECONDS}`;
  try {
    return parseAskAnswer(execFileSync('osascript', ['-e', script], { encoding: 'utf8' }));
  } catch {
    return 'quit'; // the Quit (cancel) button exits osascript non-zero
  }
}

function sleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

/**
 * Run at the very top of main.js. Returns 'none' | 'moved' | 'fresh' | 'quit'
 * | 'waited'. On 'quit' the caller exits.
 */
function runStartupMigration({ appData, userData, platform = process.platform, env = process.env, ask = askMac, log = console.log } = {}) {
  if (!migrationPending({ appData, userData })) return 'none';
  const lock = path.join(appData, '.open-meetings-migration.lock');
  let fd;
  try { fd = fs.openSync(lock, 'wx'); } catch {
    // Another process is asking. Wait for its answer (up to 15 minutes; a
    // lock older than that is from a crash), then carry on with the result.
    const t0 = Date.now();
    while (Date.now() - t0 < 15 * 60 * 1000) {
      if (!fs.existsSync(lock)) return 'waited';
      try { if (Date.now() - fs.statSync(lock).mtimeMs > 15 * 60 * 1000) break; } catch { return 'waited'; }
      sleepMs(500);
    }
    try { fs.unlinkSync(lock); } catch { /* raced */ }
    return runStartupMigration({ appData, userData, platform, env, ask, log });
  }
  try {
    if (!migrationPending({ appData, userData })) return 'none';
    let answer = env.VIBECONF_MIGRATE === 'fresh' ? 'fresh'
      : env.VIBECONF_MIGRATE === 'move' ? 'move'
      : platform === 'darwin' ? ask() : 'move';
    if (answer === 'quit') return 'quit';
    if (answer === 'fresh') {
      fs.mkdirSync(userData, { recursive: true });
      fs.writeFileSync(path.join(userData, DECLINED_MARKER),
        `Chose "Start fresh" on ${new Date().toISOString()}. The old data is in ${path.join(appData, OLD_NAME)}.\n`
        + 'Delete this file and relaunch to be asked again.\n');
      log('[migrate] started fresh; old Vibeconferencing data left in place');
      return 'fresh';
    }
    const r = migrateDataFolder({ appData, userData, log });
    return r.migrated ? 'moved' : 'none';
  } finally {
    try { fs.closeSync(fd); } catch { /* */ }
    try { fs.unlinkSync(lock); } catch { /* */ }
  }
}

module.exports = { migrateDataFolder, runStartupMigration, migrationPending, parseAskAnswer, claudeProjectName, OLD_NAME, DECLINED_MARKER };
