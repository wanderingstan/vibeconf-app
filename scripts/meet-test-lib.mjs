// meet-test-lib.mjs — HTTP driver for automated multi-bot Meet testing.
//
// The bots are driven entirely through each app instance's local-server HTTP API
// (the same surface the MCP tools wrap). This lib lets a deterministic test
// SCRIPT drive a bot identically to how a Claude agent would — no agent, no
// tokens, repeatable timing, and every call timestamped for latency/stall
// metrics. The Electron app still does all the real Meet work (join, captions,
// TTS, screen-share, scraping); we just replace the non-deterministic brain.
//
// Assumes the bot app instances are ALREADY running on their ports (launch them
// with scripts/launch-test-call.command or `pnpm dev -- --profile=… --local-port=…`).
// Launching and driving are deliberately separate concerns.

import path from 'node:path';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const MCP_VERSIONS = { app: 'test-harness', mcp: '0.1.0' };

// The speech clip the app bundles (same file the troubleshooting "Play Test
// Audio File" button plays): "Hello everyone. I am an AI assistant joining this
// meeting. Can you hear me clearly?" Absolute path so the app can read it over
// the play-audio HTTP path (harness + app share the machine).
export const TEST_SPEECH_PATH = path.join(fileURLToPath(new URL('.', import.meta.url)), '..', 'electron-app', 'test-speech.mp3');

// Shared event log across all bots — the timeline the report is built from.
export const events = [];
function log(bot, action, { ms, ok = true, note = '', meta = null, skipped = false } = {}) {
  const e = { t: Date.now(), bot, action, ms, ok, note, meta, skipped };
  events.push(e);
  // A skipped step is its own outcome (#627): NOT a pass, NOT a failure. Giving
  // it a distinct glyph is the whole point — the ⏭️ is what stops a check that
  // never ran from reading as green in a scrollback or a screenshot.
  const tag = skipped ? '⏭️' : ok ? '✅' : '❌';
  console.log(`${tag} [${bot}] ${action}${ms != null ? ` ${ms}ms` : ''}${note ? ` — ${note}` : ''}`);
  return e;
}

function syncBody(name, payload = {}) {
  return JSON.stringify({ sender: name, role: 'bot', ownerName: name, versions: MCP_VERSIONS, ...payload });
}

// The app's per-launch control token (#201/#356). Every 127.0.0.1 endpoint
// except `/api/sync/no-room` and `/asset/` requires it.
//
// The harness went without one because the test fleet disables auth (#212), so
// everything worked on 7901+ and silently 401'd anywhere else. `sessionLog()`
// swallows a failed request and returns '', which meant a run against a real
// profile read an EMPTY log and every log-based assertion quietly measured
// nothing. Sending the token when one exists costs nothing on the profiles that
// ignore it, and stops the harness from lying on the ones that do not.
export function localToken(port) {
  try {
    return readFileSync(join(homedir(), '.vibeconferencing', 'local-tokens', `${port}.token`), 'utf8').trim() || null;
  } catch { return null; }
}

// Headers for a bot's local API by port: the bearer token when that bot has one.
// For scripts that call a bot without a Bot object (or a bot other than their own).
export function localAuthHeaders(port) {
  const tok = localToken(port);
  return tok ? { Authorization: `Bearer ${tok}` } : {};
}

export class Bot {
  constructor(name, port, room) {
    this.name = name;
    this.port = port;
    this.room = room;
    this.base = `http://127.0.0.1:${port}`;
    this.since = null; // advances as we observe speech, for wait_for_speech windows
  }

  // Auth headers for this bot's app, when it is enforcing them.
  _auth() {
    if (this._tok === undefined) this._tok = localToken(this.port);
    return this._tok ? { Authorization: `Bearer ${this._tok}` } : {};
  }

