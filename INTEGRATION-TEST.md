# Integration build 2026-12-18: test checklist

Branch `claude/integration-2026-12-18` = `main` @ 8fc36537 (includes the Geometric
avatar set, #1043 and #1044) plus these 13 open PRs, merged in this order with
`--no-ff` (one merge commit per PR, so `git log --merges` shows which PR a line
came from):

#1036, #1011, #1010, #1009, #1008, #834, #763, #693, #689, #684, #659, #658, #1019

## Left out

| PR | why |
| --- | --- |
| #996, #980 | README drafts; both conflict in README.md with main and with each other. No effect on the app. |
| #808 | README screenshots; conflicts with main (README.md, and main deleted `media/app-window.png`). No effect on the app. |
| #784 | October draft (pre-call agent start); conflicts in `agent-spawn.js`, `main.js`, `preferences-schema.js`. Needs a rebase by someone who knows it. |
| #691 | October draft (Linux espeak voices); conflicts in `main.js`, `tts.js`, `mcp-server/server.js`. |
| #173 | Marked "do not merge yet"; conflicts in `tts.js`. |

## How to run it

- Dev build (your real signed-in bots, shared userData): `scripts/dev.sh` from this
  worktree. It refuses if the app on :7865 is mid-call; don't force it.
- Signed, not notarized: `electron-app/dist/` (see the build report for the exact
  .app/.dmg). Gatekeeper may want a right-click > Open the first time.

## What to check, per PR

### In a call (Google Meet)

- **#1009 waiting room:** join a Meet that needs admitting. While the bot knocks,
  the panel keeps Cancel (not Leave) and the bot is not marked "Participating"
  until it is admitted. If the host denies entry, it should not read as "the
  meeting is over".
- **#1011 idle sync:** after leaving a call, have the agent call `end_session`
  (it is told this is harmless when idle). The app must stay idle: no room adopted,
  and the tool says no after-call work was running.
- **#1010:** the panel's "Open call" button shows a box-and-arrow icon after its
  label.
- **#658 (#547):** the 🧠 button stays up after the call ends, the same as 👀, and
  both 🧠 buttons (pre-call and in-call) open the brain pane.
- **#763 subtitles:** record a call. Next to `call-recording.mp4` there should be
  `.srt` and `.vtt` files whose cue times line up with the speech. The PR was never
  played back with subtitles on a real call; this is its first real test.
- **#1036 speaker diarization spike:** a spike, merged for exposure only. Whistle
  (on-device transcription) now loads through `on-device-model.js`; check that a
  bot using on-device captions still transcribes, and that the first use does not
  download Whistle again.

### No call needed

- **#1008:** a bot whose cached session id points at a pruned transcript (or a
  working folder with no Claude project) launches a fresh session instead of
  `claude --resume` on a dead id. The #1006 data-folder rename makes this likely
  for bots that predate it.
- **#659 (#546):** in Bot Settings, clear the "Session name/id" field and save. The
  stale cached session should be forgotten (the next launch starts fresh).
- **#834:** `proxy-addr` 2.0.8 in `mcp-server` (CVE fix). Nothing to see; the MCP
  server should start as usual.
- **#689 (#645):** the bot-PR preflight runs `claude -p` instead of only finding the
  CLI. Only matters for the bot-PR flow.
- **#684 (#627), #693:** test-harness and nightly changes (a skipped whiteboard
  vision check is reported as skipped; a nightly signed+notarized Mac build lane).
  They don't change the app. #693 only does anything once installed on the mini.
- **#1019:** `scripts/vibeconf-box-update.sh` reads the app's folder from the
  package and repoints the hosted box's drop-in and gateway. Test it only by
  updating vibeconf-stan to a release built from this branch.

## Conflicts resolved during the merge

| merging | file | what clashed | resolution |
| --- | --- | --- | --- |
| #1019 | `scripts/vibeconf-box-update.sh` | main renamed the repo (`openmeetings`) and kept the pkill pattern; #1019 added `--force` parsing and a comment on the pkill | #1019's version, with main's repo name |

## Integration-only fix-ups (one commit after the merges)

Both are October PRs that merged cleanly but had drifted from main. Whichever lands
on main needs the same change.

- **#763:** `call-recorder.js` moved into `packages/calls` (Phase 3). Git followed
  the rename for the code; the test still required the old path, now fixed.
- **#658:** main later added a panel tool that clicks `getElementById('openBrainBtn')`,
  which #658's test forbids (only the in-call 🧠 keeps that id). It now clicks
  whichever `.brain-open-btn` is visible.

## Test suite

`node --test tests/*.test.mjs`: 3240 pass, 5 fail. The 5 are
`tests/sync-calls-to-drive.test.mjs`, which fails the same way on main.
