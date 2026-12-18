// onboarding.js — renderer for the first-run setup wizard. The pure step/permission
// model lives in electron-app/onboarding-flow.js and is surfaced over IPC
// (onboarding:*); config reads/writes reuse get-config/set-config; sign-in reuses
// check-auth/login/logout; voice preview reuses play-speech-test.
const api = window.electronAPI;

// Mirrors DEFAULT_BOT_NAME in electron-app/preferences-schema.js. The renderer
// can't require() it, so a test pins the two together — if they drift, the
// wizard silently stops suggesting names again.
const DEFAULT_BOT_NAME = 'Unnamed bot';

const steps = [...document.querySelectorAll('section[data-step]')].map((s) => s.dataset.step);
const TITLE = {
  welcome: 'Welcome', permissions: 'Permissions',
  // The step KEY stays 'claude' (#231): the skip-confirm, the section's
  // data-step and tests use it. It is the whole setup now: agent, language and
  // diagnostic logs, all pre-filled, so most people just press Next.
  claude: 'Set up', done: 'All set',
};
// Nothing is skippable any more: every step either has nothing required
// (welcome: sign-in is optional, Next works without it) or is pre-filled (Set
// up). Saying "I use another agent" used to need Skip; it's in the dropdown now.
const SKIPPABLE = new Set();
let i = 0;

const $ = (id) => document.getElementById(id);
const dots = $('dots');
steps.forEach(() => { const d = document.createElement('span'); dots.appendChild(d); });

function render() {
  const step = steps[i];
  document.querySelectorAll('section[data-step]').forEach((s) => s.classList.toggle('active', s.dataset.step === step));
  $('stepTitle').textContent = TITLE[step] || '';
  [...dots.children].forEach((d, n) => { d.className = n < i ? 'done' : n === i ? 'active' : ''; });
  $('backBtn').style.visibility = i === 0 ? 'hidden' : 'visible';
  $('skipBtn').style.display = SKIPPABLE.has(step) ? '' : 'none';
  $('nextBtn').textContent = i === steps.length - 1 ? 'Finish' : 'Next';
  if (step === 'permissions') loadPermissions();
  if (step === 'welcome') loadAuth();
  if (step === 'claude') { loadClaude(); loadSetupDefaults(); }
  if (step === 'done') paintDoneStep();
}

// #951: only an agent the app launches can be sent into the guided setup call.
// Anyone else is shown how to bring their own agent in instead.
async function paintDoneStep() {
  let backend = 'claude';
  try { backend = (await api.invoke('get-config', ['agentBackend']))?.agentBackend || 'claude'; } catch { /* assume claude */ }
  const appLaunches = backend === 'claude';
  $('setupCallBlock').style.display = appLaunches ? '' : 'none';
  $('joinTipLead').textContent = appLaunches
    ? 'Or give this prompt to your agent:'
    : 'To try your bot, give this prompt to your agent:';
  $('otherAgentHint').style.display = appLaunches ? 'none' : '';
}

// Copy the start prompt. navigator.clipboard first; the textarea fallback
// covers a window that lost focus (the async API refuses then).
$('copyPromptBtn')?.addEventListener('click', async () => {
  const text = $('startPrompt').textContent.trim();
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; } catch {
    const t = document.createElement('textarea');
    t.value = text; document.body.appendChild(t); t.select();
    try { ok = document.execCommand('copy'); } catch { /* noop */ }
    t.remove();
  }
  const btn = $('copyPromptBtn');
  btn.textContent = ok ? 'Copied' : 'Copy failed';
  setTimeout(() => { btn.textContent = 'Copy prompt'; }, 1500);
});