  async _post(path, body) {
    const started = Date.now();
    const resp = await fetch(`${this.base}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...this._auth() }, body,
    });
    const data = await resp.json().catch(() => ({}));
    return { data, ms: Date.now() - started, status: resp.status };
  }

  async _sync(payload) { return this._post(`/api/sync/${this.room}`, syncBody(this.name, payload)); }

  // --- actions (mirror the MCP tools) ---

  async join() {
    // force:true — a test deliberately reuses the same room + bot names, so a
    // prior run can leave this name stuck in room presence (TTL ~10min). Without
    // force, the join is refused as a name-collision and the app never navigates
    // to the meet (stays on Meet home → everything cascade-fails). Forcing past
    // our own stale presence is correct for the harness. (Production has a real,
    // separate bug here: a bot can't reclaim its own name on rejoin/restart.)
    const { data, ms } = await this._sync({ meta: { action: 'join', meetCode: this.room, botName: this.name, force: true } });
    const ok = !!data?.results?.join?.ok || data?.success !== false;
    log(this.name, 'join', { ms, ok, note: ok ? '' : JSON.stringify(data).slice(0, 120) });
    return ok;
  }

  // Join a non-Meet call by link: platform is 'zoom' | 'teams' | 'slack' |
  // 'whatsapp', matching local-server's join-<platform> actions. Those actions
  // key the room themselves (zoom-<number>, teams-<id>, …), so adopt the room
  // they report: every later /api/sync call must target the room the app uses.
  async joinLink(platform, url) {
    const { data, ms } = await this._sync({ meta: { action: `join-${platform}`, url, botName: this.name } });
    const r = data?.results?.join;
    const ok = !!r?.ok;
    if (ok && r.roomId) this.room = r.roomId;
    log(this.name, `join:${platform}`, { ms, ok, note: ok ? this.room : (r?.error || JSON.stringify(data).slice(0, 120)) });
    return ok;
  }

  // Wait until the bot is actually in the call and it's live before the
  // conversation starts. A real participant doesn't start talking the instant
  // they click join — admission + call-UI load take ~8s, and speaking before the
  // room is up means the opening line is emitted into a void (and a concurrent
  // listener's first wait_for_speech times out on speech that wasn't heard yet —
  // a false "heard-nothing" stall). So gate on callStatus === 'in-call' — a
  // reliable signal reached ~8s after join — then a short settle for Meet's
  // caption pipeline to come online (captions themselves lag speech by only
  // ~4-5s once live; this is NOT a 30s cold-start — that earlier reading was just
  // both bots sitting idle in warm-up while nobody spoke). Capped so a bot that
  // never reaches in-call still proceeds. Env: VIBECONF_WARMUP_MAX_MS / _SETTLE_MS.
  //
  // 40s (was 20s): Google Meet's GUEST-join latency is variable — usually ~8-15s,
  // but on slower nights it runs 25-31s (verified 2026-07-31: a pre-#160 build and
  // latest main BOTH joined at ~23-31s under the same Meet conditions, so this is
  // Google-side latency, not a regression). A 20s cap false-reported "not in-call"
  // on those nights and cascaded into downstream failures; 40s absorbs the tail
  // while still bounding a genuinely-stuck join.
  // 75s (was 40s), 2026-08-20. The same drift that broke shareWhiteboard is
  // moving through this file one timeout at a time, and this is the next one in
  // its path. Measured in-call latency on the nightly:
  //
  //   2026-08-17 (all green): 8.1s  8.1s  8.1s  9.1s
  //   2026-08-20:            20.2s 27.2s 31.2s 34.2s
  //
  // 34.2s is 86% of the old 40s cap — one bad night from false-reporting "not
  // in-call" and cascading, which is exactly what the 20s cap did before it. A
  // cap should bound a genuinely-stuck join, not track Google's current mood, so
  // this is set well clear of the observed tail rather than just above it.
  //
  // Costs nothing when things are healthy: the loop breaks the moment in-call is
  // seen, so a fast join still returns in ~8s.
  async warmUp({ maxMs = Number(process.env.VIBECONF_WARMUP_MAX_MS) || 75000,
                settleMs = Number(process.env.VIBECONF_WARMUP_SETTLE_MS) || 5000 } = {}) {
    const t0 = Date.now();
    let inCall = false;
    while (Date.now() - t0 < maxMs) {
      try { inCall = (await this.status()).callStatus === 'in-call'; } catch { /* app not ready yet — retry */ }
      if (inCall) break;
      await sleep(1000);
    }
    await sleep(settleMs); // let the caption pipeline come online after admission
    const waited = Date.now() - t0;
    log(this.name, 'warmUp', { ms: waited, ok: true,
      note: inCall ? `in-call after ${waited - settleMs}ms (+${settleMs}ms settle)` : `not in-call in ${maxMs}ms — proceeding` });
    return { inCall, waitedMs: waited };
  }

  // Poll until in-call (no settle). For gating OPTIONAL steps that HARD-require
  // in-call — e.g. the caption-language round trip, a per-call Meet setting that
  // errors "Not in a call" if the bot hasn't joined yet. Returns a bool so callers
  // can skip loudly rather than hard-fail when Google's guest-join is slow.
  // Same 40s → 75s raise, and for the same measurements as warmUp above. This one
  // matters more: warmUp only logs and proceeds, whereas callers GATE on this
  // boolean, so a cap under the real join latency turns Google being slow into a
  // failed step.
  async waitInCall({ maxMs = 75000 } = {}) {
    const t0 = Date.now();
    while (Date.now() - t0 < maxMs) {
      try { if ((await this.status()).callStatus === 'in-call') return true; } catch { /* retry */ }
      await sleep(1000);
    }
    return false;
  }

  // urgency is passed through because it changes the speak DELAY (it scales the
  // jitter, and the barge-in grace) — a lockstep test that always left it
  // unscored would be measuring one point of that curve without saying so.
  async speak(text, { emoji, voice, urgency } = {}) {
    const { data, ms } = await this._sync({ transcript: [{ text,
      ...(voice ? { voice } : {}), ...(emoji ? { emoji } : {}),
      ...(typeof urgency === 'number' ? { urgency } : {}) }] });
    const reason = data?.results?.transcript?.reason;
    log(this.name, 'speak', { ms, ok: reason !== 'mode-silent', note: reason || `"${text.slice(0, 40)}"` });
    return data;
  }

  // Set the language the bot LISTENS in (Meet's "Language of the meeting").
  // Walks Meet's Settings dialog in the app, so it takes a couple of seconds.
  async setCaptionLanguage(language) {
    const { data, ms } = await this._sync({ meta: { action: 'set-caption-language', language } });
    const r = data?.results?.setCaptionLanguage;
    log(this.name, 'setCaptionLanguage', {
      ms, ok: !!r?.ok, note: r?.ok ? `${r.language}${r.previous ? ` (was ${r.previous})` : ''}` : (r?.error || 'no result'),
    });
    return r || { ok: false, error: 'no result' };
  }

  async updateWhiteboard(content) {
    const { data, ms } = await this._sync({ whiteboard: { content } });
    log(this.name, 'updateWhiteboard', { ms, ok: data?.success !== false, note: `v${data?.results?.whiteboard?.version ?? '?'}` });
    return data;
  }

  // Read the CURRENT whiteboard content this bot's app holds. The app's
  // sync-client polls vibeconferencing.com and applyRemoteWhiteboard()s the
  // result into local state, so on a DIFFERENT instance this reflects what came
  // back THROUGH the backend (Upstash) — which is what a cross-instance
  // write→read round-trip verifies. Returns { content, version, ... } | {}.
  async readWhiteboard() {
    const resp = await fetch(`${this.base}/api/sync/${this.room}`, { headers: this._auth() });
    const data = await resp.json().catch(() => ({}));
    return data?.whiteboard || {};
  }

  async shareWhiteboard({ sustainMs = 4000 } = {}) {
    const started = Date.now();
    await this._sync({ meta: { action: 'share-whiteboard', shareType: 'whiteboard' } });
    // The POST only ENQUEUES the share; the actual "Present now" click happens
    // async in the app and can fail without the POST erroring. Verify the bot is
    // really sharing before calling it a success — otherwise a silent share
    // failure (guest can't present in Meet; "no video stream" on a Slack huddle)
    // is reported green.
    //
    // Two phases — and the second matters: status.sharing can flip true for a
    // beat and then COLLAPSE (Slack's present flow flickered self-presenting
    // true→false in ~2s with "Video was requested, but no video stream was
    // provided"). A one-shot "saw true once" check passes on that flicker — a
    // false pass. So require sharing to first engage, then STAY up for sustainMs.
    // Phase 1 must give the app its OWN full budget. main.js drives Present-now
    // from a retry loop bounded by PRESENT_RETRY_MS (30s) with backoff — roughly
    // 1.8s, 2.5s, 3.5s, 5s, 7s, 8s — and only calls it a failure when that
    // expires. This wait used to be a flat ~6s, which was a DIFFERENT and much
    // stricter contract than the app's, so the harness declared failure while
    // the app was still legitimately retrying.
    //
    // Worse, it was self-fulfilling: the caller reacts to the "failure" by
    // stopping the share, which bumps shareGeneration and cancels the app's loop
    // ("Present trigger loop cancelled (superseded by stop/leave/new share)") —
    // so the present could never land once the 6s had passed.
    //
    // It passed for two months because engagement used to fit inside 6s. On
    // 2026-08-18 it stopped: Meet's toolbar alone now takes ~7.5s to produce the
    // button ("Present button appeared after 7542 ms wait"), and a real
    // engagement measured on 08-20 took 13.0s on attempt 4 — with the share
    // genuinely working (speaker-tracker saw the screen share, a 1920x1200
    // stream was captured). Three nightlies were red for a share that worked.
    //
    // So: wait the app's budget plus a small margin for the confirming status
    // poll. A share that is REALLY broken still fails — the app gives up at 30s
    // and sets sharing=false — it just takes as long to say so as the app does.
    const ENGAGE_TIMEOUT_MS = 32_000;   // PRESENT_RETRY_MS (30s) + confirmation margin
    // Warn well before the budget runs out. The app's backoff lands attempts at
    // roughly 1.8s, 4.3s, 7.8s, 12.8s, 19.8s cumulative, so needing more than
    // ~10s means Meet is already past three retries — the state this test was
    // silently in for weeks before it finally crossed the old 6s line. Half the
    // budget (16s) would NOT have flagged the 13.0s engagement measured on
    // 2026-08-20, which is exactly the case the warning exists to catch.
    const ENGAGE_SLOW_MS = 10_000;
    let sharing = false;
    const engageDeadline = Date.now() + ENGAGE_TIMEOUT_MS;
    while (!sharing && Date.now() < engageDeadline) {
      await sleep(300);
      try { sharing = !!(await this.status()).sharing; } catch { /* retry */ }
    }
    const engagedAfterMs = sharing ? Date.now() - started : null;
    let sustained = sharing, droppedAfterMs = null;
    if (sharing) { // phase 2: it must HOLD, not flicker
      const holdUntil = Date.now() + sustainMs;
      while (Date.now() < holdUntil) {
        await sleep(400);
        let still = sharing;
        try { still = !!(await this.status()).sharing; } catch { /* treat as unknown, keep prior */ }
        if (!still) { sustained = false; droppedAfterMs = Date.now() - started; break; }
      }
    }
    const ms = Date.now() - started;
    // #282: distinguish a REAL share-API regression from the known ENVIRONMENTAL
    // "no video stream" collapse. Present engaging and then dropping for lack of a
    // held video stream is a local-env failure — the shared whiteboard window has
    // nothing renderable (unauthenticated view #274, or Screen-Recording perm not
    // granted; see docs/troubleshooting.md) — NOT a code regression. Because it
    // happens on every run here, gating on it kept shareWhiteboard perpetually red
    // and MASKED any genuine share regression. So: only a present flow that never
    // engages at all (button gone / API throws) gates the run; the engaged-then-
    // collapsed case is surfaced loudly but non-gating (mirrors chatWake). A real
    // regression in the Present-now click path still turns this red via `!engaged`.
    const engaged = sharing;
    const environmental = engaged && !sustained; // started presenting, then no held video
    const ok = sustained || environmental;
    log(this.name, 'shareWhiteboard', {
      ms, ok,
      note: !engaged ? `NOT sharing after ${Math.round(ENGAGE_TIMEOUT_MS / 1000)}s — present never engaged (share flow broke? guest can't present?)`
        : !sustained ? `⚠︎ ENVIRONMENTAL (non-gating, #282): engaged then collapsed after ~${droppedAfterMs}ms — no held video stream (unauth whiteboard window #274 / Screen-Recording perm). Present flow itself worked.`
          // Engagement time is reported on SUCCESS too, deliberately. This test
          // went red for three nights because that number drifted from ~<6s to
          // 13s with nothing watching it — the failure was the first anyone
          // heard of a trend that had been building. A slow-but-passing share is
          // the early warning; flag it once it is past half the budget.
          : `sharing held for ${sustainMs}ms (engaged after ${engagedAfterMs}ms${
            engagedAfterMs > ENGAGE_SLOW_MS ? ` ⚠︎ SLOW — past ${Math.round(ENGAGE_SLOW_MS / 1000)}s, Meet is retrying` : ''})`,
      meta: { engaged, sustained, droppedAfterMs, environmental, engagedAfterMs },
    });
    return { sharing: sustained, engaged, sustained, droppedAfterMs, environmental };
  }

