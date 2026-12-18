// onboarding-flow.js — pure logic for the first-run setup wizard.
//
// The wizard UI (renderer/onboarding.html) and the OS calls (permissions,
// AppleScript, config writes) live in main.js; this module holds the parts worth
// testing on their own: the step list, the permission model, which permissions
// each platform can even answer, and how a raw OS status becomes a simple
// granted/needed flag the UI renders.
//
// Shown once on first launch (guarded by the per-profile `onboardingComplete`
// flag, and by isDefaultInstance so profiles don't re-run it); re-runnable from
// the app menu.

// The permissions the app needs, in the order the wizard asks for them.
//
// Microphone and Camera used to be here, marked required. They were neither.
// The bot's "microphone" is an AudioContext + createMediaStreamDestination and
// its "camera" is a <canvas>.captureStream() (see VirtualMic / VirtualCamera in
// page-inject.js); getUserMedia is intercepted and returns those synthetic
// tracks WITHOUT ever calling through to Chromium, so no capture device is
// opened and macOS is never consulted. enumerateDevices is overridden too, so
// the usual "labels only appear once granted" trap doesn't apply either.
//
// Tested rather than reasoned: on a signed 0.8.18 build with Camera reset and
// Microphone explicitly denied, the bot joined a Meet, rendered its avatar, and
// was heard speaking by a human in the call. The prompts asked for something
// nothing consumes, and asking cost a first-time user two scary dialogs before
// they had read a word about what the app was.
//
// `required` is a badge only — nothing reads allRequiredGranted, so it has never
// gated finishing. Automation (reading the active Meet tab from Chrome/Brave/
// Safari) is a real convenience, but the bot still joins, speaks, listens, and
// shares its whiteboard without it — whiteboard sharing captures via Electron's
// own frame capture (webContents.mainFrame), never desktopCapturer, so it never
// needed an OS permission in the first place (Screen Recording used to be listed
// here for that reason and was removed once the capture path stopped touching
// desktopCapturer for the whiteboard).
//
// `platforms` is which OSes can actually ANSWER the question. A row we can't
// evaluate is worse than no row: it either states something untrue or sits
// permanently indeterminate, and the user can't tell which.
//
//   automation  — macOS only. It's probed by running AppleScript, and `osascript`
//                 does not exist on Windows; the spawn failed with ENOENT and the
//                 row rendered as 'unknown' forever. NOTE this is not a statement
//                 that Meet detection can't work on Windows — it's planned via UI
//                 Automation (#19), which needs no consent grant at all, which is
//                 exactly why there is no permission here to ask for.
//   mic/camera  — macOS and Windows. getMediaAccessStatus is @platform
//                 win32,darwin; on Linux there is nothing to query.
//
// On Windows, mic/camera reflect the GLOBAL win32 privacy toggle rather than a
// per-app grant like macOS TCC, so "granted" is a weaker claim there. They're
// kept because that toggle being off is a real, fixable cause of silence.
const PERMISSIONS = [
  { key: 'automation', label: 'Browser Automation', required: false, platforms: ['darwin'],
    why: 'Lets the app see which Google Meet or Slack huddle you have open in Chrome, Brave or Safari, so your agent can join it without a link.' },
];

// The permissions worth asking about on `platform`. An OS with no answerable
// permissions (Linux) yields an empty list, which correctly reports "nothing
// required is missing" rather than wedging the wizard on rows it can never
// satisfy.
function permissionsFor(platform = process.platform) {
  return PERMISSIONS.filter((p) => p.platforms.includes(platform));
}

// The wizard's steps, in order. Kept as short as it can be: everything that
// can be defaulted is, and everything that can happen in the guided call does.
//
//   welcome      — what the app is, plus the openmeetings.ai sign-in (optional,
//                  but it is what gives the bot a natural voice for free, #1027)
//   claude       — "Set up": which agent drives the bot (pre-picked from what is
//                  installed), the language calls are in (pre-picked from the
//                  computer's), and whether to send diagnostic logs (off). The
//                  key stays 'claude' because tests and the skip-confirm use it.
//   done         — start the guided setup call
//
// Bot name, voice, emoji and background are set live by the guided onboarding
// call (mcp-server/onboarding-call-skill.md), which can hear the answer and
// confirm it — something a dialog box can't do. The ElevenLabs key step went
// once signing in gave a hosted voice (a key is now an upgrade in App Settings;
// a gifted key lands by itself at launch). Sign-in, permissions, call logging and
// language used to be steps of their own. The one permission left (Browser
// Automation, macOS only) sits on the welcome page under sign-in.
const STEPS = ['welcome', 'claude', 'done'];

