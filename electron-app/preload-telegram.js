// preload-telegram.js — the preload for Telegram Web A as a call surface (#843).
//
// Unlike Meet, Zoom and Teams there is no link to join: the bot sits in its own
// Telegram account ("standby") and calls come to it. This preload watches for
// the incoming-call screen, asks MAIN whether this caller may be answered (the
// allowlist lives there, never in the page), answers, and then reports the call
// the way preload-teams does, so the rest of the app treats it as any call.
//
// Hearing: Telegram has no captions, and its call audio never reaches an
// <audio> element; it arrives on the RTCPeerConnection, which page-inject's
// audio capture hooks (left ON here, as on Meet). The sttTap reads it from
// there for on-device transcription. Speaking: page-inject's getUserMedia
// override hands Telegram the VirtualMic, so the bot's real microphone is never
// used (answering on the real mic echoed the caller back to themselves).
//
// Drive it live from this view's DevTools (contextIsolation:false):
//   telegramCall.callPhase(document)   telegramCall.readCaller(document)

const { ipcRenderer } = require('electron');
const fs = require('fs');
const path = require('path');
const telegramCall = require('@vibeconferencing/calls/providers/telegram-call');
const { createSessionWatch } = require('@vibeconferencing/calls/core/session-watch');
const { CALL_EVENTS } = require('@vibeconferencing/calls/core/call-provider');
const { TelegramProvider } = require('@vibeconferencing/calls/providers/telegram-provider');
const { bindToIpc } = require('@vibeconferencing/calls/core/calling-app-provider');

// Present as current Chrome (main sets the UA string; this matches
// navigator.userAgentData to it) before Telegram's scripts run.
require('@vibeconferencing/calls/hosts/electron/slack-ua').installClientHintsShim();

(function installTimestampedConsole() {
  const _ts = () => {
    const d = new Date();
    return d.toTimeString().slice(0, 8) + '.' + String(d.getMilliseconds()).padStart(3, '0');
  };
  const TS_RE = /^\d{2}:\d{2}:\d{2}\.\d{3}$/;
  const wrap = (fn) => (...args) => {
    if (args.length && typeof args[0] === 'string' && TS_RE.test(args[0])) fn(...args);
    else fn(_ts(), ...args);
  };
  console.log = wrap(console.log.bind(console));
  console.warn = wrap(console.warn.bind(console));
  console.error = wrap(console.error.bind(console));
})();

require('@vibeconferencing/calls/core/dom-probe').installDomProbe({ tag: '[telegram]', defaultSelector: '.ActiveCallHeader' });

// The media scripts (page-inject's core, then the app's avatar and realtime
// voice plugins), before any page script can ask for media. page-scripts.js.
require('./page-scripts').injectPageScripts({ tag: '[telegram]' });

window.__vibeconf_getScreenShareSource = async function () {
  return ipcRenderer.invoke('get-screen-share-source');
};

require('@vibeconferencing/calls/recording/preload-recording-bridge').installRecordingBridge(ipcRenderer, { tag: '[telegram]' });
// Speech-to-text tap → main: the only way this bot hears a Telegram call.
require('@vibeconferencing/calls/hearing/preload-stt-bridge').installSttBridge(ipcRenderer);

try { window.telegramCall = telegramCall; } catch { /* window not ready */ }

// The call's own peer connections, so "in call" waits for "connected".
// Wraps page-inject's wrapper (installed just above); the realtime voice
// session uses the native constructor and so is not counted.
const callConnections = [];
(function trackCallConnections() {
  const Wrapped = window.RTCPeerConnection;
  if (!Wrapped) return;
  window.RTCPeerConnection = function (...args) {
    const pc = new Wrapped(...args);
    callConnections.push(pc);
    if (callConnections.length > 8) callConnections.shift();
    return pc;
  };
  window.RTCPeerConnection.prototype = Wrapped.prototype;
  for (const k of Object.keys(Wrapped)) { try { window.RTCPeerConnection[k] = Wrapped[k]; } catch { /* read-only */ } }
})();
const callConnected = () => callConnections.some((pc) => pc.connectionState === 'connected');
// For DevTools: what the call is sending (getStats on these).
try { window.__vibeTelegramConnections = callConnections; } catch { /* window not ready */ }