  async stopSharing() {
    const { data, ms } = await this._sync({ meta: { action: 'stop-sharing' } });
    log(this.name, 'stopSharing', { ms, ok: data?.success !== false });
    return data;
  }

  // Swap what the SHARE window is showing, to an arbitrary URL (the load_url MCP
  // tool's HTTP path). Called while already presenting, it changes the shared
  // content live — which is what lets a test simulate a student's screen
  // CHANGING under a bot that nobody is talking to (#673).
  //
  // A file:// URL works and is what the screen-reading fixtures use: no server to
  // stand up, and the px sizes in the page are then exactly the px sizes a
  // student's editor would have.
  async loadUrl(url) {
    const { data, ms } = await this._sync({ meta: { action: 'load-url', url } });
    const ok = data?.results?.loadUrl?.ok !== false && data?.success !== false;
    log(this.name, 'loadUrl', { ms, ok, note: String(url).slice(-52) });
    return { ok };
  }

  // Play arbitrary audio into the call via the bot's virtual mic — the exact
  // play-audio HTTP path the play_audio MCP tool uses (url / local path / inline
  // base64). The app treats it as speaking so it won't talk over it.
  // uninterruptible: replay rigs only (#422). Ordinary playback stays
  // interruptible; a replayed conversation must not be stopped by the bot's own
  // barge-in, or two bots replaying two speakers silence each other.
  async playAudio({ url, path: filePath, audioData, emoji, uninterruptible } = {}) {
    const { data, ms } = await this._sync({ meta: { action: 'play-audio', url, path: filePath, audioData, emoji, uninterruptible } });
    const ok = data?.results?.playAudio?.ok === true || data?.success !== false;
    log(this.name, 'playAudio', { ms, ok, note: url || filePath || '(inline)' });
    return data;
  }