// #231: which agent drives bots on this machine. Only 'claude' makes the app
// responsible for launching it, and only then do the install / sign-in warnings
// apply — so the rest of this step is irrelevant to anyone who answers otherwise.
const AGENT_BACKEND_HINT = {
  claude: '',
  codex: 'The app will add its MCP server to Codex. Restart Codex after setup; the app won\u2019t launch it for you or ask about Claude Code.',
  other: 'Anything that speaks MCP can drive a bot. The app will give you the connection details instead of managing an agent, and won\u2019t ask about Claude Code again.',
};

function paintAgentBackendHint() {
  const sel = $('agentBackend');
  const hint = $('agentBackendHint');
  if (!sel || !hint) return;
  hint.textContent = AGENT_BACKEND_HINT[sel.value] || '';
  // HIDDEN, not dimmed. Dimming still shows someone an install button for a
  // product they just said they aren't using, and invites a click that would do
  // the wrong thing. loadClaude() manages the rows INSIDE this block, so hiding
  // the wrapper leaves that logic untouched.
  const setup = $('claudeSetup');
  if (setup) setup.style.display = sel.value === 'claude' ? '' : 'none';
}

// The agent dropdown's labels, plus whether each agent's CLI was found here.
const AGENT_LABEL = {
  claude: 'Claude Code (recommended)',
  codex: 'OpenAI Codex (experimental)',
  other: 'Other MCP client (LM Studio, custom)',
};
function paintAgentOptions(agents = {}) {
  const sel = $('agentBackend');
  if (!sel) return;
  for (const opt of sel.options) {
    const base = AGENT_LABEL[opt.value] || opt.textContent;
    if (opt.value === 'other') {
      opt.textContent = agents.gemini ? 'Other MCP client (Gemini CLI found)' : base;
    } else {
      opt.textContent = `${base} \u00b7 ${agents[opt.value] ? '✓ installed' : 'not found'}`;
    }
  }
}

// Pre-fill the Set up step once per wizard run: main detects the installed
// agents and matches the computer's languages (onboarding:defaults), and a
// choice saved by an earlier run wins over both. Later visits to the step keep
// whatever is on screen.
let setupDefaultsLoaded = false;
async function loadSetupDefaults() {
  if (setupDefaultsLoaded) { paintAgentBackendHint(); return; }
  setupDefaultsLoaded = true;
  try {
    const languageOptions = [...($('captionLanguage')?.options || [])].map((o) => o.value);
    const d = await api.invoke('onboarding:defaults', { languageOptions });
    paintAgentOptions(d?.agents);
    if (d?.agentBackend && $('agentBackend')) $('agentBackend').value = d.agentBackend;
    if (d?.captionLanguage && $('captionLanguage')) $('captionLanguage').value = d.captionLanguage;
    if ($('remoteLoggingChk')) $('remoteLoggingChk').checked = d?.remoteLogging === true;
  } catch { /* leave the page's own defaults: Claude Code, English, logs off */ }
  paintAgentBackendHint();
}
$('agentBackend')?.addEventListener('change', paintAgentBackendHint);

async function saveCurrent() {
  // Whatever is on screen is the choice.
  const step = steps[i];
  try {
    if (step === 'claude') {
      const backend = $('agentBackend')?.value;
      if (backend) await api.invoke('set-config', 'agentBackend', backend);
      // Set unconditionally: every option in the wizard is a real language.
      await api.invoke('set-config', 'captionLanguage', $('captionLanguage').value);
      await api.invoke('set-config', 'remoteLogging', !!$('remoteLoggingChk')?.checked);
    }
  } catch (e) { console.warn('save failed', e); }
}

async function go(delta) {
  await saveCurrent();
  i = Math.max(0, Math.min(steps.length - 1, i + delta));
  render();
}

