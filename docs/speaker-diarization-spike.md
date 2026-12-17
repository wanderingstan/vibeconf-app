# Spike: telling voices apart on one stream (several people, one laptop)

Exploration for #839 (speaker attribution, several people at one laptop) and
#1002 (an "in the room" version). Related: #945 (talk to your bot with no call),
#257 (Meet's "Merged audio" tile), #850 (caption sources).

**Status:** exploratory. Nothing here is wired into the app yet. The PR adds
a pure clustering module, an optional hook in `AudioTranscription`, a bench
script and this write-up.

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

## Bench results (M-series laptop, one thread)

Engine: [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) Node bindings
(Apache-2.0), which ship a `SpeakerEmbeddingExtractor` and an offline
pyannote-based diarizer. Three embedding models tried.

**Clean turns** (6 people, 25 turns of ~3 s, 0.9 s between turns; voices are
AWS Polly samples, two people each heard through two Polly engines):

| model | embed time per segment | best threshold | accuracy | voices found |
|---|---|---|---|---|
| NeMo TitaNet-small (192-d, 40 MB) | **~36 ms** | 0.6 | 97% | 7 for 6 |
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

## What's left, in order

1. **Speaker changes inside a segment.** Either run change-point detection with
   sliding 1.5 s embeddings across each settled segment and split it there, or
   run pyannote segmentation-3.0 on rolling 5–10 s windows (fast enough, see
   above) and let it cut the turns. The second is the more standard approach.
2. **A real-room recording** (#1002's "done when"): 3+ people at a table,
   recorded through a laptop mic, hand-labelled. Re-run the bench on it.
3. **"Who is speaking right now."** Labels arrive when a segment settles, which
   is fine for the transcript but late for barge-in and floor tracking (#53,
   #858). Embedding the first ~1.5 s of an open segment gives an early label.
4. **Naming.** Anonymous "Speaker 2" is fine for turn-taking but not for
   conversation. Options: an enrollment round the agent runs ("let's go around,
   say your name"), and an MCP tool so the agent can say "Speaker 2 is Dana"
   (`rename`). The roster gives no names in the one-laptop case.
5. **Shipping the engine.** `sherpa-onnx-node` is a native addon (a per-platform
   `.node` plus the onnxruntime dylib), so it would need signing and notarizing
   in the Mac bundle and unpacking from the asar. The alternative that matches
   how Whistle ships: onnxruntime-web (WASM) in a worker thread, with models
   downloaded on first use and SHA-pinned. **Model licences still need
   checking** before anything ships (VoxCeleb-trained weights in particular).
6. **The call-less provider (B)** once A works: mic capture, TTS in the same
   renderer for echo cancellation, a self-voice gate, and the chat stand-in
   from #945.

Cloud STT services that diarize live streams are the other route: less to ship,
but audio leaves the machine and it costs money per minute. Not benchmarked here.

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