  // Play the bundled speech clip (TEST_SPEECH_PATH). Used to prove that arbitrary
  // played audio reaches the OTHER bots as detectable, transcribable speech.
  async playTestSpeech() { return this.playAudio({ path: TEST_SPEECH_PATH, emoji: '🔊' }); }

  async setBackground(svg) { return this.setPref('avatarBackgroundSvg', svg); }
  async setAvatarEmoji(emoji) {
    const { data, ms } = await this._sync({ meta: { action: 'set-avatar-emoji', idle: emoji } });
    log(this.name, 'setAvatarEmoji', { ms, ok: data?.success !== false, note: emoji });
    return data;
  }

  // Read one preference. Exists so a scenario can RESTORE what it changes:
  // setPref writes the bot's real config, so anything a test sets it keeps —
  // there is no sandbox around a live bot's prefs.
  async getPref(key) {
    const resp = await fetch(`${this.base}/api/preferences`, { headers: this._auth() });
    if (!resp.ok) return undefined;
    const data = await resp.json().catch(() => null);
    return (data?.preferences || []).find((p) => p.key === key)?.value;
  }

  async setPref(key, value) {
    const { data, ms, status } = await this._post('/api/preferences', JSON.stringify({ key, value }));
    log(this.name, `setPref:${key}`, { ms, ok: status === 200 && data?.success !== false, note: data?.error || '' });
    return data;
  }