$('nextBtn').addEventListener('click', async () => {
  // Moving off the Claude step without Claude Code is the one way to finish this
  // wizard and still have nothing that works — the app is a bot host, and without
  // an agent driving it there is nothing to drive. Say so once, rather than
  // letting it be discovered later as "the app is broken".
  //
  // Next only, not Skip: Skip is the deliberate "I know, I have another agent"
  // escape hatch, and warning on it would just train people to dismiss warnings.
  //
  // #231: nor does it apply once someone has SAID they use something else. The
  // warning's premise is "you will have nothing driving your bot" — which is
  // simply false for a Codex or LM Studio user, and telling them otherwise is
  // how a warning becomes noise. Skip used to be the only way to express this;
  // now it can be stated, so it is honoured here.
  const backendSel = $('agentBackend');
  const appManagesAgent = !backendSel || backendSel.value === 'claude';
  if (steps[i] === 'claude' && !claudeIsGreen && appManagesAgent) {
    const proceed = await api.invoke('onboarding:confirm-skip-claude', { installed: claudeState.installed });
    if (!proceed) return;
  }
  if (i === steps.length - 1) { await saveCurrent(); await api.invoke('onboarding:finish'); return; }
  await go(1);
});
$('backBtn').addEventListener('click', () => go(-1));
$('skipBtn').addEventListener('click', () => go(1));

// Same as panel.js's CREATE_MEET_ERRORS: every way POST /api/meet/create fails.
const CREATE_MEET_ERRORS = {
  'signed-out': 'Sign in at openmeetings.ai to start a call (on the first page of this setup).',
  'rate-limited': 'Too many calls started just now. Try again in a few minutes.',
  'upstream': "Google couldn't create the room. Try again.",
  'bad-request': 'The app sent a malformed request. This is a bug, please report it.',
  'offline': "Couldn't reach openmeetings.ai. Check your connection.",
  'unknown': "Couldn't start a call.",
};

// Start the guided call, then finish the wizard exactly as "Finish" does
// (saves + closes + shows the main window). In that order (#951): finishing
// closes this window, and a call requested from a closing window can be lost,
// along with any error there would be nowhere left to show.
$('runSetupCallBtn')?.addEventListener('click', async () => {
  const btn = $('runSetupCallBtn');
  const err = $('setupCallError');
  btn.disabled = true;
  err.style.display = 'none';
  const label = btn.textContent;
  btn.textContent = 'Starting the call…';
  await saveCurrent();
  let r;
  try { r = await api.invoke('create-and-join-meet', { onboardingCall: true }); } catch (e) { r = { ok: false, code: 'unknown', detail: e?.message }; }
  if (!r?.ok) {
    err.textContent = (r?.code && String(r.code).startsWith('agent-') && r.message) ? r.message : (CREATE_MEET_ERRORS[r?.code] || CREATE_MEET_ERRORS.unknown);
    err.style.display = '';
    btn.textContent = label;
    btn.disabled = false;
    return;
  }
  await api.invoke('onboarding:finish');
});

// ── permissions ──────────────────────────────────────────────────────────
async function loadPermissions() {
  const list = $('permList');
  let state;
  try { state = await api.invoke('onboarding:get-permissions'); } catch { list.textContent = 'Could not read permissions.'; return; }
  list.innerHTML = '';
  // Both remaining permissions are macOS-only, so everywhere else this list is
  // empty. An empty step reads as a broken page; say so instead.
  if (!state.rows.length) {
    list.innerHTML = '<div class="hint">Nothing to grant on this system &mdash; the permissions this step covers are macOS-only.</div>';
    return;
  }
  for (const p of state.rows) {
    const row = document.createElement('div'); row.className = 'prow';
    const meta = document.createElement('div'); meta.className = 'meta';
    meta.innerHTML = `<div class="name">${p.label}<span class="${p.required ? 'req' : 'opt'}">${p.required ? 'required' : 'optional'}</span></div><div class="why">${p.why}</div>`;
    const right = document.createElement('div');
    if (p.granted) {
      right.innerHTML = '<span class="status ok">✓ Granted</span>';
    } else if (p.needsSystemSettings) {
      const b = document.createElement('button'); b.className = 'btn ghost'; b.textContent = 'Open System Settings';
      b.onclick = () => api.invoke('onboarding:open-system-settings', p.key);
      right.appendChild(b);
    } else {
      const b = document.createElement('button'); b.className = 'btn'; b.textContent = 'Grant';
      b.onclick = async () => { b.disabled = true; b.textContent = '…'; await api.invoke('onboarding:request-permission', p.key); loadPermissions(); };
      right.appendChild(b);
    }
    row.appendChild(meta); row.appendChild(right); list.appendChild(row);
  }
}

