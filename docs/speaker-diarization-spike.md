# Spike: telling voices apart on one stream (several people, one laptop)

Exploration for #839 (speaker attribution, several people at one laptop) and
#1002 (an "in the room" version). Related: #945 (talk to your bot with no call),
#257 (Meet's "Merged audio" tile), #850 (caption sources).

**Status:** experimental, **off by default**. Turn it on with the
`voiceLabels` preference ("Tell voices apart (experimental)"). The PR adds:
- a pure clustering module and a voice hook in `AudioTranscription`
- an on-device speaker model that runs on the same scaffolding as Whistle
  (now shared, in `on-device-model.js`)
- the wiring in `main.js`, behind that preference
- a bench script and this write-up

## The question: does this need the call-less version?

**No. They are separate layers, and diarization fits into the one we already have.**

Since #850, how the bot *hears* (a `CaptionSource`) is separate from the *call*
(a `CallProvider`). `AudioTranscription` already takes any audio stream, cuts
it into speech segments (`SpeechGate`), transcribes them on-device (Whistle) and
names the speaker with `attribute(stream)`. Today that naming only works on 1:1
calls, because a stream is never a person.

Diarization is one more step on each segment: compute a voiceprint and match it
to the voices heard so far. It doesn't care where the stream comes from:

```
  where the audio comes from              hearing (unchanged shape)                      downstream (unchanged)
  ────────────────────────────           ───────────────────────────────────           ──────────────────────
  Meet/Zoom tapped remote stream ─┐
  Meet "Merged audio" tile (#257)─┼─▶ SpeechGate ─▶ Whistle STT ──────────┐
  the laptop's own mic (#945) ────┘                └─▶ voiceprint ─▶ SpeakerTracker ─┴─▶ turn { speaker, text } ─▶ wait_for_speech,
                                                                                            urgency, barge-in
```

The call-less provider matters for a different reason: it is the setting where
diarization is **mandatory** (one mic, no UI signal at all) and where **echo**
becomes our problem. With a calling app, the app cancels the bot's voice for us.

## Three ways to put several people around one laptop