  // Long-poll. Returns { spoke, transcript, timedOut, ms }. Also a STALL probe:
  // a timeout while others are clearly talking = the group wait_for_speech bug.
  async waitForSpeech({ wait = 20, silence = 2 } = {}) {
    const sinceParam = this.since ? `&since=${encodeURIComponent(this.since)}` : '';
    const url = `${this.base}/api/sync/${this.room}?wait=${wait}&silence=${silence}&bot=${encodeURIComponent(this.name)}${sinceParam}`;
    const started = Date.now();
    const resp = await fetch(url, { headers: this._auth() });
    const data = await resp.json().catch(() => ({}));
    const ms = Date.now() - started;
    const entries = (data?.transcript?.entries || []).filter((e) => e.participantName !== this.name);
    if (data?.asOf) this.since = data.asOf;
    const timedOut = entries.length === 0;
    // On a timeout, grab captionsOn now so the report can tell a genuinely-quiet
    // room (not a failure) from a DEAF bot (real stall). The window [start,end]
    // lets the report check whether another bot was actually speaking — a timeout
    // that overlaps someone else's speech is the group silence-resolution bug.
    let captionsOn = null;
    if (timedOut) { try { captionsOn = (await this.status()).captionsOn; } catch { /* ignore */ } }
    const chatWake = !!data?.chatWake; // woken by a new chat message (quiet room)
    log(this.name, 'waitForSpeech', {
      ms, ok: true,
      note: chatWake
        ? `chat-wake (${ms}ms)`
        : timedOut
          ? `timeout (${ms}ms)${captionsOn === false ? ' — DEAF (captions off)' : ''}`
          : `heard ${entries.length}: "${(entries[entries.length - 1].text || '').slice(0, 40)}"`,
      meta: timedOut ? { timedOut: true, captionsOn, windowStart: started, windowEnd: started + ms } : { timedOut: false },
    });
    return { spoke: !timedOut, transcript: entries, timedOut, ms, chatWake };
  }