// ── sign-in ──────────────────────────────────────────────────────────────
// Login opens openmeetings.ai in a browser; the app receives the token
// asynchronously when the user finishes. So a single check right after the
// click is too early — poll until signed in (and re-check on window focus, for
// when the user completes login and switches back to this window).
let authPollTimer = null;
function stopAuthPoll() { if (authPollTimer) { clearInterval(authPollTimer); authPollTimer = null; } }
async function loadAuth() {
  let auth;
  try { auth = await api.invoke('check-auth'); } catch { auth = null; }
  // check-auth returns { authenticated, user: { email, name } } (see /api/auth/me).
  const signedIn = !!(auth && auth.authenticated);
  const who = auth?.user?.email || auth?.user?.name || '';
  // Signed out, the button says it all; the line only reports a sign-in.
  $('authStatus').textContent = signedIn ? `Signed in${who ? ' as ' + who : ''}. ✓` : '';
  $('authStatus').style.display = signedIn ? '' : 'none';
  $('signInBtn').style.display = signedIn ? 'none' : '';
  $('signOutBtn').style.display = signedIn ? '' : 'none';
  // #754: only meaningful alongside the sign-in button — the scope is chosen
  // at consent time, so it cannot be toggled for an existing session.
  $('calendarRow').style.display = signedIn ? 'none' : 'flex';
  if (signedIn) stopAuthPoll();
}
$('signInBtn').addEventListener('click', async () => {
  // #754: pass the calendar opt-in through to ?calendar=1. Without it the
  // website never adds calendar.readonly to the scope set, so the consent
  // screen never offers it and calendar auto-join silently does nothing.
  try { await api.invoke('login', { calendar: $('calendarChk').checked }); } catch {}
  stopAuthPoll();
  let tries = 0;
  authPollTimer = setInterval(async () => { tries += 1; await loadAuth(); if (tries > 60) stopAuthPoll(); }, 2000);
});
$('signOutBtn').addEventListener('click', async () => { try { await api.invoke('logout'); } catch {} setTimeout(loadAuth, 500); });
window.addEventListener('focus', () => { if (steps[i] === 'welcome') loadAuth(); });


