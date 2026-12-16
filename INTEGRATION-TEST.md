# Priority 1 integration build: test checklist

Branch `claude/integration-p1-test-6dcb27` = `main` @ e53c5a75 plus these 13 PRs,
merged in this order with `--no-ff` (one merge commit per PR, so `git log --merges`
shows which PR a line came from):

#986, #987, #988, #989, #990, #991, #994, #995, #999, #1000, #1001, #997, #998,
then #1005 (restyle + visible "Open Meetings" copy) and #1006 (bundle and data folder
rename, stacked on #1005), added 2026-12-15.

Refreshed 2026-12-16: merged current `main` (@ 3e108f23: hosted log retention #1012,
hidden scroll bars #1015, delete-bot label #1016, demo-gateway copy) and the latest
heads of #986, #987, #990, #999, #1006, #1008, #1009, #1010, #1011. Most of those
heads are the fixes made on the mini, already here; the new code is #1006's Liquid
Glass icon on a white fill and the #999 test tweak. Every open P1 PR head is now an
ancestor of this branch.

Main already had the Meet guest-join fixes (903c425b, 9f9fa0c1); nothing cherry-picked.

## How to run it

- Dev build (your real signed-in bots, shared userData): `scripts/dev.sh` from this
  worktree. It restarts whatever holds :7865 (it refuses if that app is mid-call).
- Signed, not notarized: `electron-app/dist/` (see the report for the exact .app/.dmg).
  Gatekeeper may want a right-click > Open the first time.

## Before the first launch: the data folder move (#1006)

The app is now named Open Meetings, so its data lives in
`~/Library/Application Support/Open Meetings`. On first start (dev build or the
signed app) macOS asks "Move my bots" / "Start fresh" / "Quit":

- **Move my bots** renames `Vibeconferencing` to `Open Meetings` and leaves a symlink
  at the old path, so the installed app and main-checkout dev builds keep working on
  the same data. This is the one to pick to test with your real bots. Undo by hand:
  quit every copy of the app, delete the symlink, rename the folder back.
- **Start fresh** gives an empty app (no bots, no sign-ins) and leaves the old data
  alone.

Things to check here: the dialog appears once, bots and their Google/Slack sign-ins
are all there after the move, a bot resumes its Claude session, and the panel shows
the restyle (#1005) with "Open Meetings" copy.

## Call 1: Google Meet, you as host, one bot with an app-started agent

Before: set the prefs `noAgentLeaveSeconds` to 60 and `agentGoneLeaveMinutes` to 1
(ask the agent to `set_preference`) so you don't wait the defaults (180 s, 5 min).
Set them back afterwards: test profiles keep prefs between runs. Keep one meeting tab open.

1. **#991 (#975):** with the setup wizard still showing (or right after a fresh
   start), ask the agent to join the Meet. Detection should find the call; the join
   should not wait on the wizard.
2. **#986 (#966):** on launch the log should show `[agent-health] probe (...): ok`. The panel should show no "agent signed out" banner. (Signed-out case
   below, in "Separate checks".)
3. **#989 (#955):** in the call, ask the bot to do something that needs a tool you
   have not allowed (e.g. "run `ls ~` in the terminal"). While the permission prompt
   sits in its terminal, the bot's face/label should say it is blocked and a
   notification should appear. Approve it: the label clears.
4. **#994 (#780):** type into the agent's terminal "stop the loop and just tell me
   hi". It should be sent back to `wait_for_speech` twice (log:
   `sending it back to listen (nudge 1)`, `(nudge 2)`), then let go.
5. **#987 (#749), agent-gone half:** now kill the agent's terminal/process. After
   about 1 min (your pref) the bot posts a chat line and leaves.
6. **#990 (#730):** rejoin, then press Hang Up in the panel. The bot should
   actually leave (check the Meet roster from your side). If the first Leave click
   does not take, the app clicks again, then takes the view off the call.

## Call 2: Google Meet that needs admitting (another account as host, or no host)

1. **#990 (#555):** start a join that waits in the lobby. Press Cancel in the
   panel: the bot leaves the lobby at once and the agent's loop ends, no 30-minute
   after-call work.
2. **#990 (#554):** join a meeting with no host where Meet shows "No one can join":
   the bot should give up instead of waiting.
3. **#990 (#778):** while the bot is idle, load `http://127.0.0.1:7865/api/sync/<some-room>`
   with a GET (or let something poll it): the bot must not adopt that room.