| | How | Echo | Needs |
|---|---|---|---|
| **A. The laptop is in a Meet** | People join a Meet from the laptop; the bot joins that Meet like any other. The laptop is one tile, one voice stream. | Handled by the laptop's browser (Meet's echo cancellation) | `listenSource: 'audio'` plus voice labelling. **No new provider.** |
| **B. Call-less local session** (#945, #1002) | A "local room" provider: the laptop mic in, the bot's voice out of the laptop speaker. No URL, no sign-in, no admit step. | **Ours to solve.** Chromium cancels echo for `getUserMedia({echoCancellation: true})` only against audio played *in the same renderer*, so the bot's TTS has to play from the same page that captures the mic. Self-voice gating as a backstop (we know when we're speaking). | New provider, mic capture onto `STT_AUDIO_CHANNEL`, echo handling, a stand-in for chat |
| **C. Realtime voice only** (#654) | The OpenAI realtime model hears the mic directly | Same as B | Has no speaker identity at all; out of scope here |

**Recommendation:** build A first as the demo. It exercises the full
diarization path with nothing new on the call side, and Meet handles echo. Then
B reuses the same hearing stack and only adds the provider and echo handling. In
A, Meet's captions would name everyone after the laptop's account, so
`listenSource: 'audio'` is required for that bot.

A useful side effect for every group call: if the voice tracker is **per
session, not per stream**, voice labels survive Meet/Zoom's slot swapping,
which is the gap #839's comment describes ("a new stream lighting up is not by
itself a new person").

## What the PR adds

- `packages/calls/hearing/speaker-tracker.js`: online clustering. Each voice
  keeps a running-mean centroid; a segment joins the closest voice above a
  cosine threshold, or starts a new one. Short segments (< 1.5 s) can join but
  never start a voice, the usual guard against one person splitting into five.
  `enroll(name, embedding)` and `rename(id, name)` turn "Speaker 2" into a name.
  Pure, with no model, tested with synthetic vectors.
- `AudioTranscription` accepts an optional `voices: { name(stream, audio) }`.
  It runs beside transcription on **settled** segments only (not partials) and
  replaces the stream's name for that turn. A failure or a null answer leaves
  the stream's name. Default is off, so behaviour is unchanged.
- `scripts/diarize-bench.mjs`: builds a conversation from single-voice clips,
  cuts it with the real `SpeechGate`, embeds each segment with sherpa-onnx
  models, labels with `SpeakerTracker`, and scores against ground truth. Can
  also compare against sherpa's offline pyannote pipeline on a real recording.

## How the model runs: the same way as Whistle

There is one way to run a model on the machine, now in
`electron-app/on-device-model.js`, and both Whistle and the speaker model use
it:

1. **Pinned files, downloaded on first use.** Every file has an immutable URL
   and a SHA-256, and goes into `userData`. Nothing is bundled.
2. **One worker thread, in WASM.** No native add-on, so nothing extra to sign
   or notarize, and it's the same on Mac, Windows and Linux.
3. **A tiny message protocol** between main and the worker (`ready`, `fatal`,
   `result`, `error`).

`stt-whistle.js` now holds only what is Whistle's: its pins, its worker body
and `transcribe()`. Its cache folder id is unchanged (`afc39025fd814ca4`, which
a test pins), so existing installs don't download again. Pulling this out also
fixed a race: a worker that failed to load could exit after a retry had started
its successor, and wipe the new worker's state.

`electron-app/speaker-embed.js` is the speaker model on the same scaffolding.
The runtime inside its worker is different, though, because **Whistle's engine
can't run a speaker model**:
- **It only loads Needle3 and Whistle weights.** Cactus's `needle.wasm` takes
  those two `.cact` files and nothing else. Its `_needle_embed` call is a *text*
  embedding (for search), not a voiceprint.
- **Cactus's speaker models are built for its older engine.** Cactus does
  publish converted `wespeaker-voxceleb-resnet34-LM` and pyannote
  `segmentation-3.0` models, but in the format of that older native engine,
  not as `.cact` files.

So the worker runs **ONNX Runtime's WASM build** (`onnxruntime-web`, MIT,
pinned on jsDelivr) with **TitaNet-small** (pinned on Hugging Face). The model
reads log-mel features, and `packages/calls/hearing/fbank.js` computes them
exactly as sherpa-onnx does. `diarize-bench.mjs --check` confirms the voiceprints
match sherpa's native ones (worst cosine 1.0000). If Cactus ever ships speaker
models for the needle engine, only `speaker-embed.js`'s pins and worker body
change.

The total first-use download is about 55 MB: the 15 MB runtime plus the 40 MB model.

## Bench results (M-series laptop, one thread)

The model comparison used [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)'s
native Node bindings (Apache-2.0), which ship an embedding extractor and an
offline pyannote-based diarizer. Only the bench uses them, as a reference. The
app runs the chosen model on its own engine (the row marked ↳).

**Clean turns** (6 people, 25 turns of ~3 s, 0.9 s between turns; voices are
AWS Polly samples, two people each heard through two Polly engines):

| model | embed time per segment | best threshold | accuracy | voices found |
|---|---|---|---|---|
| NeMo TitaNet-small (192-d, 40 MB) | **~36 ms** | 0.6 | 97% | 7 for 6 |
| ↳ same model, **the app's engine** (ONNX Runtime WASM) | ~90 ms | 0.6 | 97% | 7 for 6 |
| 3D-Speaker ERes2Net (512-d, 40 MB) | ~135 ms | 0.5 | 97% | **6 for 6** |
| WeSpeaker ResNet34 (256-d, 27 MB) | ~180 ms | 0.6 | 97% | 7 for 6 |

**Real recording** (sherpa's 57 s, 4-speaker Mandarin test file; reference =
sherpa's offline pyannote pipeline): online labelling agreed with the offline
reference on 89% of segments and found 4 voices at threshold 0.4 (TitaNet).
The offline pipeline itself ran the whole minute in ~5 s, about 12× faster than
realtime.

**Fast turns** (0.35 s between speakers): **this is where it breaks.**
`SpeechGate` bridges gaps under 0.6 s so that one person's sentence stays in one
segment, so *every* segment held two or more speakers, and accuracy dropped to
63–88%. Real conversation has plenty of sub-0.6 s handoffs.

### Read with care

- Polly voices are studio-clean and very distinct. A real table means a far
  mic, room echo, people talking over each other, and similar voices. Expect
  noticeably worse numbers. The real-recording check is one short file.
- Thresholds are per model and will need tuning on real room audio.

## Live test, 2026-12-17

The spike build joined a Meet listen-only, with a podcast playing into the
laptop mic as the "other people around the laptop". Everything arrived as one
audio stream. It told the podcast voices apart from Stan's (4 voices), with
labels ready 0.2 to 0.6 s after each turn ended. It also showed four problems,
all fixed on this branch:

1. **Lost speech.** About 20 s of short, choppy speech ("Check. Check.") never
   reached transcription. The speech gate's 40% speech-ratio rule counted its
   padding, so short bursts with gaps fell under it, silently. The ratio is now
   taken over the speech itself (with a 0.4 s minimum of speech, so clicks are
   still rejected), and a dropped segment is logged.
2. **Two names for one person.** A turn too short to start a voice fell back
   to the Meet tile's name ("Stan James"), and his next turn became "Speaker
   1". With the model loaded, a turn it can't place is now "Someone".
3. **Turns closed late.** The transcript closed a turn when the same speaker
   next talked, which with one speaker per voice can be never. Our
   transcription now marks a settled turn `final`, and the transcript closes it
   at once. Page captions don't send the flag and behave as before.
4. **Quick handoffs in one turn.** Podcast hosts hand off with pauses under
   0.6 s, so one 22 s segment carried several voices under one label. The gate
   now records pauses (160 ms or more) inside a segment. While the segment is
   open, the voice in up to 4 s before a pause is compared with the 1.5 to 4 s
   after it, and a mismatch splits the segment there into two turns. On four
   Polly voices with 0.3 s and 0.15 s handoffs: 4 mixed turns became 8, about
   one per speaker, most labelled right. A cut can still land a pause late, so
   a turn may open with the previous speaker's last words. It runs only while a
   segment is open; a handoff in the last 1.5 s of a segment isn't caught.

## What's left, in order

1. **Speaker changes inside a segment: better cuts.** The pause-based split
   above is a first pass. Next: score every pause in the window and cut at the
   worst match rather than the first, or run pyannote segmentation-3.0 on
   rolling 5 to 10 s windows (fast enough, see above), the more standard way.
2. **A real-room recording** (#1002's "done when"): 3+ people at a table,
   recorded through a laptop mic, hand-labelled. Re-run the bench on it.
3. **"Who is speaking right now."** Labels arrive when a segment settles, which
   is fine for the transcript but late for barge-in and floor tracking (#53,
   #858). Embedding the first ~1.5 s of an open segment gives an early label.
4. **Naming.** Anonymous "Speaker 2" is fine for turn-taking but not for
   conversation. Options: an enrollment round the agent runs ("let's go around,
   say your name"), and an MCP tool so the agent can say "Speaker 2 is Dana"
   (`rename`). The roster gives no names in the one-laptop case.
5. **Shipping the engine.** Done, on the Whistle scaffolding (see above).
   It loads and runs from inside an asar. Still to do: **check TitaNet-small's
   licence** before it ships, and run it in a signed release build.
6. **The call-less provider (B)** once A works: mic capture, TTS in the same
   renderer for echo cancellation, a self-voice gate, and the chat stand-in
   from #945.

Cloud STT services that diarize live streams are the other route: less to ship,
but audio leaves the machine and it costs money per minute. Not benchmarked here.

## How it is wired into the app

With `voiceLabels` on:
1. **Hearing moves onto our own transcription.** `resolveListenSource` sends
   `listenSource: 'auto'` to the call audio, because platform captions can't
   be labelled by voice. An explicit `'platform'` still wins, and the log says
   voice labels are off for that call.
2. **One speaker model for the app, one tracker per call.** On entering a call,
   `applyListenSource` gives `AudioTranscription` a `voiceNamer`: the app's one
   speaker model plus a fresh `SpeakerTracker`. Re-entering the same room, say
   after a reconnect, keeps the tracker. A new call starts empty, and nothing
   about anyone's voice is stored.
3. **One label per turn, decided before its first words go out.** The
   transcript downstream tracks turns by speaker. The first live test
   (2026-12-17) labelled turns only when they finished, so the live partial
   text had already gone out as "Caller". The relabelled turn then left a
   phantom "Caller" turn behind. Now each turn is named from its first 2 s (or
   at its end, if it's shorter), and the label never changes. A turn's first
   words wait for that, so they show up about half a second later than without
   voice labels.
4. **Nothing waits on the download.** The model downloads in the background on
   the first call. Until it's loaded, turns go out under the stream's usual
   name. After that, each settled turn is named "Speaker 1", "Speaker 2" and so
   on, and the session log notes each new voice (`[voices] new voice ...`).

**Checked end to end in Electron's runtime.** I fed a four-voice conversation
through the real `AudioTranscription`, Whistle and the speaker model. All 9
turns were labelled correctly, with 4 voices for 4 people. That covers
everything except the page's audio tap and `main.js` itself.

**Not yet tried in a live call.** The demo for that is route A above: a few
people around one laptop that has joined a Meet, with a bot in the same Meet
that has `voiceLabels` on.

## Reproducing the bench

```sh
mkdir diar && cd diar && npm init -y && npm i sherpa-onnx-node
R=https://github.com/k2-fsa/sherpa-onnx/releases/download
curl -LO $R/speaker-recongition-models/nemo_en_titanet_small.onnx
curl -LO $R/speaker-segmentation-models/0-four-speakers-zh.wav
curl -L $R/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2 | tar xj
for f in <clips>.mp3; do ffmpeg -i "$f" -ac 1 -ar 16000 -f f32le "$(basename "$f" .mp3).f32"; done
ffmpeg -i 0-four-speakers-zh.wav -ac 1 -ar 16000 -f f32le four.f32
node <repo>/scripts/diarize-bench.mjs --dir . --clips a.f32,b.f32,... --models nemo_en_titanet_small.onnx
node <repo>/scripts/diarize-bench.mjs --dir . --real four.f32 --models nemo_en_titanet_small.onnx
```

(The release tag really is spelled `speaker-recongition-models`.)
