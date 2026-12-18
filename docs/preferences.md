# Preferences

Every persisted setting the bot exposes to agents lives in `electron-app/preferences-schema.js`. Anything not in that schema (auth cookies, API keys) is invisible to the agent even though it lives in the same `config.json`.

## How to read or change them

| From | How |
|---|---|
| **Panel UI** | Open the app's panel window → cog icon (top right) → Settings. Most user-facing prefs have a labeled input. |
| **Claude / Codex / MCP** | `list_preferences` returns all keys with current values, defaults, types, and descriptions. `set_preference({key, value})` writes one. |
| **Config file** | `--config=<path.json>` at launch, or hand-edit `config.json`. The only route that works with no screen — see [Headless setup](#headless-setup-no-screen). |

The schema is authoritative. This page covers the preferences people change most; `list_preferences` shows all of them with their current values. If the two diverge, the schema wins.

## Headless setup (no screen)

On a box with no display — a Muse VM, an AWS instance, anything an agent sets up
by itself — the other two routes don't exist. App Settings is a window, and
`set_preference` needs a running MCP server, so it can only change a bot that is
already up. Neither can configure anything *before* first launch.

### `--config=<path.json>`

```bash
cat > /tmp/bot.json <<'EOF'
{
  "botName": "Nova",
  "ttsApiKey": "sk-...",
  "ttsProvider": "elevenlabs",
  "remoteLogging": true
}
EOF

"/Applications/Open Meetings.app/Contents/MacOS/Open Meetings" --config=/tmp/bot.json
```

Applied before anything reads a preference, validated against the same schema
`set_preference` uses, and each key routed to the app-level or per-profile file
by itself — you don't need to know which is which.

**It is fatal on a bad file, on purpose.** One unknown key, one out-of-range
value, one JSON syntax error and *nothing* is applied and the app exits
non-zero, naming every problem. A partly-applied config on an unattended box is
the worst case available: it runs, it looks healthy, and it matches no file
anyone can inspect. A near-miss key is told what it probably meant, so
`ttsAPIKey` says `did you mean 'ttsApiKey'?` rather than silently doing nothing.

**API keys work here and nowhere else.** `ttsApiKey` and `realtimeApiKey` are
absent from the schema by design, so no agent can reach them through
`set_preference` — which is why a headless box with a perfectly good key kept
speaking through espeak. `--config=` is an operator channel, not the agent-facing
one, so it may set them. Key *names* are logged to confirm the file took effect;
values never are.

A credential or a trust decision is refused with its reason: `vcSessionToken`,
`dangerousMode` and the app's own bookkeeping cannot be set from a file.

### Editing `config.json` by hand

| Scope | Path |
|---|---|
| App-level (API keys, login, update channel) | `<userData>/config.json` |
| A profile's own settings | `<userData>/profiles/<name>/agent/config.json` |

where `<userData>` is `~/Library/Application Support/Open Meetings` on macOS
and `~/.config/Open Meetings` on Linux. Older profiles may still have a loose
`profiles/<name>/config.json`; it is migrated into `agent/` on next launch and
left in place as a safety net.

Two sharp edges make `--config=` the better route where you have the choice:

- **A profile's store is cached in memory.** Edit that file while the app is
  running and the change is invisible until restart — and the app's next write
  persists its cached copy over the top, silently discarding your edit. Stop the
  app first. (The app-level file is re-read per access, so edits to it *do* take
  effect live.)
- **Nothing validates a hand-written file.** A typo'd key or a string where a
  number belongs is accepted and behaves exactly like an unset default, with
  nothing ever saying so.


## Reference

### Acknowledgment ("got it") behavior

When a human finishes speaking and the bot is thinking, it can optionally play a short ack before its real response so the user knows it heard them. The thresholds and phrases are tunable.

| Key | Type | Default | What |
|---|---|---|---|
| `ackShortMin` | number | 20 | Word count below which the bot skips the ack entirely (the thinking emoji is enough feedback for very short prompts). |
| `ackLongMin` | number | 50 | Word count at or above which the bot uses a longer "let me think" ack instead of a short "got it." |
| `ackShortPhrases` | string[] | `Mm-hmm.`, `Okay.`, `Got it.`, `Right.`, `Yeah.`, `Sure.`, `Mhm.`, `Cool.`, `Gotcha.`, `Right, right.`, etc. | Phrases the bot picks from at random when the prompt is between `ackShortMin` and `ackLongMin` words. |
| `ackLongPhrases` | string[] | `Let me think about that.`, `Give me a moment.`, `Hmm, good question.`, `Let me chew on that.`, etc. | Phrases the bot picks from at random when the prompt is ≥ `ackLongMin` words. |

Tuning: ask the bot ("add 'sure thing' to your short acks") or `set_preference` directly.

### Bot identity

| Key | Type | Default | Restart? | What |
|---|---|---|---|---|
| `botName` | string | `Unnamed bot` | ✓ | Display name in Meet. Takes effect on the next call. |
| `ttsVoiceId` | string | `''` | — | ElevenLabs voice ID. Empty = the hosted voice when signed in to openmeetings.ai, otherwise the built-in OS voice. Prefer `list_voices` / `set_voice` over editing this. |

### Voice engine

Which engine speaks is normally chosen for you: the hosted voice when signed in, ElevenLabs when a key is set, otherwise the OS voice. `set_voice` switches engine as a side effect of picking a voice, so prefer it to setting these by hand.

| Key | Type | Default | What |
|---|---|---|---|
| `ttsProvider` | string | `''` | `''` (automatic), `elevenlabs`, `macos-say`, `voicebox` or `polly`. |
| `voiceboxProfileId` | string | `''` | The local Voicebox profile to speak with, used when `ttsProvider` is `voicebox`. |
| `voiceboxEngine` | string | `''` | The engine that renders that profile, for example `kokoro`. A profile id without its engine will not speak. |

For a local, open-source voice: run Voicebox on this machine, then ask the bot to "change your voice" (or call `list_voices` and `set_voice`); its Voicebox profiles appear in the list.

### Avatar

| Key | Type | Default | What |
|---|---|---|---|
| `avatarBackgroundSvg` | string | `''` | SVG source rendered behind the avatar emoji. Empty = default animated gradient. The SVG can reference external `<image href='file:///…' / 'https://…'>` — the app inlines those into data URIs server-side, so no manual base64. SVG/CSS animations don't tick (rasterized once); the emoji's bounce provides motion. Use for backgrounds, nameplates, debug overlays. Max 1,000,000 chars. |

Avatar emoji overrides (`idle` / `listening` / `yielding`) are *not* persistent preferences — they're per-call via the `set_avatar_emoji` MCP tool.

### Networking

| Key | Type | Default | Restart? | What |
|---|---|---|---|---|
| `websiteUrl` | string | `''` (uses `https://openmeetings.ai`) | ✓ | Override the website host for auth / sync / room URLs, for example to point at your own backend. Must be a full `http://` or `https://` URL with no trailing slash. |
| `syncBaseUrl` | string | `''` | ✓ | **Legacy.** Same purpose as `websiteUrl`, kept as fallback for older configs. Prefer `websiteUrl`. |

### Conversation timing knobs

Live-tunable thresholds that shape the bot's conversational rhythm. All read on every consultation, so `set_preference` takes effect immediately — no app restart. Per-profile, so different bot personas can carry different feels (a snappy interviewer vs. a patient note-taker).

| Key | Type | Default | What |
|---|---|---|---|
| `bargeInGraceMs` | number | `1500` | How long the bot waits after detecting a human interruption before actually stopping its TTS. **Only read when `bargeInUrgencyScaling` is off** — and it defaults to ON, so out of the box this value is inert and the live grace comes from the min/max pair below. |
| `bargeInUrgencyScaling` | boolean | `true` | Scale the barge-in grace by the utterance's self-scored urgency instead of using the fixed `bargeInGraceMs`. On by default. |
| `bargeInGraceMinMs` | number | `900` | Grace for a zero-urgency (filler) utterance — the bot cedes the floor fastest here. |
| `bargeInGraceMaxMs` | number | `2400` | Grace for a max-urgency utterance. |
| `bargeInBotRandomMinMs` | number | `0` | When two bots try to speak simultaneously, each waits a random delay in `[min, max]` before committing — prevents lockstep collision. Floor of that range. |
| `bargeInBotRandomMaxMs` | number | `3000` | Ceiling of the bot-vs-bot random-delay range. |
| `bargeInStashMaxAgeMs` | number | `45000` | When the bot yields mid-thought to a human, its queued speech is stashed. On the next silence gap, if the stash is younger than this, the bot auto-replays it (skipping a slow-model round-trip). Older than this, the stash is discarded and the slow model regenerates fresh. |
| `captionDropoutGraceMs` | number | `2000` | Reserved for caption-dropout detection; not currently wired into logic. |
| `defaultSilenceSeconds` | number | `1.4` | Default silence threshold for `wait_for_speech` if the agent doesn't pass one. Higher = bot patiently lets users compose longer thoughts; lower = snappier. |
| `defaultMaxWaitForSpeechSec` | number | `55` | Maximum seconds `wait_for_speech` long-polls before returning empty. Default just under typical HTTP timeouts. Raise only if you have a reason. |
| `speakingDetectionMode` | string | `meter` | Which per-participant speaking signal the speaker tracker takes its verdict from: `meter` (read Meet's mic meter as a level, which flips on the first sample after someone starts or stops), `mutation` (count tile mutations, 3 in 1200ms, which lands 300 to 600ms late), or `either` (whichever fires first). Both signals always run and always log, so this only picks the verdict. A meter that hasn't been found or hasn't moved yet reports nothing and falls back to mutation counting. The default moved from `mutation` to `meter` after measuring both on labelled turns (#422): the meter reports the end of a turn far sooner. |

**How the scaled grace works:** `ms = min + urgency × (max − min)`, linear, with unscored utterances treated as `0.5`. With the defaults above that gives:

| urgency | grace | rides out (of 850 measured overlaps, #422) |
|---|---|---|
| 0.0 — filler | 900ms | 87.7% |
| 0.4 — a normal answer | **1500ms** | 95.8% |
| 1.0 — house on fire | 2400ms | 98.5% |

Overlap durations in real conversation run p50 400ms, p90 1100ms, p99 2680ms — so most overlap is backchannel, and the grace exists to ride that out without outlasting someone who genuinely wants the floor. The previous `4000ms` ceiling cleared over 99% of *all* overlap, meaning a high-urgency utterance effectively never yielded.

**A/B testing different feels.** Set up two profiles with different values, switch with `--profile=<name>`, talk to each. Saved per-profile so swaps are durable.

**Live tuning during a call.** Ask the bot directly: *"set bargeInGraceMs to 500 for this session."* The slow model will call `set_preference` and the next barge-in evaluation uses the new value.

## Adding a new preference

In `electron-app/preferences-schema.js`:

```js
const PREFERENCES = {
  // …
  myNewPref: {
    type: 'number',           // 'number' | 'string' | 'boolean' | 'string[]'
    default: 42,
    min: 0,                   // optional, type-specific
    max: 100,
    description: 'What this knob does, including units and edge cases.',
    requiresRestart: true,    // optional — set if the app reads it only at startup
  },
};
```

Then read it via `store.get('myNewPref') ?? PREFERENCES.myNewPref.default` at the call site. The MCP server's `list_preferences` and `set_preference` automatically pick it up.

For secrets, intentionally do *not* add them to this schema — they live in the same `config.json` but stay invisible to agents.