  // GET the call-state snapshot — for stall / deaf assertions between steps.
  async status() {
    const resp = await fetch(`${this.base}/api/sync/${this.room}`, { headers: this._auth() });
    const data = await resp.json().catch(() => ({}));
    return {
      callStatus: data?.status?.callStatus,
      captionsOn: data?.status?.captionsOn,
      botState: data?.status?.botState,
      anyoneSpeaking: data?.status?.anyoneSpeaking,
      audioFloorSpeaking: data?.status?.audioFloorSpeaking,
      floorBusy: data?.status?.floorBusy,
      sharing: data?.status?.sharing,
      participants: data?.status?.participants || data?.participants || [],
    };
  }

  // --- screenshot (what the bot sees in the call) ---

  // Capture the bot's call view to a PNG on disk; returns { path, ok }. Building
  // block for share-verification (screenshot → vision-check a nonce is visible).
  async screenshot() {
    const { data, ms } = await this._post('/api/call-screenshot', JSON.stringify({}));
    const ok = !!data?.path && data?.success !== false;
    log(this.name, 'screenshot', { ms, ok, note: ok ? data.path.split('/').pop() : (data?.error || 'no path') });
    return { path: data?.path || null, ok };
  }

  // Read-only DOM extraction from a bot surface (mirrors the inspect_dom MCP
  // tool). target 'meet' = the bot's main call view — which in Slack mode is the
  // app.slack.com window, so this is what surfaces a re-auth / 2FA / "use Slack
  // in your browser" interstitial when a huddle won't establish. Returns
  // { ok, total, html } where html is an array of the matched elements' outerHTML.
  async inspectDom({ target = 'meet', selector = 'body', maxElements = 3, maxChars = 20000 } = {}) {
    const { data } = await this._sync({ meta: { action: 'inspect-dom', target, selector, maxElements, maxChars } });
    const r = data?.results?.inspectDom || { ok: false, error: 'no result' };
    return r;
  }

  // Detection status (no-room): Meet URLs + any Slack huddle the app found in
  // browser tabs. Used by the detection test.
  async detected() {
    const resp = await fetch(`${this.base}/api/sync/no-room`);
    const data = await resp.json().catch(() => ({}));
    return { meetUrls: data?.detectedMeetUrls || [], slackHuddleUrl: data?.detectedSlackHuddleUrl || null };
  }

  // --- judging inputs (for the real-agent fuzzing test / LLM judge) ---

  // The full call transcript from this bot's perspective, flattened to
  // "[name] text" lines. Used to grade what was said/heard.
  async transcriptText() {
    const resp = await fetch(`${this.base}/api/sync/${this.room}`, { headers: this._auth() });
    const data = await resp.json().catch(() => ({}));
    const entries = data?.transcript?.entries || [];
    return entries
      .map((e) => `[${e.participantName || e.role || '?'}] ${e.text || ''}`.trim())
      .filter(Boolean)
      .join('\n');
  }

  // The tail of this bot's session log (agent + app behavior) for post-mortem
  // judging — loops, errors, tool calls, clean leave.
  async sessionLog(lines = 4000) {
    const resp = await fetch(`${this.base}/api/session-log?lines=${lines}`, { headers: this._auth() });
    const data = await resp.json().catch(() => ({}));
    return data?.content || '';
  }

  // --- chat (Meet text chat) ---

  async sendChat(text) {
    // Meet's chat input intermittently fails to clear/send on a flaky pane (the
    // send reports "input not cleared") — a transient Meet hiccup, not a broken
    // chat path: the same send succeeds moments later (seen 2026-07-31, one
    // sendChat failed then an identical one passed in the same run). Retry once
    // after a short settle before recording a failure.
    const send = () => this._post('/api/chat', JSON.stringify({ action: 'send', text }));
    let { data, ms } = await send();
    let retried = false;
    if (data?.success === false) {
      retried = true;
      await sleep(1500); // let the chat pane settle before the single retry
      ({ data, ms } = await send());
    }
    const ok = data?.success !== false;
    const suffix = retried ? (ok ? ' (ok on retry)' : ' (failed twice)') : '';
    log(this.name, 'sendChat', { ms, ok, note: (data?.error || `"${text.slice(0, 40)}"`) + suffix });
    return data;
  }

  async readChat() {
    const { data, ms } = await this._post('/api/chat', JSON.stringify({ action: 'read' }));
    const msgs = Array.isArray(data?.messages) ? data.messages : [];
    log(this.name, 'readChat', { ms, ok: data?.success !== false, note: data?.error || `${msgs.length} msg(s)` });
    return msgs;
  }

