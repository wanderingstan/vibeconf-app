// tts.js — Text-to-speech provider abstraction.
// Currently supports ElevenLabs. Designed to be swappable for local
// models (e.g., Kokoro.js) in the future.
//
// Usage:
//   const tts = new TTSProvider({ provider: 'elevenlabs', apiKey: '...', voiceId: '...' });
//   const audioBuffer = await tts.synthesize('Hello everyone');
//   // audioBuffer is an ArrayBuffer ready for VirtualMic.playAudio()

// Words for 0..9999 ("fifty-eight", "one thousand two hundred"). Used for
// version groups only, where a group is a small integer in practice.
const ONES = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven',
  'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen',
  'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty',
  'seventy', 'eighty', 'ninety'];

function smallNumberToWords(n) {
  if (n < 20) return ONES[n];
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? '-' + ONES[n % 10] : '');
  if (n < 1000) {
    const rest = n % 100;
    return ONES[Math.floor(n / 100)] + ' hundred' + (rest ? ' ' + smallNumberToWords(rest) : '');
  }
  const rest = n % 1000;
  return ONES[Math.floor(n / 1000)] + ' thousand' + (rest ? ' ' + smallNumberToWords(rest) : '');
}

// One version group as words. A leading zero ("02") or a group too long to be
// a sensible cardinal (a build number, 5+ digits) is read digit by digit.
function versionGroupToWords(group) {
  if ((group.length > 1 && group[0] === '0') || group.length > 4) {
    return group.split('').map((d) => ONES[Number(d)]).join(' ');
  }
  return smallNumberToWords(Number(group));
}

function spellVersion(dotted) {
  return dotted.split('.').map(versionGroupToWords).join(' point ');
}

// #383: pronunciation fixes for words every engine mangles — "vibeconferencing"
// came out as "vibey-conferencing"; a hyphen makes the engines break the
// compound correctly. A table (not a one-off) so future awkward names just add
// a row. Applied at the synthesize()/sayFallback() entry points ONLY — the
// substitution must never leak into what main.js records as the bot's words
// (transcripts, the #239 replay stash, #360 barge-in chunk texts all keep the
// original spelling). Capture groups preserve the caller's casing.
const TTS_PRONUNCIATION_FIXES = [
  [/(vibe)(conferencing)/gi, '$1-$2'],
  // Version numbers are spelled out as WORDS: "0.8.58" -> "zero point eight
  // point fifty-eight". History: #728 (call 2026-09-09) rewrote a dot between
  // digits as " point ", giving "0 point 8 point 58" — but ElevenLabs still
  // read the trailing digits as an ordinal ("fifty-eighth"), heard on the
  // 2026-10-17 Teams call. Digits left as digits get guessed at; words don't.
  //
  // What counts as a version (deliberately narrow):
  //   - 3+ dot-separated integer groups: 0.8.58, 1.2.3, 192.168.1.1
  //   - or 2+ groups with a "v" prefix: v0.8, v0.8.61 (the "v" is dropped)
  // A single-dot number WITHOUT a "v" (1.4 seconds, $1.25, 3.5) is a decimal
  // or a price and is left to the engine, which says those correctly; #728's
  // blanket rule had been turning "$1.25" into "$1 point 25".
  //
  // Not touched: sentence periods, domains, extensions ("0.8.51.dmg" keeps
  // ".dmg"), a dot glued to letters ("a1.2.3"), and times ("12:30").
  [/(?<![\w.])(?:[vV](\d+(?:\.\d+)+)|(\d+(?:\.\d+){2,}))(?![\w]|\.\d)/g,
    (m, vGroups, plainGroups) => spellVersion(vGroups || plainGroups)],
];