// ── Claude Code (install + sign-in via the /claude-ready feedback loop) ─────
let claudeIsGreen = false;
let claudeState = { installed: false, ready: false };
function paintClaude(st) {
  if (st.ready) claudeIsGreen = true;
  claudeState = { installed: !!st.installed, ready: !!st.ready };
  const status = $('claudeStatus'), installRow = $('claudeInstallRow'), verifyRow = $('claudeVerifyRow');
  if (st.ready) {
    status.textContent = '✓ Ready: Claude Code is installed and signed in.';
    status.classList.add('ok');
    installRow.style.display = 'none'; verifyRow.style.display = 'none';
  } else if (st.installed) {
    status.textContent = 'Installed. Sign in with your Claude subscription to finish.';
    status.classList.remove('ok');
    installRow.style.display = 'none'; verifyRow.style.display = '';
  } else {
    status.textContent = 'Not installed yet.';
    status.classList.remove('ok');
    installRow.style.display = ''; verifyRow.style.display = 'none';
  }
}
async function loadClaude() {
  let st = { installed: false, ready: false };
  try { st = await api.invoke('onboarding:claude-status'); } catch { /* noop */ }
  paintClaude(st);
  // If it's installed but not confirmed yet, silently verify your sign-in in the
  // background (headless `claude -p`) — turns green with no click if you're signed in.
  // The "Sign in & verify" button stays put in case you're not (needs interactive /login).
  if (st.installed && !st.ready) {
    $('claudeStatus').textContent = 'Installed. Checking your Claude sign-in…';
    let r = null;
    try { r = await api.invoke('onboarding:auto-verify-claude'); } catch { /* noop */ }
    // If the background check was started, give its hook a moment to ping; if it hasn't
    // greened by then you're likely not signed in — revert to the "Sign in & verify" prompt.
    if (r && r.started) {
      setTimeout(() => { if (steps[i] === 'claude' && !claudeIsGreen) paintClaude({ installed: true, ready: false }); }, 20000);
    } else if (!claudeIsGreen) {
      paintClaude({ installed: true, ready: false });
    }
  }
}
$('claudeInstallBtn').addEventListener('click', async () => { await api.invoke('onboarding:install-claude'); });
$('claudeCopyLink').addEventListener('click', async (e) => { e.preventDefault(); await api.invoke('onboarding:copy-install-command'); e.target.textContent = 'copied ✓'; });
$('claudeVerifyBtn').addEventListener('click', async () => { await api.invoke('onboarding:verify-claude'); });
// The launched session's SessionStart hook pings /claude-ready → main emits 'claude-ready'.
api.on('claude-ready', () => { if (steps[i] === 'claude') paintClaude({ installed: true, ready: true }); });
// Re-check when returning from the Terminal (install finished / signed in).
window.addEventListener('focus', () => { if (steps[i] === 'claude') loadClaude(); });

let savedCfg = null;

// A suggested name for a brand-new bot, picked at random from the same pool the
// old in-wizard name spinner drew from. Main picks it — it knows which names
// are already in use, and two wizards open at once must not land on the same
// one. There's no UI step for this anymore (the guided onboarding call is where
// naming now happens live), but a bot still needs SOME name to show on its Meet
// tile before that call runs, so one is chosen silently rather than left as the
// schema default "Unnamed bot".
async function suggestName(exclude = []) {
  try {
    const r = await api.invoke('onboarding:suggest-bot-name', { exclude });
    return (r && r.name) || '';
  } catch { return ''; }
}

// ── initial load ─────────────────────────────────────────────────────────
(async () => {
  // Skip the Permissions step on platforms with nothing to grant. Automation
  // (the one permission left since Screen Recording was removed — whiteboard
  // sharing captures via Electron's own frame capture now, never
  // desktopCapturer) is macOS-only, so onboarding:get-permissions already
  // returns zero rows on Windows/Linux; the step used to render as a single
  // "nothing to grant" line there instead of just not existing. Resolved
  // before the first render, so there's no flash of a step the user then
  // can't reach.
  try {
    const { rows } = await api.invoke('onboarding:get-permissions');
    const idx = steps.indexOf('permissions');
    if (idx !== -1 && (!rows || rows.length === 0)) {
      steps.splice(idx, 1);
      dots.children[idx]?.remove();
      if (i > idx) i -= 1;
    }
  } catch { /* leave the step in — better an extra click than a wrong guess */ }
  try {
    savedCfg = await api.invoke('get-config', ['botName']);
    if (savedCfg) {
      // Silently name the bot if it has none yet, so it isn't stuck as "Unnamed
      // bot" until the guided call runs (which is optional — "Finish" alone
      // still works). "no name yet" CANNOT be tested with `saved || suggestName()`:
      // get-config fills unset prefs with their schema default, so botName comes
      // back as the string 'Unnamed bot' rather than undefined — always truthy.
      // Compare against the default instead.
      const saved = (savedCfg.botName || '').trim();
      const unnamed = !saved || saved === DEFAULT_BOT_NAME;
      if (unnamed) {
        const name = await suggestName();
        if (name) await api.invoke('set-config', 'botName', name);
      }
    }
  } catch (e) { console.warn('initial load failed', e); }
  render();
})();