  // Read chat and assert a substring is present — verifies cross-bot delivery
  // (e.g. this bot can SEE what another bot posted). Logs ok=false if absent.
  //
  // Cross-bot messages don't land instantly: the other bot may still be posting,
  // or the chat pane's history hasn't finished hydrating, when we first read.
  // So poll a few times before declaring a miss instead of reading once. Tune
  // via opts.attempts / opts.intervalMs.
  async expectChatContains(needle, { attempts = 5, intervalMs = 1500 } = {}) {
    let lastCount = 0;
    for (let i = 0; i < attempts; i++) {
      const msgs = await this.readChat();
      lastCount = msgs.length;
      const hay = msgs.map((m) => (typeof m === 'string' ? m : `${m.sender || ''} ${m.text || m.message || ''}`)).join('\n');
      if (hay.includes(needle)) {
        log(this.name, 'expectChatContains', { ok: true, note: `found "${needle}"${i ? ` after ${i + 1} reads` : ''}` });
        return true;
      }
      if (i < attempts - 1) await sleep(intervalMs);
    }
    log(this.name, 'expectChatContains', { ok: false, note: `MISSING "${needle}" in ${lastCount} msg(s) after ${attempts} reads` });
    return false;
  }

  async leave() {
    const { data, ms } = await this._sync({ meta: { action: 'leave' } });
    log(this.name, 'leave', { ms, ok: data?.success !== false });
    return data;
  }

  // Where this bot is in its lifecycle (call-phase.js), plus the call identity.
  //
  // NOT called status(): that name is taken by the richer per-room reader above,
  // and a second definition would silently replace it — every existing caller
  // would quietly lose captionsOn / botState / anyoneSpeaking / sharing.
  //
  // Reads /api/sync/no-room because the per-room response omits callId.
  async lifecycle() {
    try {
      const resp = await fetch(`${this.base}/api/sync/no-room`, { signal: AbortSignal.timeout(2500) });
      const d = await resp.json();
      return { callStatus: d?.status?.callStatus || null, roomId: d?.roomId || null, callId: d?.callId || null };
    } catch { return { callStatus: null, roomId: null, callId: null }; }
  }