// Normalize a raw permission status into { granted, needsAttention, status }.
// macOS media statuses: 'granted' | 'denied' | 'restricted' | 'not-determined'.
// Automation is probed indirectly (main.js runs a benign AppleScript), so it
// reports 'granted' | 'denied' | 'unknown' (browser not running / can't tell).
function normalizePermission(key, rawStatus) {
  const def = PERMISSIONS.find((p) => p.key === key) || { key, required: false };
  const status = rawStatus || 'not-determined';
  const granted = status === 'granted';
  return {
    key,
    label: def.label || key,
    required: !!def.required,
    why: def.why || '',
    status,
    granted,
    // 'denied'/'restricted' need a trip to System Settings (a re-prompt won't
    // show); 'not-determined'/'unknown' can still be resolved by a prompt/probe.
    needsSystemSettings: status === 'denied' || status === 'restricted',
  };
}

// Roll up a { key: rawStatus } map into per-permission rows + a can-finish flag.
// The wizard lets you finish once every REQUIRED permission is granted; optional
// ones being ungranted only shows a soft nudge.
function permissionsSummary(statusMap = {}, { platform = process.platform } = {}) {
  const rows = permissionsFor(platform).map((p) => normalizePermission(p.key, statusMap[p.key]));
  const missingRequired = rows.filter((r) => r.required && !r.granted);
  const missingOptional = rows.filter((r) => !r.required && !r.granted);
  return {
    rows,
    allRequiredGranted: missingRequired.length === 0,
    missingRequired: missingRequired.map((r) => r.key),
    missingOptional: missingOptional.map((r) => r.key),
  };
}

// An ElevenLabs key looks like `sk_...`; we only sanity-check shape (the real
// check is a test synth). Empty is valid — the user can skip and use the built-in
// system voices (macOS `say`, Windows SAPI; both confirmed working in the field).
function looksLikeElevenLabsKey(v) {
  const s = String(v == null ? '' : v).trim();
  return s === '' || /^sk_[A-Za-z0-9]{8,}$/.test(s);
}

// Which agent the Set up step starts on. A choice saved earlier (re-running the
// wizard) wins; otherwise what is installed: Claude Code, then Codex. A machine
// with only the Gemini CLI gets 'other', since the app drives Gemini as a plain
// MCP client. With nothing found, Claude Code, which the step can install.
function pickAgentBackend(found = {}, saved) {
  if (saved === 'claude' || saved === 'codex' || saved === 'other') return saved;
  if (found.claude) return 'claude';
  if (found.codex) return 'codex';
  if (found.gemini) return 'other';
  return 'claude';
}

// The caption language the Set up step starts on: a saved one, else the
// computer's preferred languages matched against the options the wizard offers
// (exact tag first, then the same base language, e.g. 'de' or 'de-AT' -> 'de-DE'),
// else English. `options` is the wizard's own list, passed in so the two can't
// drift.
function pickCaptionLanguage(systemLanguages = [], options = [], saved = '') {
  if (saved && options.includes(saved)) return saved;
  const norm = (t) => String(t || '').replace('_', '-');
  for (const raw of systemLanguages) {
    const tag = norm(raw);
    const exact = options.find((o) => o.toLowerCase() === tag.toLowerCase());
    if (exact) return exact;
    const base = tag.split('-')[0].toLowerCase();
    const sameBase = options.find((o) => o.split('-')[0].toLowerCase() === base);
    if (sameBase) return sameBase;
  }
  return options.includes('en-US') ? 'en-US' : (options[0] || 'en-US');
}

// Step navigation helpers (kept pure so the renderer can't walk off the ends).
function nextStep(current) {
  const i = STEPS.indexOf(current);
  return i < 0 || i >= STEPS.length - 1 ? STEPS[STEPS.length - 1] : STEPS[i + 1];
}
function prevStep(current) {
  const i = STEPS.indexOf(current);
  return i <= 0 ? STEPS[0] : STEPS[i - 1];
}
function stepProgress(current) {
  const i = Math.max(0, STEPS.indexOf(current));
  return { index: i, total: STEPS.length, isFirst: i === 0, isLast: i === STEPS.length - 1 };
}

module.exports = {
  PERMISSIONS,
  STEPS,
  permissionsFor,
  normalizePermission,
  permissionsSummary,
  looksLikeElevenLabsKey,
  pickAgentBackend,
  pickCaptionLanguage,
  nextStep,
  prevStep,
  stepProgress,
};