// Type as a keyboard would, through main (webContents.insertText): works when
// the page's own editing commands don't, in a view without keyboard focus.
const keyboardType = (text) => ipcRenderer.invoke('calling-app-insert-text', { text });

function emit(channel, payload) {
  try {
    if (payload === undefined) ipcRenderer.send(channel);
    else ipcRenderer.send(channel, payload);
  } catch { /* main not listening */ }
}

// The call itself (mic, chat, leave) is TelegramProvider's; this preload
// keeps the incoming side: deciding, answering, standby.
const provider = new TelegramProvider({ session: () => ({ state, caller, botName }), typeText: keyboardType });
const setMicMuted = (muted) => provider.setMicMuted(muted);

// Chat = the caller's 1:1 Telegram chat, opened behind the call screen (see
// telegram-call.js). Only during a call, only with the person on it: every
// read and send first checks the open chat is theirs.
let lastReadChatId = null;
let lastChatUnread = false;
function setChatUnread(unread) {
  if (unread === lastChatUnread) return;
  lastChatUnread = unread;
  emit(CALL_EVENTS.chatUnread, { unread });
}
function newestFromCaller(messages) {
  for (let i = messages.length - 1; i >= 0; i--) if (!messages[i].fromMe) return messages[i].id;
  return null;
}
const callerChatMessages = () => provider.readChat();
bindToIpc(ipcRenderer, provider, {
  emit,
  afterRead: (messages) => { lastReadChatId = newestFromCaller(messages); setChatUnread(false); },
});

window.addEventListener('message', (event) => {
  if (event.source !== window || !event.data?.__botsInCalls) return;
  const { action, payload } = event.data;
  if (action === 'tts-ended') emit(CALL_EVENTS.ttsEnded);
  else if (action === 'tts-stopped') emit('tts-stopped', payload || {});
  else if (action === 'self-audio') emit('self-audio', { loud: !!payload?.loud, at: payload?.at || Date.now() });
  else if (action === 'log' && payload?.line) emit('page-inject-log', payload.line);
  else if (action === 'avatar-emoji' && payload?.emoji) emit('avatar-emoji-changed', payload.emoji);
});

// The caller's usernames, from Telegram's own cached state for that user id
// (IndexedDB tt-data → tt-global-state, as calling-app-accounts reads the
// bot's own profile). Never from the call screen's text. [] when not cached.
function lookupUsernames(id) {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open('tt-data');
      req.onerror = () => resolve([]);
      req.onsuccess = () => {
        const db = req.result;
        try {
          if (!db.objectStoreNames.contains('store')) { db.close(); return resolve([]); }
          const get = db.transaction('store').objectStore('store').get('tt-global-state');
          get.onsuccess = () => {
            db.close();
            let g = get.result;
            if (typeof g === 'string') { try { g = JSON.parse(g); } catch { g = null; } }
            const u = g && g.users && g.users.byId && g.users.byId[id];
            resolve(u ? (u.usernames || []).map((x) => x.username).concat(u.username ? [u.username] : []).filter(Boolean) : []);
          };
          get.onerror = () => { db.close(); resolve([]); };
        } catch { db.close(); resolve([]); }
      };
    } catch { resolve([]); }
  });
}

// ---------------------------------------------------------------------------
// Heartbeat: idle → ringing → (deciding) → answering → in-call → ended.
// ---------------------------------------------------------------------------
let botName = '';
ipcRenderer.invoke('get-meet-bot-name').then((n) => { botName = n || ''; }).catch(() => {});

let state = 'idle';   // idle | deciding | ignoring | answering | in-call
let ringSeenAt = 0;
let caller = null;
let answerPressedAt = 0;

// How long to wait for the caller's avatar (and so their id) to draw before
// deciding without it. Without an id the call is not answered.
const ID_WAIT_MS = 3000;
// How long an answered call may take to connect before the bot gives up.
const CONNECT_TIMEOUT_MS = 20000;