  // Poll until the bot reaches a lifecycle phase, or give up. Phases are driven
  // by real Meet state and a leave click, so they take a second or two to settle.
  async waitForPhase(phase, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      const s = await this.lifecycle();
      last = s.callStatus;
      if (last === phase) { log(this.name, 'waitForPhase', { ok: true, note: phase }); return true; }
      await sleep(1000);
    }
    log(this.name, 'waitForPhase', { ok: false, note: `wanted ${phase}, still ${last}` });
    return false;
  }

  // End the after-call-work phase, the way an agent does when its wrap-up is done.
  async endSession() {
    const { data, ms } = await this._sync({ meta: { action: 'end-session' } });
    const r = data?.results?.endSession;
    log(this.name, 'endSession', { ms, ok: !!r?.ok, note: r?.wasActive ? 'ended an active phase' : 'no phase was running' });
    return r;
  }

  // Reachability check before a run.
  async ping() {
    try {
      const resp = await fetch(`${this.base}/api/sync/no-room`, { signal: AbortSignal.timeout(2500) });
      return resp.ok;
    } catch { return false; }
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Record a custom assertion into the shared event log so report()'s fail count
// (and the run's exit code) includes it. ok=false marks a failed step.
export function record(bot, action, ok, note = '') {
  return log(bot, action, { ok, note });
}

// Record a check that COULD NOT BE RUN — a missing credential, an absent
// dependency, a budget that ran out. A skip is not a pass (#627): it never
// counts toward the fail count or the exit code, but report() surfaces it on
// its own line and stamps the verdict, so "a lane whose result nobody has"
// cannot be mistaken for one that passed.
export function skip(bot, action, note = '') {
  return log(bot, action, { ok: true, skipped: true, note });
}

// --- report: latency percentiles per action, stalls, cross-bot overlap ---
export function report() {
  const byAction = new Map();
  for (const e of events) {
    if (e.ms == null) continue;
    if (!byAction.has(e.action)) byAction.set(e.action, []);
    byAction.get(e.action).push(e.ms);
  }
  const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]; };

  console.log('\n' + '─'.repeat(72));
  console.log('LATENCY (ms) by action:');
  for (const [action, arr] of byAction) {
    console.log(`  ${action.padEnd(22)} n=${String(arr.length).padStart(3)}  p50=${pct(arr, 50)}  p95=${pct(arr, 95)}  max=${Math.max(...arr)}`);
  }

  const fails = events.filter((e) => !e.ok);
  const skips = events.filter((e) => e.skipped);
  const speaks = events.filter((e) => e.action === 'speak').sort((a, b) => a.t - b.t);
  const timeouts = events.filter((e) => e.action === 'waitForSpeech' && e.meta?.timedOut);

  // A timeout is only a REAL STALL if the bot should have heard something:
  //  (a) captions were OFF  → deaf bot, or
  //  (b) ANOTHER bot's speech was actually CAPTIONED inside this wait window →
  //      heard-nothing-despite-speech = the group silence-resolution bug (#248).
  // A timeout in a genuinely quiet room (captions on, nobody else speaking) is
  // expected, not a failure — so it doesn't gate the run.
  //
  // Crucial: a speak event's timestamp (s.t) is the HTTP-ACCEPT time — when TTS was
  // queued — which precedes audible playback + Meet captioning by ~1-3s (synth +
  // playback + caption lag). Gating overlap on s.t therefore false-positives: a wait
  // window that overlaps a speak-accept but CLOSES before that speech is captioned
  // never had a chance to hear it. So gate on caption-ARRIVAL time (s.t + lag), not
  // accept time — only count it if the caption would have landed inside the window.
  const CAPTION_LAG_MS = Number(process.env.VIBECONF_CAPTION_LAG_MS) || 2500;
  const realStalls = timeouts.filter((e) => {
    if (e.meta?.captionsOn === false) return true;
    const { windowStart, windowEnd } = e.meta || {};
    return speaks.some((s) => {
      if (s.bot === e.bot) return false;
      const captionAt = s.t + CAPTION_LAG_MS; // when that speech becomes captioned
      return captionAt >= windowStart && captionAt <= windowEnd;
    });
  });

  // Cross-bot speak overlap: informational only. Incidental coincidence in
  // concurrent scripts isn't lockstep — true lockstep needs a dedicated scenario
  // (two bots told to answer the SAME prompt). So we report it, but it does NOT
  // gate the run.
  let overlaps = 0;
  for (let i = 1; i < speaks.length; i++) {
    if (speaks[i].bot !== speaks[i - 1].bot && speaks[i].t - speaks[i - 1].t < 1200) overlaps++;
  }

  // ANSI so failures are visually unmissable in the terminal (a plain "⚠" was
  // easy to scan past). Bold-red for stalls/fails, kept off when not a TTY.
  const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
  const red = (s) => (useColor ? `\x1b[1;31m${s}\x1b[0m` : s);
  console.log('\nSIGNALS:');
  console.log(`  wait_for_speech timeouts: ${timeouts.length} (${realStalls.length} real stall${realStalls.length === 1 ? '' : 's'}, rest were quiet-room)`);
  if (realStalls.length) console.log(red(`    🔴 REAL STALLS: ${realStalls.map((e) => `${e.bot}${e.meta?.captionsOn === false ? '(deaf)' : '(heard-nothing)'}`).join(', ')}`));
  console.log(`  ${fails.length ? red('🔴') : '✅'} failed steps:          ${fails.length ? red(fails.length + ' — ' + fails.map((f) => `${f.bot}/${f.action}`).join(', ')) : 0}`);
  // Skipped steps get their own line even when there are none, so its absence is
  // informative rather than ambiguous.
  console.log(`  ${skips.length ? '⏭️ ' : '✅'} skipped steps:         ${skips.length ? `${skips.length} — ${skips.map((s) => `${s.bot}/${s.action}`).join(', ')} (result UNKNOWN, not verified)` : 0}`);
  console.log(`  cross-bot speak overlaps (<1.2s): ${overlaps} (informational — not a failure; use a dedicated lockstep scenario to test for real)`);
  console.log('─'.repeat(72));
  // Bottom-line verdict: gates on real stalls + failed steps (matches the exit code).
  const passed = fails.length === 0 && realStalls.length === 0;
  console.log(passed
    ? (skips.length
      ? `⏭️  PASS WITH GAPS — ${skips.length} step(s) could not run; nothing verified them`
      : '✅ PASS — all steps green')
    : red(`🔴 FAIL — ${fails.length} failed step(s), ${realStalls.length} real stall(s)`));
  console.log('─'.repeat(72));
  // Gate on real stalls + failures only. Overlaps and quiet-room timeouts don't fail.
  return { stalls: realStalls.length, timeouts: timeouts.length, fails: fails.length, skips: skips.length, overlaps };
}