4. **#987, no-agent half:** join where the agent never starts listening (e.g. launch
   with the agent's terminal closed immediately after it opens). After
   `noAgentLeaveSeconds` it posts a chat line and leaves. Note #986 already refuses
   to start a call when the agent is known signed out, so this half fires for
   launch failures, not for a known sign-out.
5. **#997 (#976):** with the app signed out of vibeconferencing.com, ask the bot to
   put a diagram on the whiteboard and present it. The board is served by the app
   itself (`127.0.0.1:<port>/board/<token>/`), Mermaid renders, updates appear
   without reload.
6. **#991 (#976):** still signed out of the website, press Call in the panel: it
   opens meet.google.com/new in your browser.

## Separate checks (no call needed, or a throwaway profile)

- **New in the 2026-12-16 refresh:** the Dock and Finder icon is the white-fill
  Liquid Glass one (#1006); no scroll bars anywhere, Bot Settings scrolls as one page
  (#1015); the delete button in Bot Settings names the bot (#1016).

- **#986 signed-out agent:** throwaway profile with `CLAUDE_CONFIG_DIR` pointed at an
  empty folder. Panel shows the signed-out banner; asking it to join returns
  `agent-signed-out` and the call stays idle. MCP joins (the agent itself asking)
  are not gated.
- **#995 (#963 Meet):** on a test bot signed in to Google, delete just the `SID`
  cookie in its partition and relaunch. Within a minute the Google row warns and one
  notification shows. Sign in again: it clears.
- **#999 (#963 Slack):** on a Slack test bot, delete its `d` cookie. The Slack row
  warns, one notification.
- **#1000 (#963 Zoom):** on `zoom-test`, delete `_zm_kms` and `_zm_ssid`. The Zoom
  row warns.
- **#1001 (#963 Twilio):** on test-twilio-1, revoke its API key in the Twilio
  console and relaunch. After about 90 s the phone row shows the key warning, one
  notification. Never on Jimmy's line.
- **#998 (#965):** nothing visible to try yet. The app adds an `owner-alert-test` IPC
  handler but no panel button calls it, and email stays inert until RESEND_API_KEY
  and OWNER_ALERT_FROM are set on the website; that is expected. Check only that no
  alert-related errors show in the log when the #963 detectors fire.
- **#988 (#696, #766, #772):** Linux only (tmux reuse, login shell). Not testable on
  this Mac; needs the TA box.

## Conflicts resolved during the merge

All were additive: both sides kept, nothing dropped.

| merging | file | what clashed | resolution |
| --- | --- | --- | --- |
| #987 into #986 | `electron-app/preferences-schema.js` | both added prefs after `afterCallWorkMinutes` | kept `agentHealthCheckHours` (#986) and `noAgentLeaveSeconds` + `agentGoneLeaveMinutes` (#987) |
| #989 | `electron-app/agent-liveness.js` | both added a function and export at the end | kept `noAgentLeaveDue` (#987) and `classifyAgentNotification` (#989) |
| #994 | `electron-app/agent-integration.js` | both added a Claude Code hook (PermissionRequest for #989, Stop for #994) | both hooks installed; the log line now lists PostToolUse + Notification + PermissionRequest + Stop |
| #994 | `electron-app/local-server.js` `setAgentSession` | both record the session driving the bot, under different names: `_drivingSessionId` (#989) and `drivingSessionId` (#994) | both assignments kept, so each PR reads its own field. Worth unifying to one field when merging to main |
| #999 | `electron-app/main.js` startup | both start a watcher after `startHeartbeat()` | `startMeetAccountWatch()` (#995) then `startSessionAccountWatch()` (#999) |
| #1000 | `electron-app/main.js` startup | comment wording on the same lines | kept #1000's "Slack or Zoom" comment |
| #997 | `electron-app/local-server.js` | both added methods at the same spot | kept `agentStopDecision` (#994) and `isLocalBoard`/`localBoardUrl` (#997) |
| #998 | `electron-app/main.js` `setupIPC` | both added an IPC handler at the same spot | kept `meet-account-health` (#995) and `owner-alert-test` (#998) |
| #1005 | `electron-app/renderer/panel.html` | #990 added a Cancel button beside Call now; #1005 added class `call` to Call now | kept the Cancel button and the new class. The Cancel button's styling predates the restyle; check it looks right while joining |

One integration-only test fix (commit after the merges): #995 and #999 each pin their
watch as the call right after `startHeartbeat()`, which cannot both hold. The Slack
test now allows up to three lines between. Whichever of the two lands second on main
needs the same change.

2026-12-16 refresh: one conflict, `electron-app/agent-liveness.js` merging #987's
head. This branch already had both `requestIsAgentActivity` (#987) and
`classifyAgentNotification` (#989); kept ours unchanged.

## Where behaviours meet (worth watching in the calls)

- #986 refuses app-started joins when the agent is known signed out; #987 leaves when
  an agent was launched but never attached. Together a known sign-out never joins,
  and an unknown failure joins and then leaves.
- #989 marks a permission-blocked agent as "blocked"; #987 never leaves for a quiet
  agent, only for one whose socket closed. Step 3 then 5 of Call 1 exercise both.
- #994's Stop hook and #989's PermissionRequest hook both go through the same hook
  script; if the agent hangs or misbehaves at turn end, check `~/.claude/settings.json`
  for both entries.

## Unit tests

2026-12-16 refresh: 3101 tests, 3096 pass, 5 fail, the same sync-calls-to-drive five.

Earlier:

`node --test tests/*.test.mjs`: 3080 tests, 3075 pass, 5 fail, all
sync-calls-to-drive, which also fail on untouched main. (Before #1005/#1006 the three
speak-listen-after tests also failed, as on main; they pass in this run.)

## Hosted box (vibeconf-stan), 2026-12-16

The Linux .deb from CI run 49862010562 (build.yml on this branch, 3371ebc6) is
installed on vibeconf-stan, serving `https://3-17-181-198.sslip.io/mcp` (Bob, port 7870).
Test from `~/Developer/vibeconf-hosted-test` with `CLAUDE_CONFIG_DIR=~/.claude-hosted claude`.

The #1006 rename needed three edits on the box beyond the .deb (backups saved beside each
as `*.bak-202612161044`):

- `/etc/systemd/system/vibeconf-app.service`: the branch's unit (`/opt/Open Meetings/...`).
- `/etc/systemd/system/vibeconf-app.service.d/hosted.conf`: a drop-in that overrides
  ExecStart with the old `/opt/Vibeconferencing` path; the app crash-looped on 203/EXEC
  until it was repointed.
- `~/demo-gateway/run.sh`: MCP_DIR, NODE_BIN and exec pointed at `/opt/Vibeconferencing`.

`scripts/vibeconf-box-update.sh` used to rewrite only the main unit, which would have
left the app or gateway on the deleted path. #1019 (merged here) fixes that: it reads
the folder from `dpkg -L` and repoints drop-ins and the gateway's `run.sh`. Only one
conflict: the pkill line, which both PRs changed the same way.

The data folder moved on first launch (`~/.config/Vibeconferencing` is now a symlink);
the Google account check came back healthy. To roll back: restore the three backups and
`apt install` the v0.8.71 release .deb.

## 11:00 hosted test call: the 🫥 fix (2026-12-16)

The avatar showed 🫥 two seconds into each of the agent's thinking gaps. Cause: #987
stopped counting `/api/sync/*` as agent activity, but the agent's own `wait_for_speech`
(GET `/api/sync/<room>?wait=`) and `speak` (POST) live there. Fixed on #987 (2f7c5c26):
the MCP server marks its calls with `X-Open-Meetings-Client: agent`, and an unmarked
`?wait=` long-poll still counts. Merged here; the Mac DMG and vibeconf-stan (CI run
49874713428) carry it. Retest: in a call, the face should stay up while the agent thinks
or draws, and go 🫥 only after 90 s with no calls, or at once if the agent is killed.

The other findings from that call are their own PRs, not merged here: #1022 (captions:
repeated line after a lost anchor, and the "Captions and translation" pop-up), #1021
(participants list), #1020 plus vibeconferencing#606 (whiteboard fit report).

## 2026-12-16 noon: #1020, #1021, #1022 added

Merged (no conflicts) and deployed: integration `ab0df793`, Linux .deb from CI run
49878315885 on vibeconf-stan, gateway files via `deploy.sh` (participants.mjs included).
One integration-only commit: skill v77, since two merged PRs each bumped it to v76.
Unit suite: 3121 tests, 3116 pass, the usual 5 sync-calls-to-drive failures.

Checked on the box with a solo call (a Meet made the way start_call makes one, bound via
/admin/sessions): `call_status` returned "In the call: Bob Test (you, this bot). Nobody
else is here yet." Not checked: the roster with a second person in the call, the
caption fixes (#1022), and the board fit numbers, which stay at the #1020 fallback
("Fits.") until vibeconferencing#606 is deployed on the website.