async function decide() {
  const seen = telegramCall.readCaller(document);
  if (!seen.id && Date.now() - ringSeenAt < ID_WAIT_MS) { state = 'idle'; return; } // retry next tick
  caller = { id: seen.id, name: seen.name, usernames: seen.id ? await lookupUsernames(seen.id) : [] };
  let verdict = { answer: false, reason: 'no reply from the app' };
  try { verdict = await ipcRenderer.invoke('calling-app-incoming-call', { app: 'telegram', caller }); } catch (err) { verdict = { answer: false, reason: err.message }; }
  if (telegramCall.callPhase(document) !== 'ringing') { state = 'idle'; return; } // they gave up meanwhile
  if (!verdict || !verdict.answer) {
    console.log('[telegram] not answering:', verdict && verdict.reason);
    state = 'ignoring';
    return;
  }
  console.log('[telegram] answering', JSON.stringify({ id: caller.id, name: caller.name }));
  telegramCall.pressButton(telegramCall.findCallButton(document, 'accept'));
  answerPressedAt = Date.now();
  state = 'answering';
}

// Signed out under the bot (#964): this view is on Telegram's login page, so
// it can't answer anything. Tell main, which marks the account as needing
// attention rather than leaving it showing as connected.
const watchSession = createSessionWatch({
  report: (session) => {
    console.log(`[telegram] session: ${session}`);
    ipcRenderer.invoke('calling-app-session', { app: 'telegram', state: session }).catch(() => {});
  },
});

function tick() {
  try { watchSession(telegramCall.readSessionState(document)); } catch { /* page mid-load */ }
  let phase;
  try { phase = telegramCall.callPhase(document); } catch { return; }

  if (phase === 'none') {
    if (state === 'in-call') {
      console.log('[telegram] call ended');
      emit(CALL_EVENTS.statusUpdate, 'Call ended: the Telegram call was hung up');
    } else if (state === 'answering') {
      console.log('[telegram] the call went away before it connected');
      emit('calling-app-call-missed', { app: 'telegram', reason: 'hung up while answering' });
    }
    state = 'idle';
    caller = null;
    return;
  }

  if (phase === 'ringing') {
    if (state === 'idle') {
      if (!ringSeenAt || Date.now() - ringSeenAt > 60000) ringSeenAt = Date.now();
      state = 'deciding';
      decide().catch((err) => { console.warn('[telegram] decide failed:', err.message); state = 'ignoring'; });
    } else if (state === 'answering' && Date.now() - answerPressedAt > 4000) {
      // Still ringing: the press didn't land. Try once more.
      console.warn('[telegram] still ringing after Accept, pressing again');
      telegramCall.pressButton(telegramCall.findCallButton(document, 'accept'));
      answerPressedAt = Date.now();
    }
    return;
  }

  // phase === 'active': answered, but only a call once the media connects.
  // Reporting in-call earlier started the agent talking into a call the
  // caller never got (live, 2026-10-23).
  if (state === 'answering' && !callConnected()) {
    if (Date.now() - answerPressedAt > CONNECT_TIMEOUT_MS) {
      console.warn('[telegram] answered but the call never connected — hanging up');
      telegramCall.pressButton(telegramCall.findCallButton(document, 'end call'));
      emit('calling-app-call-missed', { app: 'telegram', reason: 'never connected' });
      state = 'ignoring';
    }
    return;
  }
  if (state === 'answering') {
    state = 'in-call';
    ringSeenAt = 0;
    setMicMuted(false);
    const name = (caller && caller.name) || 'Caller';
    emit(CALL_EVENTS.statusUpdate, 'In call (Telegram)');
    emit(CALL_EVENTS.botJoinedCall, { meetCode: '', botName });
    emit(CALL_EVENTS.participantsUpdated, [
      { name, speaking: false, isSelf: false },
      { name: botName || 'Bot', speaking: false, isSelf: true },
    ]);
    console.log('[telegram] in the call with', name);
    // Open their chat behind the call screen, and take what's already there
    // as read: only messages from here on are news.
    lastChatUnread = false;
    callerChatMessages().then((m) => { lastReadChatId = newestFromCaller(m); }).catch((err) => console.warn('[telegram] chat not opened:', err.message));
  }
  if (state === 'in-call' && caller && telegramCall.chatIsOpen(document, caller.id)) {
    try {
      const newest = newestFromCaller(telegramCall.readChatMessages(document));
      if (newest && newest !== lastReadChatId) setChatUnread(true);
    } catch { /* chat redrawing */ }
  }
}

window.addEventListener('DOMContentLoaded', () => {
  console.log('[telegram] DOMContentLoaded — watching for incoming calls (500ms)');
  setInterval(tick, 500);
});