function applyTtsPronunciationFixes(text) {
  if (!text) return text;
  let out = String(text);
  for (const [pattern, replacement] of TTS_PRONUNCIATION_FIXES) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

// A finite number, or the fallback. Guards against a pref arriving as '' or a
// non-numeric string from the store/IPC, which would otherwise reach ElevenLabs
// as NaN and turn every line into a 422 with no audio.
function numOr(v, fallback) {
  // Empty and blank strings are rejected explicitly because Number('') is 0,
  // not NaN. Without this an emptied field in the panel reads as a deliberate
  // zero, and 0 clamps to the slowest legal speed — so clearing a box would
  // silently make the bot drawl instead of restoring the default.
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'string' && v.trim() === '') return fallback;
  if (typeof v === 'boolean') return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

// Clamp to the range ElevenLabs accepts, rather than letting an out-of-range
// value 422 the request. A bot that says nothing is a much worse outcome than a
// bot that speaks at 1.2 when you asked for 3, and the failure would surface as
// silence rather than as an error anyone can see in the room.
function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

// A Polly failure in words someone can act on. The SDK's own messages for
// the two likely ones (no credentials, an engine the voice lacks) are
// accurate but say nothing about what to do.
function pollyErrorMessage(err, { pollyVoice, pollyEngine, pollyRegion } = {}) {
  const name = err?.name || '';
  const msg = String(err?.message || err);
  if (name === 'CredentialsProviderError' || (/Could not load credentials/i.test(msg) && !err?.$metadata?.httpStatusCode)) {
    return 'Polly: no AWS credentials. Sign in with `aws login` (or set AWS_PROFILE), or give the machine an instance role.';
  }
  if (/ExpiredToken|TokenRefreshRequired|expired/i.test(name + ' ' + msg)) {
    return 'Polly: the AWS sign-in has expired. Run `aws login` again.';
  }
  if (name === 'AccessDeniedException' || err?.$metadata?.httpStatusCode === 403) {
    return 'Polly: AWS refused the request. The signed-in user needs polly:SynthesizeSpeech.';
  }
  if (name === 'EngineNotSupportedException') {
    return `Polly: voice ${pollyVoice} has no ${pollyEngine} engine in ${pollyRegion}.`;
  }
  return `Polly error (${name || 'unknown'}): ${msg}`;
}

// The relay's refusals, in words (its `error` field is already written for
// people; this only covers the cases with no body).
// Network errors worth one retry: the connection went away under the
// request, rather than the site saying no or never answering.
function isTransientNetError(message) {
  return /ERR_NETWORK_CHANGED|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_CONNECTION_ABORTED|ERR_NETWORK_IO_SUSPENDED|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ECONNRESET/.test(String(message || ''));
}

function hostedPollyMessage(r) {
  if (r?.json?.error) return `Amazon voices: ${r.json.error}`;
  if (r?.status === 401) return 'Amazon voices: sign in to openmeetings.ai to use them.';
  if (!r?.status) return `Amazon voices: could not reach openmeetings.ai${r?.error ? ` (${r.error})` : ''}.`;
  return `Amazon voices: the server answered ${r.status}.`;
}

// A failure that means "this machine has no usable AWS sign-in", as opposed
// to AWS refusing or failing the request itself.
function isPollyCredentialError(err) {
  const name = err?.name || '';
  const msg = String(err?.message || err);
  return name === 'CredentialsProviderError'
    || (/Could not load credentials/i.test(msg) && !err?.$metadata?.httpStatusCode)
    || /ExpiredToken|TokenRefreshRequired/i.test(name);
}

class TTSProvider {
  constructor(config = {}) {
    this.provider = config.provider || 'auto'; // 'auto' picks elevenlabs if key set, else the OS voice
    this.apiKey = config.apiKey || '';
    this.voiceId = config.voiceId || 'CwhRBWXzGAHq8TQ4Fs17'; // "Roger" (premade, free tier)
    this.modelId = config.modelId || 'eleven_flash_v2_5'; // fast model (~75ms, 0.5 credits/char)
    // The OS's built-in voice name: a `say` voice on macOS, a SAPI voice on
    // Windows (#18). One key for both — the config/IPC name stayed `macosVoice`
    // so existing saved settings keep working; only the meaning widened.
    // On Windows the default is '' rather than a guessed name: SAPI then uses
    // the machine's default voice, which is always installed. main.js seeds a
    // real name into the store once it has enumerated them.
    //
    // 'Daniel' on macOS is a PREFERENCE, not a guarantee, and naming a voice
    // that isn't installed is safe: `say` substitutes the system default and
    // still exits 0 (verified — an unknown name and an empty one both render
    // audio). Windows is explicitly safe the same way, via the try/catch around
    // SelectVoice in system-voices.js. So neither platform can go mute because
    // of the voice NAME — worth knowing before "fixing" this to '', which would
    // only trade a male default for the locale's default and change nothing
    // about reliability.
    //
    // Daniel is en_GB, so the obvious "fix" is a US voice — but the iconic ones
    // aren't there any more. On macOS 26.5, `Alex` is NOT installed (it became a
    // download); the plain en_US tier is the legacy set (Agnes, Albert, Fred,
    // Junior) plus novelty voices. Naming Alex would land on the system default,
    // which is Samantha — female, i.e. the opposite of what picking a male voice
    // was for. Daniel is male, present, and decent, so it stays.
    this.macosVoice = config.macosVoice || (process.platform === 'win32' ? '' : 'Daniel');
    this.voiceboxUrl = config.voiceboxUrl || 'http://127.0.0.1:17493'; // local Voicebox server
    this.voiceboxProfileId = config.voiceboxProfileId || '';
    this.voiceboxEngine = config.voiceboxEngine || 'kokoro'; // must match what the profile supports
    // Amazon Polly. No key lives in the app, either way it is reached:
    //   - 'aws': this machine's own AWS sign-in, found the usual way (AWS_* env
    //     vars, ~/.aws via `aws login` or a profile, or an EC2 instance role).
    //   - 'hosted': openmeetings.ai calls Polly for a signed-in user, within a
    //     free monthly allowance (vibeconf-app#1027). main.js supplies the
    //     request (`pollyRelay`) and, once the site says the allowance is
    //     there, `hostedPolly` ({ voices, ... }).
    //   - '' (auto): the machine's own sign-in if it has one, else hosted.
    // Stephen (generative) is the default voice: it sounded best in calls.
    // Generative takes about 0.45s to first audio, against 0.3s for neural.
    this.pollyVoice = config.pollyVoice || 'Stephen';
    this.pollyEngine = config.pollyEngine || 'generative';
    this.pollyRegion = config.pollyRegion || 'us-east-1';
    this.pollySource = config.pollySource || '';
    this.pollyRelay = config.pollyRelay || null; // async ({ text, voice, engine }) => { status, buffer, json }
    this.hostedPolly = null; // set by main.js while the hosted allowance is available
    this._pollyClients = new Map(); // region -> PollyClient
    this._pollyOwnCreds = null; // Promise<boolean>, once per region/source
    // ElevenLabs voice_settings. These were hardcoded (stability 0.5,
    // similarity_boost 0.75) and the other two were never sent at all, so the
    // API's own defaults applied. The defaults here are ElevenLabs' defaults,
    // which keeps every existing bot sounding exactly as it did.
    //
    // `??` and not `||` throughout: 0 is a legal value for stability and style,
    // and false is legal for use_speaker_boost. `||` would silently discard all
    // three, which is the bug this whole block is one line away from.
    this.ttsSpeed = numOr(config.ttsSpeed, 1.0);
    this.ttsStability = numOr(config.ttsStability, 0.5);
    this.ttsSimilarityBoost = numOr(config.ttsSimilarityBoost, 0.75);
    this.ttsStyle = numOr(config.ttsStyle, 0);
    this.ttsSpeakerBoost = config.ttsSpeakerBoost ?? true;
    this._queue = [];
    this._active = false;
    // Small LRU of already-synthesized audio, keyed on text + everything that
    // affects HOW it's rendered (provider/voice/model). The ack phrase pool
    // (preferences-schema.js) is small and fixed, so its handful of strings
    // land here and get reused instead of re-hitting ElevenLabs or paying
    // Windows SAPI's ~0.5-1s PowerShell cold start on every repeat. Ordinary
    // (non-repeating) reply text just never hits again and ages out — no
    // separate "is this an ack" flag needed, and no invalidation logic either:
    // the key already encodes every setting that could make the same text
    // sound different, so a changed voice/provider/model is automatically a
    // cache miss rather than stale audio.
    this._cache = new Map(); // key -> ArrayBuffer
    this._cacheCap = 32;
    this._cacheMaxWords = 10; // acks are a handful of words; real replies aren't
  }

  // Real reply text is essentially never repeated verbatim, so caching it would
  // just spend cache slots on one-off entries that evict actual ack phrases
  // before they can be reused. A word-count cutoff is a cheap proxy for "this
  // is probably a bounded ack/filler phrase, not generated prose".
  _isCacheable(text) {
    return text.trim().split(/\s+/).length <= this._cacheMaxWords;
  }

  _cacheKey(text) {
    const provider = this._resolveProvider();
    return [
      provider,
      this.voiceId,
      this.modelId,
      this.macosVoice,
      this.voiceboxProfileId,
      this.voiceboxEngine,
      this.pollyVoice,
      this.pollyEngine,
      // Every voice_setting belongs here for the reason the comment above the
      // cache gives: the key encodes everything that makes the same text sound
      // different, so changing one is automatically a miss rather than stale
      // audio. Leave them out and turning the speed up mid-call would keep
      // replaying cached acks at the old speed.
      this.ttsSpeed,
      this.ttsStability,
      this.ttsSimilarityBoost,
      this.ttsStyle,
      this.ttsSpeakerBoost,
      text,
    ].join('\0');
  }

  updateConfig(config) {
    if (config.provider) this.provider = config.provider;
    if ('apiKey' in config) this.apiKey = config.apiKey || '';
    if (config.voiceId) this.voiceId = config.voiceId;
    if (config.modelId) this.modelId = config.modelId;
    if (config.macosVoice) this.macosVoice = config.macosVoice;
    if (config.voiceboxUrl) this.voiceboxUrl = config.voiceboxUrl;
    if (config.voiceboxProfileId) this.voiceboxProfileId = config.voiceboxProfileId;
    if (config.voiceboxEngine) this.voiceboxEngine = config.voiceboxEngine;
    if (config.pollyVoice) this.pollyVoice = config.pollyVoice;
    if (config.pollyEngine) this.pollyEngine = config.pollyEngine;
    if (config.pollyRegion) { this.pollyRegion = config.pollyRegion; this._pollyOwnCreds = null; }
    if (config.pollySource !== undefined) { this.pollySource = config.pollySource || ''; this._pollyOwnCreds = null; }
    // `in`, not truthiness: setting stability or style to 0, or speaker boost to
    // false, is a legitimate thing to ask for and the `if (config.x)` style used
    // above would drop exactly those updates.
    if ('ttsSpeed' in config) this.ttsSpeed = numOr(config.ttsSpeed, this.ttsSpeed);
    if ('ttsStability' in config) this.ttsStability = numOr(config.ttsStability, this.ttsStability);
    if ('ttsSimilarityBoost' in config) this.ttsSimilarityBoost = numOr(config.ttsSimilarityBoost, this.ttsSimilarityBoost);
    if ('ttsStyle' in config) this.ttsStyle = numOr(config.ttsStyle, this.ttsStyle);
    if ('ttsSpeakerBoost' in config) this.ttsSpeakerBoost = !!config.ttsSpeakerBoost;
  }

  async synthesize(text) {
    if (!text?.trim()) return null;
    // #383: before the cache key is computed, so a prewarmed ack phrase and the
    // same phrase spoken later hash to the same entry.
    text = applyTtsPronunciationFixes(text);

    const cacheable = this._isCacheable(text);
    // A cache hit skips the queue entirely — no reason to wait behind an
    // in-flight synthesis for audio we already have.
    const key = cacheable ? this._cacheKey(text) : null;
    if (key && this._cache.has(key)) {
      const buf = this._cache.get(key);
      this._cache.delete(key);
      this._cache.set(key, buf); // refresh recency
      return buf;
    }

    // Serialize TTS requests to avoid concurrent API limit
    return new Promise((resolve, reject) => {
      this._queue.push({ text, key, resolve, reject });
      this._processQueue();
    });
  }

  _processQueue() {
    if (this._active || this._queue.length === 0) return;
    this._active = true;
    const { text, key, resolve, reject } = this._queue.shift();

    this._doSynthesize(text)
      .then((buf) => {
        if (buf && key) this._cachePut(key, buf);
        resolve(buf);
      })
      .catch(reject)
      .finally(() => {
        this._active = false;
        this._processQueue();
      });
  }

  _cachePut(key, buf) {
    this._cache.delete(key);
    this._cache.set(key, buf);
    if (this._cache.size > this._cacheCap) {
      this._cache.delete(this._cache.keys().next().value); // evict least-recently-used
    }
  }

  _resolveProvider() {
    if (this.provider !== 'auto') return this.provider;
    // Auto: ElevenLabs if a key is set, else the free hosted Amazon voice when
    // the signed-in account has allowance left, else the OS's built-in voice.
    if (this.apiKey) return 'elevenlabs';
    if (this.hostedPolly && this.pollyRelay) return 'polly';
    if (typeof require !== 'undefined' || typeof process !== 'undefined') return 'macos-say';
    throw new Error('No TTS provider available. Set an ElevenLabs API key or run on macOS/Windows.');
  }

  async _doSynthesize(text) {
    const provider = this._resolveProvider();
    switch (provider) {
      case 'elevenlabs':
        return this._elevenlabs(text);
      // 'macos-say' is the historical id for "the OS's built-in voice" and is
      // what's persisted in existing configs; 'system' is the honest alias.
      case 'macos-say':
      case 'system':
        return this._systemSay(text);
      case 'voicebox':
        return this._voicebox(text);
      case 'polly':
        return this._polly(text);
      default:
        throw new Error(`Unknown TTS provider: ${provider}`);
    }
  }

  // The voice_settings body ElevenLabs is sent. Split out so it can be tested
  // without a network call, and clamped so a bad pref cannot make the bot mute.
  //
  // Ranges are ElevenLabs': the three 0..1 knobs, and speed 0.7..1.2. Speed is
  // the narrow one and the easy mistake — "2" reads like a reasonable ask for
  // double speed and is rejected outright, so it clamps to 1.2 rather than
  // returning no audio.
  voiceSettings() {
    return {
      stability: clamp(this.ttsStability, 0, 1),
      similarity_boost: clamp(this.ttsSimilarityBoost, 0, 1),
      style: clamp(this.ttsStyle, 0, 1),
      use_speaker_boost: !!this.ttsSpeakerBoost,
      speed: clamp(this.ttsSpeed, 0.7, 1.2),
    };
  }

  async _elevenlabs(text) {
    if (!this.apiKey) {
      throw new Error('ElevenLabs API key not configured');
    }

    const url = `https://api.elevenlabs.io/v1/text-to-speech/${this.voiceId}`;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'xi-api-key': this.apiKey,
      },
      body: JSON.stringify({
        text,
        model_id: this.modelId,
        voice_settings: this.voiceSettings(),
      }),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      // Parse ElevenLabs' structured error so callers can react to specific
      // conditions (esp. quota_exceeded) instead of regex-matching a raw string.
      let detail = null;
      try { detail = JSON.parse(errorText)?.detail || null; } catch {}
      const code = detail?.status || detail?.code || null;
      let message = `ElevenLabs API error ${response.status}`;
      if (code === 'quota_exceeded') {
        // Pull the credit numbers out of the message for a clean, actionable note.
        const m = /You have (\d+) credits remaining, while (\d+) credits are required/.exec(detail?.message || '');
        const remaining = m ? Number(m[1]) : null;
        const required = m ? Number(m[2]) : null;
        message = remaining != null
          ? `ElevenLabs quota exhausted — ${remaining} credits left, ${required} needed for this line`
          : `ElevenLabs quota exhausted`;
        const err = new Error(message);
        err.code = 'quota_exceeded';
        err.status = response.status;
        err.quota = { remaining, required };
        throw err;
      }
      const err = new Error(`${message}: ${errorText}`);
      err.code = code || 'http_error';
      err.status = response.status;
      throw err;
    }

    return response.arrayBuffer();
  }

  // Force the OS's built-in voice for a single utterance, regardless of the
  // configured provider. main.js calls this when ElevenLabs fails (e.g. quota
  // exhausted mid-call) so the bot stays audible with a degraded voice rather
  // than going silent. Returns an ArrayBuffer or null. macOS/Windows always
  // have a path; Linux has one only if espeak-ng is installed (it's a
  // Recommends, not a Depends, of the .deb), and throws with install
  // instructions if it isn't.
  async sayFallback(text) {
    if (!text?.trim()) return null;
    // #383: this path bypasses synthesize(), so it needs its own fix-up.
    return this._systemSay(applyTtsPronunciationFixes(text));
  }

  // The OS's out-of-the-box voice: `say` on macOS, SAPI via PowerShell on
  // Windows (#18). Both render to a temp file and hand back the same 16-bit
  // 22.05kHz mono WAV, so everything downstream is platform-blind.
  async _systemSay(text) {
    if (process.platform === 'win32') return this._windowsSapi(text);
    if (process.platform === 'darwin') return this._macosSay(text);
    if (process.platform === 'linux') return this._linuxEspeak(text);
    throw new Error(`No built-in TTS voice on ${process.platform} — set an ElevenLabs API key or run Voicebox`);
  }

  // Resolve espeak-ng (preferred) or espeak once. Returns the binary name or null.
  _linuxTtsBin() {
    if (this._linuxBinCache !== undefined) return this._linuxBinCache;
    const { execFileSync } = require('child_process');
    this._linuxBinCache = null;
    for (const bin of ['espeak-ng', 'espeak']) {
      try { execFileSync('which', [bin], { stdio: 'ignore' }); this._linuxBinCache = bin; break; } catch { /* not found */ }
    }
    return this._linuxBinCache;
  }

  // Linux's equivalent of the `say` / SAPI paths (#21): espeak-ng (or espeak),
  // which renders straight to a 16-bit 22.05kHz mono WAV — the same shape the
  // macOS/Windows paths return, so everything downstream stays platform-blind
  // (no afconvert step needed). Text goes through a temp file, like _windowsSapi,
  // so arbitrary model output can't hit quoting/length limits or be read as args.
  async _linuxEspeak(text) {
    const { execFileSync } = require('child_process');
    const os = require('os');
    const path = require('path');
    const fs = require('fs');

    const bin = this._linuxTtsBin();
    if (!bin) {
      throw new Error('No built-in TTS on Linux — install espeak-ng (e.g. `sudo apt install espeak-ng`), set an ElevenLabs API key, or run Voicebox');
    }

    // pid + random, same reason as _macosSay/_windowsSapi: os.tmpdir() is shared
    // by every bot on the machine, so a timestamp alone collides across profiles.
    const uniq = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const txtPath = path.join(os.tmpdir(), `vibeconf-tts-${uniq}.txt`);
    const wavPath = path.join(os.tmpdir(), `vibeconf-tts-${uniq}.wav`);

    try {
      fs.writeFileSync(txtPath, text, 'utf8');
      // -f: read the utterance from a file; -w: write a WAV (22.05kHz mono 16-bit
      // by default). We deliberately DON'T pass -v: the shared `macosVoice` field
      // defaults to a macOS voice name ('Daniel') on non-Windows platforms, which
      // espeak would reject — unlike `say`/SAPI it errors on an unknown voice
      // rather than substituting. So Linux uses espeak's default voice for now;
      // an espeak voice picker (via `espeak-ng --voices`) is the follow-up.
      const args = ['-f', txtPath, '-w', wavPath];
      try {
        execFileSync(bin, args, { timeout: 20000, stdio: ['ignore', 'ignore', 'pipe'] });
      } catch (err) {
        const detail = String(err.stderr || '').trim().split('\n')[0] || err.message;
        throw new Error(`Linux TTS (${bin}) failed: ${detail}`);
      }

      if (!fs.existsSync(wavPath)) throw new Error('Linux TTS wrote no audio file');
      const buffer = fs.readFileSync(wavPath);
      if (!buffer.length) throw new Error('Linux TTS produced an empty WAV');
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    } finally {
      try { fs.unlinkSync(txtPath); } catch { /* noop */ }
      try { fs.unlinkSync(wavPath); } catch { /* noop */ }
    }
  }

  async _macosSay(text) {
    // Use macOS `say` command to generate audio, then convert to WAV
    const { execFileSync } = require('child_process');
    const os = require('os');
    const path = require('path');
    const fs = require('fs');

    const tmpDir = os.tmpdir();
    // Unique per PROCESS + call: os.tmpdir() is shared across every bot instance
    // on the machine, so a name from Date.now() alone collides when two bots
    // synthesize in the same millisecond (multi-profile #282/#301). Colliding
    // processes then stomp each other's temp files mid-afconvert → "Command
    // failed" / ENOENT. pid + random makes the path unique across processes and
    // within a process.
    const uniq = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const aiffPath = path.join(tmpDir, `vibeconf-tts-${uniq}.aiff`);
    const wavPath = aiffPath.replace('.aiff', '.wav');
    const txtPath = aiffPath.replace('.aiff', '.txt');

    try {
      // Generate speech as AIFF. No shell: the voice name is a stored
      // preference and the text is model output, and neither may ever be parsed
      // as a command. The text goes through a file (like the Windows and Linux
      // paths) so a leading dash cannot be read as an option either.
      fs.writeFileSync(txtPath, text, 'utf8');
      const voiceArgs = this.macosVoice ? ['-v', String(this.macosVoice)] : [];
      execFileSync('say', [...voiceArgs, '-o', aiffPath, '-f', txtPath], { timeout: 15000 });

      // Convert AIFF to WAV (Web Audio API decodes WAV reliably)
      execFileSync('afconvert', ['-f', 'WAVE', '-d', 'LEI16@22050', aiffPath, wavPath], { timeout: 5000 });

      // Read WAV as ArrayBuffer
      const buffer = fs.readFileSync(wavPath);
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    } finally {
      // Clean up temp files
      try { fs.unlinkSync(txtPath); } catch {}
      try { fs.unlinkSync(aiffPath); } catch {}
      try { fs.unlinkSync(wavPath); } catch {}
    }
  }

  // Windows' equivalent of the `say` path (#18): SAPI 5 through PowerShell's
  // System.Speech, which is present on every Windows install with nothing to
  // download. Renders straight to a 16-bit 22.05kHz mono WAV — the same shape
  // _macosSay returns after afconvert — so callers can't tell the two apart.
  //
  // The utterance goes through a temp .txt rather than the command line: it's
  // arbitrary model output, and a file means no quoting rules, no length cap,
  // and nothing that could be read as script. See system-voices.js.
  async _windowsSapi(text) {
    const { execFileSync } = require('child_process');
    const os = require('os');
    const path = require('path');
    const fs = require('fs');
    const { sapiRenderScript, powerShellArgs } = require('./system-voices.js');

    // pid + random, for the same reason as _macosSay: os.tmpdir() is shared by
    // every bot on the machine, so a timestamp alone collides across profiles.
    const uniq = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const txtPath = path.join(os.tmpdir(), `vibeconf-tts-${uniq}.txt`);
    const wavPath = path.join(os.tmpdir(), `vibeconf-tts-${uniq}.wav`);

    try {
      fs.writeFileSync(txtPath, text, 'utf8');
      const script = sapiRenderScript({
        textPath: txtPath,
        wavPath,
        voice: this.macosVoice, // stored key is historical; it holds the SAPI name here
      });
      // PowerShell's cold start is ~0.5-1s on top of synthesis, so this gets a
      // longer leash than `say`'s 15s.
      try {
        execFileSync('powershell.exe', powerShellArgs(script), { timeout: 20000, stdio: ['ignore', 'ignore', 'pipe'] });
      } catch (err) {
        // execFileSync's own message is just "Command failed"; PowerShell's is
        // on stderr, and it's the only thing that says WHICH part broke.
        const detail = String(err.stderr || '').trim().split('\n')[0] || err.message;
        throw new Error(`Windows SAPI synthesis failed: ${detail}`);
      }

      if (!fs.existsSync(wavPath)) throw new Error('Windows SAPI wrote no audio file');
      const buffer = fs.readFileSync(wavPath);
      if (!buffer.length) throw new Error('Windows SAPI produced an empty WAV');
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    } finally {
      try { fs.unlinkSync(txtPath); } catch {}
      try { fs.unlinkSync(wavPath); } catch {}
    }
  }

  // Amazon Polly. One SynthesizeSpeech call per chunk, mp3 back (the same
  // format ElevenLabs returns, so playback needs nothing new). The SDK is
  // required lazily: a bot that never picks Polly never loads it.
  async _polly(text) {
    if (await this.pollyMode() === 'hosted') return this._pollyHosted(text);
    const client = this._pollyClient();
    const { SynthesizeSpeechCommand } = require('@aws-sdk/client-polly');
    try {
      const res = await client.send(new SynthesizeSpeechCommand({
        Text: text,
        VoiceId: this.pollyVoice,
        Engine: this.pollyEngine,
        OutputFormat: 'mp3',
      }), { abortSignal: AbortSignal.timeout(20000) });
      const bytes = await res.AudioStream.transformToByteArray();
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    } catch (err) {
      // Auto mode, and the machine's sign-in just lapsed (an expired `aws
      // login`): carry on through the hosted voice rather than fall silent.
      if (!this.pollySource && isPollyCredentialError(err) && this.hostedPolly && this.pollyRelay) {
        this._pollyOwnCreds = Promise.resolve(false);
        return this._pollyHosted(text);
      }
      throw new Error(pollyErrorMessage(err, this));
    }
  }

  _pollyClient() {
    let client = this._pollyClients.get(this.pollyRegion);
    if (!client) {
      const { PollyClient } = require('@aws-sdk/client-polly');
      client = new PollyClient({ region: this.pollyRegion });
      this._pollyClients.set(this.pollyRegion, client);
    }
    return client;
  }

  // Which way Polly is reached right now: 'aws' (this machine's own sign-in)
  // or 'hosted' (openmeetings.ai). Auto asks the SDK once whether it can find
  // credentials, and remembers; on a machine with no AWS at all that costs
  // about a second, once.
  async pollyMode() {
    if (this.pollySource === 'aws') return 'aws';
    const hosted = !!(this.hostedPolly && this.pollyRelay);
    if (this.pollySource === 'hosted') return 'hosted';
    if (!hosted) return 'aws'; // nothing else to try: let AWS say what is missing
    if (!this._pollyOwnCreds) {
      const client = this._pollyClient();
      this._pollyOwnCreds = (async () => {
        try {
          const probe = client.config?.credentials;
          if (typeof probe !== 'function') return false;
          const creds = await Promise.race([
            probe(),
            new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 4000)),
          ]);
          return !!creds?.accessKeyId;
        } catch {
          return false;
        }
      })();
    }
    return (await this._pollyOwnCreds) ? 'aws' : 'hosted';
  }

  // Through openmeetings.ai: same mp3, but the account's allowance pays and
  // the site holds the AWS credentials. Only generative and neural are
  // offered there; anything else asks for generative.
  async _pollyHosted(text) {
    if (!this.pollyRelay) throw new Error(hostedPollyMessage({ status: 401 }));
    const engine = this.pollyEngine === 'neural' ? 'neural' : 'generative';
    let r = await this.pollyRelay({ text, voice: this.pollyVoice, engine });
    // Chromium cancels requests in flight whenever a network interface
    // changes (Wi-Fi roaming, a VPN or Tailscale reconnecting, a rotated IPv6
    // address), and macOS does that often. One quick retry keeps the bot's
    // voice instead of switching it to the built-in one for that line.
    // Not on a timeout: 20s has passed already, and a second wait is worse
    // than the fallback.
    if (r?.status === 0 && isTransientNetError(r.error)) {
      await new Promise((res) => setTimeout(res, 300));
      r = await this.pollyRelay({ text, voice: this.pollyVoice, engine });
    }
    if (r?.status === 200 && r.buffer) return r.buffer;
    // Out of allowance or signed out: stop auto choosing Polly until main.js
    // hears otherwise from the site, so the next line goes straight to the
    // built-in voice instead of failing first.
    if (r?.status === 401 || r?.status === 402) this.hostedPolly = null;
    throw new Error(hostedPollyMessage(r));
  }

  // Voicebox (voicebox.sh) — local TTS server. Generation is async: POST /generate
  // kicks off a job, we poll /generate/{id}/status until it completes, then fetch
  // the finished WAV from /audio/{id}. No streaming endpoint exists yet (Voicebox's
  // own docs list it as "Coming Soon"), so this mirrors the whole-buffer contract
  // of _elevenlabs/_macosSay rather than attempting partial playback.
  async _voicebox(text) {
    if (!this.voiceboxProfileId) {
      throw new Error('Voicebox profile not configured');
    }

    const genRes = await fetch(`${this.voiceboxUrl}/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        profile_id: this.voiceboxProfileId,
        engine: this.voiceboxEngine,
        text,
      }),
    });
    if (!genRes.ok) {
      throw new Error(`Voicebox generate error ${genRes.status}: ${await genRes.text().catch(() => '')}`);
    }
    const { id, status: initialStatus, error: initialError } = await genRes.json();
    if (initialStatus === 'failed' || initialError) {
      throw new Error(`Voicebox generation failed: ${initialError}`);
    }

    // Poll for completion. The status endpoint returns an SSE-framed single event
    // ("data: {...}") rather than a plain JSON body.
    const deadline = Date.now() + 20000;
    let completed = false;
    while (Date.now() < deadline) {
      const raw = await fetch(`${this.voiceboxUrl}/generate/${id}/status`).then((r) => r.text());
      let data;
      try {
        data = JSON.parse(raw.replace(/^data:\s*/, ''));
      } catch {
        data = null;
      }
      if (data?.status === 'completed') {
        completed = true;
        break;
      }
      if (data?.status === 'failed') {
        throw new Error(`Voicebox generation failed: ${data.error}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    if (!completed) {
      throw new Error('Voicebox generation timed out');
    }

    const audioRes = await fetch(`${this.voiceboxUrl}/audio/${id}`);
    if (!audioRes.ok) {
      throw new Error(`Voicebox audio fetch error ${audioRes.status}`);
    }
    return audioRes.arrayBuffer();
  }
}

// Make available to service worker and other extension contexts
if (typeof globalThis !== 'undefined') {
  globalThis.TTSProvider = TTSProvider;
  globalThis.applyTtsPronunciationFixes = applyTtsPronunciationFixes; // for tests (#383)
  globalThis.pollyErrorMessage = pollyErrorMessage; // for tests
  globalThis.hostedPollyMessage = hostedPollyMessage; // for tests
}
