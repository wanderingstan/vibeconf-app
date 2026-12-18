#!/bin/zsh
# scheduled-meet-test.sh — wrapper for the LaunchAgent that runs the automated
# Meet test on a schedule (Stan's always-on Mac mini). Runs `pnpm test:meet:ci`
# (spawn fleet → drive → teardown), captures a full timestamped log, and appends
# a one-line JSON result so history/trends are reviewable.
#
# Invoked by com.vibeconferencing.meet-test.plist via `zsh -lc` so it inherits
# the user's full PATH (node/pnpm). See scripts/SCHEDULING.md to install.

set -u

# The self-update step below `git pull`s this very checkout, which can rewrite this
# script while zsh is still reading it — corrupting the running shell. Re-exec from
# a stable /tmp copy first so a pull can't touch the code we're executing. Guarded
# so we only copy once. Disable the whole self-update with VIBECONF_NO_SELFUPDATE=1.
# Resolve the repo root from the REAL script path BEFORE the re-exec below. After the
# re-exec $0 is the /tmp copy, so ${0:A:h:h} would point outside the checkout and every
# lane would fail with "no package.json" (#460). Compute once here; export across exec.
: ${VIBECONF_REPO:="${0:A:h:h}"}
export VIBECONF_REPO

if [[ "${VIBECONF_NO_SELFUPDATE:-0}" != "1" && "${VIBECONF_SELF_COPY:-0}" != "1" ]]; then
  _copy="$(mktemp -t scheduled-meet-test 2>/dev/null)" || _copy=""
  if [[ -n "$_copy" ]] && cp "$0" "$_copy" 2>/dev/null; then
    export VIBECONF_SELF_COPY=1
    exec /bin/zsh "$_copy" "$@"
  fi
fi

REPO="$VIBECONF_REPO"   # repo root, resolved pre-re-exec (see above)
source "$REPO/scripts/lib/vc-data-dir.zsh"   # old folder until the app moves it (#1006)
RESULTS="$HOME/vibeconf-test-results"

# The machine-wide vibeconferencing.com login, read straight from the BASE
# userData config. It lives there — not per-profile — because vcSessionToken is
# an APP-LEVEL key (#366, electron-app/config-scope.js): one login per machine,
# inherited by every profile including the test bots. On this host it is a
# dedicated project account, deliberately not a personal one.
#
# Read-only, and used only to TELL THE TRUTH in a failure message: when a lane
# falls back, "is the session still good?" is the first thing triage asks, and
# guessing the answer is what made the old message misleading.
_vc_config() { echo "$(vc_data_dir)/config.json"; }
_vc_session_token() {
  python3 -c 'import json,sys
try: print(json.load(open(sys.argv[1])).get("vcSessionToken","") or "")
except Exception: print("")' "$(_vc_config)" 2>/dev/null
}
_website_url() {
  local u
  u="$(python3 -c 'import json,sys
try: print(json.load(open(sys.argv[1])).get("websiteUrl","") or "")
except Exception: print("")' "$(_vc_config)" 2>/dev/null)"
  echo "${u:-https://vibeconferencing.com}"
}
mkdir -p "$RESULTS"

# launchd gives a minimal PATH even under -l on some setups; belt-and-suspenders.
# $HOME/.local/bin is where `claude` lives — needed by the agent-fuzz step, which
# spawns the CLI (without it the 3am run hit `spawn claude ENOENT`).
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.local/share/pnpm:$HOME/.nvm/versions/node/current/bin:$PATH"

STAMP="$(date +%Y-%m-%dT%H-%M-%S)"
LOG="$RESULTS/run-$STAMP.log"

cd "$REPO" || { echo "repo not found: $REPO"; exit 3; }

# --- The digest MUST fire however the run ends. It used to be a plain command at
# the very end, so anything that stopped the run early — the 30-min watchdog's
# kill -TERM, a lane teardown's pkill catching the parent, a crash — skipped it and
# the night went SILENT, exactly when an alert matters most (2026-08-03: the run
# died right after agent-fuzz, before notify, and no Telegram was sent). Now the
# digest runs from the EXIT trap below, and a TERM/INT is converted to an exit so
# that trap still fires. Guarded so a TERM→EXIT sequence sends exactly once. ---
# FILE sentinels, not shell variables: the watchdog runs in a SUBSHELL (a fork), so
# a variable it sets is invisible to the parent's EXIT trap and vice-versa. A file
# both can read makes "send exactly once" work across that boundary — and, crucially,
# lets the WATCHDOG send the digest ITSELF before it starts killing. (2026-08-08 bug:
# a watchdog-killed run went SILENT because the watchdog's pkill -P / kill -KILL
# reaped the EXIT trap's `node notify` child before it could send.)
_DIGEST_SENT="/tmp/vibeconf-digest-${STAMP}.sent"
_CALL_DIGEST_SENT="/tmp/vibeconf-calldigest-${STAMP}.sent"

# --- Lane ledger: a lane that never ran must SAY so ---------------------------
# Every lane this run intends to execute. A lane that reports nothing is not a
# lane that passed — it is a lane whose result nobody has, and until now the two
# were indistinguishable. When the watchdog kills a run it simply truncates it,
# and the lanes after the kill point write nothing at all: linux-results.jsonl
# just STOPPED after 2026-08-17, with no row explaining why, and three nights of
# a silently-skipped Linux lane read as "no news" (found 2026-08-19). Same shape
# as the misdiagnosing messages elsewhere in this file — the run stated something
# untrue about itself, and triage believed it.
#
# Order here is documentation only; the lanes run where they appear below.
LANES_ALL=(preflight join-route dmg-meet main-meet wb-roundtrip slack whiteboard-e2e codex linux etiquette remote-log fuzz)
_LANE_LEDGER="/tmp/vibeconf-lanes-${STAMP}.done"
: > "$_LANE_LEDGER"
lane_done() { print -r -- "$1" >> "$_LANE_LEDGER"; }
# A FILE, not a variable, for the reason the digest sentinels are files: the
# watchdog runs in a forked subshell, and it is the party most likely to be the
# one reporting (it fires precisely when lanes got skipped). A variable it set
# would be invisible to the EXIT trap, and vice-versa.
lanes_missing() {
  local l
  for l in "${LANES_ALL[@]}"; do
    grep -qxF -- "$l" "$_LANE_LEDGER" 2>/dev/null || print -r -- "$l"
  done
}
report_missing_lanes() {
  local -a missing
  missing=(${(f)"$(lanes_missing)"})
  missing=(${missing:#})   # drop the empty element when nothing is missing
  if (( ${#missing} == 0 )); then
    echo "=== ✅ all ${#LANES_ALL} lane(s) reported ===" | tee -a "$LOG"
    return 0
  fi
  echo "=== 🔴 ${#missing} LANE(S) NEVER RAN: ${missing[*]} — the run ended before reaching them (watchdog kill, crash, or early exit). Their own results files have NO row for $STAMP, so do not read that absence as a pass. ===" | tee -a "$LOG"
  local l
  for l in "${missing[@]}"; do
    printf '{"ts":"%s","lane":"%s","exit":null,"note":"never ran — the run ended before reaching this lane"}\n' \
      "$STAMP" "$l" >> "$RESULTS/lanes-skipped.jsonl"
  done
}
# --- Drive uploads run ASYNC (backgrounded in rec_run) so a slow push never sits on
# the run's critical path or crowds the global watchdog (2026-08-08: a keep=all night
# uploaded ~420MB inline and tripped the 30-min timer). The digest JOINS the in-flight
# uploads first, so the recording links still land in the Telegram message. The join is
# BOUNDED by VIBECONF_UPLOAD_JOIN_TIMEOUT so a hung rclone can't re-introduce the very
# stall we moved off the critical path. Note: the watchdog's own send_digest runs in a
# FORK where _UPLOAD_PIDS is still empty (it was forked before any lane ran), so it never
# waits — correct: once we're over time, send with whatever links have already landed. ---
_UPLOAD_PIDS=()
UPLOAD_JOIN_TIMEOUT="${VIBECONF_UPLOAD_JOIN_TIMEOUT:-120}"
wait_for_uploads() {
  (( ${#_UPLOAD_PIDS} )) || return 0
  local n=${#_UPLOAD_PIDS}
  echo "=== ⏳ joining $n Drive upload(s) before the digest (≤${UPLOAD_JOIN_TIMEOUT}s) ===" | tee -a "$LOG"
  # One overall deadline: after the timeout, TERM any still-running uploads, then reap
  # them all (wait avoids zombies and returns instantly for already-finished jobs).
  ( sleep "$UPLOAD_JOIN_TIMEOUT"; for p in "${_UPLOAD_PIDS[@]}"; do kill -TERM "$p" 2>/dev/null; done ) &
  local _killer=$!
  local pid; for pid in "${_UPLOAD_PIDS[@]}"; do wait "$pid" 2>/dev/null; done
  kill "$_killer" 2>/dev/null; wait "$_killer" 2>/dev/null
  _UPLOAD_PIDS=()
}
send_digest() {
  [[ -e "$_DIGEST_SENT" ]] && return
  : > "$_DIGEST_SENT"
  wait_for_uploads   # let async Drive uploads finish so their links make the digest
  # Before notifying: account for every lane. This runs here, inside send_digest,
  # because send_digest is the one thing guaranteed to fire on BOTH paths — a
  # normal end and a watchdog kill — and the watchdog path is exactly when lanes
  # go missing. Printed into $LOG before notify-nightly reads it.
  report_missing_lanes
  echo "" | tee -a "$LOG"
  echo "=== Telegram digest (fires on normal end OR — via the watchdog — an early kill) ===" | tee -a "$LOG"
  node scripts/notify-nightly.mjs 2>&1 | tee -a "$LOG" || true
}
# Real-user call digest — independent of the test-suite digest above (own
# Telegram message, own failure isolation: a broken call-digest run must never
# swallow the test-suite results, and vice versa). Reads from the local
# archive scripts/archive-logs.mjs keeps continuously fed on this machine, not
# from anything this test run itself produced, so it doesn't depend on the
# rest of tonight's run succeeding.
send_call_digest() {
  [[ -e "$_CALL_DIGEST_SENT" ]] && return
  : > "$_CALL_DIGEST_SENT"
  echo "" | tee -a "$LOG"
  echo "=== Real-call digest ===" | tee -a "$LOG"
  node scripts/nightly-call-digest.mjs 2>&1 | tee -a "$LOG" || true
}
# Close stray Google Meet tabs in the runner's Google Chrome. The meet-detection test
# (detect-test.mjs) opens real Chrome tabs to a Meet URL and is meant to close them by
# room code, but strays accumulate (Stan sees Chrome "filling up"). Best-effort, and
# only if Chrome is ALREADY running — never launch it just to tidy. Called in the EXIT
# trap (so every run leaves Chrome clean) and once at the start (to clear the backlog).
close_chrome_meet_tabs() {
  command -v osascript >/dev/null 2>&1 || return 0
  pgrep -x "Google Chrome" >/dev/null 2>&1 || return 0
  local n
  n=$(osascript -e 'tell application "Google Chrome" to count (every tab of every window whose URL contains "meet.google.com")' 2>/dev/null)
  [[ "$n" =~ ^[0-9]+$ ]] || return 0
  (( n > 0 )) || return 0
  osascript -e 'tell application "Google Chrome" to close (every tab of every window whose URL contains "meet.google.com")' 2>/dev/null
  echo "=== 🧹 closed $n stray Google Meet tab(s) in Chrome ===" | tee -a "$LOG"
}
# Prune the per-profile call recordings. Each test bot records its own call into
# profiles/<p>/agent/calls/<id>/ when VIBECONF_RECORD_CALL=1; rec_run harvests a COPY
# into $RESULTS (retention-managed), but the SOURCES were never pruned and filled the
# test profiles to >1GB each. Delete call dirs older than N days from the TEST profiles
# only — never Default (the real always-on body). Keeps recent runs for debugging.
prune_profile_recordings() {
  local base="$(vc_data_dir)/profiles"
  [[ -d "$base" ]] || return 0
  local days="${VIBECONF_PROFILE_REC_KEEP_DAYS:-3}"
  local before after pruned
  before=$(find "$base" -mindepth 4 -maxdepth 4 -type d -path "$base/test*/agent/calls/*" 2>/dev/null | wc -l | tr -d ' ')
  find "$base" -mindepth 4 -maxdepth 4 -type d -path "$base/test*/agent/calls/*" -mtime +${days} -exec rm -rf {} + 2>/dev/null
  after=$(find "$base" -mindepth 4 -maxdepth 4 -type d -path "$base/test*/agent/calls/*" 2>/dev/null | wc -l | tr -d ' ')
  pruned=$(( before - after ))
  (( pruned > 0 )) && echo "=== 🧹 pruned $pruned per-profile call-recording dir(s) older than ${days}d from test profiles ===" | tee -a "$LOG"
}
# A stray pkill / Ctrl-C becomes a normal exit so the EXIT trap — and thus
# send_digest — still runs. The WATCHDOG can't rely on that (its own pkill/kill-KILL
# reaps the trap's notify child), so it sends its own digest before killing, below.
trap 'exit 143' TERM INT

# --- Fleet lock (#719) -------------------------------------------------------
# The test profiles and their ports are ONE machine-wide resource, and the
# app-health smoke on the self-hosted runner reaches for the same
# test-meet-guest-1 on the same port 7901 on every push to main. Overlapping does
# not just contend for a port: the other run's spawn rewrites that profile's
# prefs and resets its CLAUDE.md underneath this one.
#
# Wait, but not forever. Ten minutes covers a CI smoke several times over; past
# that something is genuinely wrong, and this run BAILS rather than sharing the
# fleet. A night that is skipped and SAYS SO is worth more than a night whose
# results are quietly wrong — the same reasoning as the lane ledger below. The
# EXIT trap still fires, so the digest goes out with every lane reported missing.
release_fleet_lock() { node "$REPO/scripts/fleet-lock.mjs" release nightly --pid $$ 2>&1 | tee -a "$LOG" >/dev/null; }

# --- The calls conformance canary (.github/workflows/canary.yml) starts HERE, on
# the way out, not from a GitHub cron. GitHub's schedule ran it 11-17 h late every
# night in Dec 2026 (04:30 MST became ~21:30), so it landed in the evening. Firing
# it from this EXIT path puts it right after the nightly on every kind of night:
# green, red, watchdog-killed or locked out. The canary still takes the fleet lock
# itself (waits up to 30 min), so a slow release here can't make them overlap.
# Disable with VIBECONF_NO_CANARY=1. ---
_CANARY_SENT="/tmp/vibeconf-canary-${STAMP}.sent"
dispatch_canary() {
  [[ "${VIBECONF_NO_CANARY:-0}" == "1" ]] && return
  [[ -e "$_CANARY_SENT" ]] && return
  : > "$_CANARY_SENT"
  echo "=== dispatching the calls conformance canary ===" | tee -a "$LOG"
  # Status captured directly: `gh … | tee || …` would test tee (see the lock below).
  local out rc
  out="$(gh workflow run canary.yml --repo wanderingstan/openmeetings --ref main 2>&1)"; rc=$?
  [[ -n "$out" ]] && print -r -- "$out" | tee -a "$LOG"
  (( rc == 0 )) || echo "  ⚠️ canary dispatch failed (rc=$rc); run it by hand: gh workflow run canary.yml" | tee -a "$LOG"
}
# NOT `if ! node … | tee`: a pipeline's status in zsh is the LAST command's, so
# that form tests tee (always 0) and the gate never fires — it let a locked-out
# run proceed straight into the suite. Capture the status directly instead.
_lock_out="$(node "$REPO/scripts/fleet-lock.mjs" acquire nightly --pid $$ --wait "${VIBECONF_FLEET_LOCK_WAIT:-600}" 2>&1)"
_lock_rc=$?
[[ -n "$_lock_out" ]] && print -r -- "$_lock_out" >> "$LOG"
if (( _lock_rc != 0 )); then
  echo "=== 🔴 ABORTED: could not get the fleet lock — another run (probably the CI app-health smoke) still holds it. No lanes ran. ===" | tee -a "$LOG"
  dispatch_canary   # the EXIT trap isn't set yet on this path
  exit 75
fi

# --- Hard global watchdog — a stuck lane must NEVER wedge the schedule again. On
# 2026-07-21 a run hung indefinitely (the join loop waits forever for an admission
# that never comes in the unattended 2-guest meet); because launchd won't start an
# overlapping instance, that one hung process silently skipped the next 4 nightlies.
# After VIBECONF_GLOBAL_TIMEOUT seconds, force-kill this run's process tree AND any
# test-profile fleets — Electron reparents to init, so a pattern-kill by test profile
# is the reliable sweep and it never matches the default/production profile — so
# launchd is freed to run the next night. Disable with VIBECONF_NO_WATCHDOG=1. ---
if [[ "${VIBECONF_NO_WATCHDOG:-0}" != "1" ]]; then
  GLOBAL_TIMEOUT="${VIBECONF_GLOBAL_TIMEOUT:-1800}"   # 30 min — a healthy full run is well under this
  _run_pid=$$
  (
    _w=0
    while (( _w < GLOBAL_TIMEOUT )); do
      kill -0 "$_run_pid" 2>/dev/null || exit 0       # run finished on its own — stand down
      sleep 15; _w=$(( _w + 15 ))
    done
    echo "$(date +%Y-%m-%dT%H-%M-%S) ⏰ watchdog: run $STAMP exceeded ${GLOBAL_TIMEOUT}s — force-killing (pid $_run_pid)" >>"$RESULTS/watchdog.log"
    # Send the digest FIRST — while the run is still alive — so a wedged night still
    # alerts (that's the whole point of the watchdog: tell us it wedged). The kills
    # below would otherwise reap the EXIT trap's notify child before it sends
    # (2026-08-08). The file sentinel dedupes with the trap so it goes out once.
    send_digest; send_call_digest
    kill -TERM "$_run_pid" 2>/dev/null                # stop the run advancing first…
    # …then, BEFORE the pkill sweep, let any in-flight Drive uploads DRAIN. The
    # pkill -P / kill -KILL below otherwise reaps the backgrounded `rclone copy`
    # jobs, so a watchdog-killed night loses most of its failing-lane recordings
    # from Drive (2026-08-15: only 1 of 5 .movs made it up; the rest sat on local
    # disk only). TERM goes FIRST so the run stops spawning lanes (and thus NEW
    # uploads) the moment the kill decision is made; the drain then covers exactly
    # the in-flight set. (A healthy run's TERM->EXIT trap kills this watchdog and
    # sweeps its own fleets, ending the drain early; the loop below only runs to
    # term when the run is too wedged for TERM to take.) This subshell forked
    # BEFORE any lane ran, so its _UPLOAD_PIDS copy is empty and send_digest's
    # wait_for_uploads was a no-op above; we can't join by PID here, so drain by
    # process name across the fork boundary. Scoped to THIS run's $STAMP so a
    # neighbouring run's upload isn't drained, and BOUNDED by
    # VIBECONF_UPLOAD_DRAIN_TIMEOUT (default 180s) so a hung rclone still can't
    # wedge the schedule (the whole reason the watchdog exists); on timeout we
    # fall through to the sweep regardless.
    if pgrep -f "rclone copy.*${STAMP}" >/dev/null 2>&1; then
      _drain=0; _drain_max="${VIBECONF_UPLOAD_DRAIN_TIMEOUT:-180}"
      echo "$(date +%Y-%m-%dT%H-%M-%S) ⏳ watchdog: draining in-flight Drive upload(s) before kill sweep (≤${_drain_max}s)" >>"$RESULTS/watchdog.log"
      while (( _drain < _drain_max )) && pgrep -f "rclone copy.*${STAMP}" >/dev/null 2>&1; do
        sleep 5; _drain=$(( _drain + 5 ))
      done
    fi
    pkill -f 'profile=test-meet-guest' 2>/dev/null    # …then sweep test fleets (reparented to init)…
    pkill -f 'profile=test-slack'      2>/dev/null
    pkill -P "$_run_pid" 2>/dev/null                  # …and any lingering lane children…
    sleep 10
    kill -KILL "$_run_pid" 2>/dev/null                # …hard-kill the run if TERM didn't take
  ) &
  _watchdog_pid=$!
  # On any normal exit, stand the watchdog down and sweep any lingering test fleets (a
  # wedged lane skips its own teardown; this guarantees no zombie fleet survives a run).
  trap 'send_digest; send_call_digest; kill "$_watchdog_pid" 2>/dev/null; pkill -f "profile=test-meet-guest" 2>/dev/null; pkill -f "profile=test-slack" 2>/dev/null; close_chrome_meet_tabs; release_fleet_lock; dispatch_canary' EXIT
else
  # No watchdog, but the digest still must fire on any exit.
  trap 'send_digest; send_call_digest; close_chrome_meet_tabs; release_fleet_lock; dispatch_canary' EXIT
fi

# --- optional screen recording of each live-call lane. OFF by default; set
# VIBECONF_RECORD=1 to enable. Records the screen while a lane runs and keeps the
# .mov per policy — VIBECONF_RECORD_KEEP=fails (default) keeps only FAILING runs'
# videos, =all keeps every run; the newest VIBECONF_RECORD_MAX (default 5) are kept
# and older ones pruned. Files: $RESULTS/recordings/<lane>-<STAMP>.mov. Useful for
# the unattended 3am run — see what a flaky lane actually did on screen (e.g. the
# Slack 2nd-bot huddle-join, #412). NOTE: screencapture needs Screen Recording
# permission in the launchd context; if the first recorded nightly yields a tiny/
# black .mov, grant Screen Recording to the agent's shell (Terminal/zsh). ---
REC="${VIBECONF_RECORD:-0}"
REC_DIR="$RESULTS/recordings"
REC_KEEP="${VIBECONF_RECORD_KEEP:-fails}"
REC_MAX="${VIBECONF_RECORD_MAX:-5}"

# --- optional PER-PARTICIPANT CALL RECORDING (the recordCallAudio feature: each
# bot records its OWN audio+video of the call to
# <profile>/agent/calls/<id>/call-recording*.mp4). Distinct from the screen .mov
# above — this is the app's real recording feature, exercised end-to-end. OFF by
# default; set VIBECONF_RECORD_CALLS=1 (the mini's LaunchAgent does) to turn it on
# for every live-call lane. Enabled by exporting the SAME env recordCallEnabled()
# already honors — VIBECONF_RECORD_CALL — which inherits down through
# pnpm → meet-test → spawn-test-fleet → each Electron bot, so no harness wiring is
# needed. The produced .mp4s are harvested out of the throwaway test profiles and
# KEPT under $RESULTS/call-recordings/ using the SAME keep/prune/Drive-upload
# policy as the screen .movs (see rec_run → collect_call_recordings). ---
REC_CALLS="${VIBECONF_RECORD_CALLS:-0}"
CALLREC_DIR="$RESULTS/call-recordings"
# Export the trigger recordCallEnabled() honors so every spawned bot records. The
# confirmation LINE is logged after the header below, NOT here: the header's
# `tee "$LOG"` (no -a) truncates the log, so anything tee'd before it is wiped.
[[ "$REC_CALLS" == "1" ]] && export VIBECONF_RECORD_CALL=1

# --- Keep policy (VIBECONF_RECORD_KEEP), shared by the screen .mov AND the call
# recordings. Three modes:
#   fails   — keep only FAILING lanes' recordings; delete greens immediately.
#   all     — keep every lane's recording (bounded to the newest REC_MAX).
#   nightly — keep EVERY lane's recording for the CURRENT run, but at the START of
#             the NEXT run reap the prior run's GREENS while keeping its FAILURES.
#             So every lane from last night is inspectable for a day, and only
#             failures persist beyond the next 3am run. Failures are tagged `.FAIL`
#             in the name (so the reap can tell them apart) and capped to the newest
#             REC_MAX; greens are kept LOCALLY only (not uploaded to Drive — no point
#             pushing every green nightly; a red night still uploads its failure).
# Two shared predicates keep rec_run and collect_call_recordings in lockstep. ---
rec_keep_locally() {  # <exit-code> — should this lane's recording be kept on disk?
  [[ "$REC_KEEP" == "all" || "$REC_KEEP" == "nightly" || ( "$REC_KEEP" == "fails" && "$1" != "0" ) ]]
}
rec_upload() {        # <exit-code> — should it also go to Drive? (greens only in all-mode)
  [[ "$REC_KEEP" == "all" || "$1" != "0" ]]
}

reap_prior_recordings() {  # nightly-mode only. Runs ONCE at the start of a run, when
  # everything already on disk is by definition from a PRIOR run: delete the GREENS
  # (names without `.FAIL`), keep the FAILURES, then cap survivors to newest REC_MAX.
  [[ "$REC_KEEP" == "nightly" ]] || return 0
  local reaped=0 kept_fail=0 m d
  if [[ -d "$REC_DIR" ]]; then
    for m in "$REC_DIR"/*.mov(N); do
      if [[ "$m" == *.FAIL.mov ]]; then (( kept_fail++ )); else rm -f "$m"; (( reaped++ )); fi
    done
    local fmovs=( "$REC_DIR"/*.FAIL.mov(Nom) )
    (( ${#fmovs} > REC_MAX )) && rm -f -- "${(@)fmovs[REC_MAX+1,-1]}"
  fi
  if [[ -d "$CALLREC_DIR" ]]; then
    for d in "$CALLREC_DIR"/*(N/); do
      if [[ "$d" == *.FAIL ]]; then (( kept_fail++ )); else rm -rf "$d"; (( reaped++ )); fi
    done
    local fdirs=( "$CALLREC_DIR"/*.FAIL(Nom/) )
    (( ${#fdirs} > REC_MAX )) && rm -rf -- "${(@)fdirs[REC_MAX+1,-1]}"
  fi
  (( reaped + kept_fail > 0 )) && echo "=== 🧹 recording retention (nightly): reaped $reaped prior green recording(s), kept $kept_fail failure(s) ===" | tee -a "$LOG"
}

collect_call_recordings() {  # <lane> <exit-code> <since-marker-file> : harvest the
  # merged call-recording*.mp4 files the test fleet wrote DURING this lane (mtime
  # newer than the marker) out of the isolated test profiles, keep per policy, and
  # prune — a direct analog of the .mov handling in rec_run.
  [[ "$REC_CALLS" == "1" ]] || return 0
  local lane="$1" code="$2" marker="$3"
  local profroot="$(vc_data_dir)/profiles"
  [[ -d "$profroot" ]] || return 0
  # Let `find` do the globbing (literal $profroot root) so zsh's nomatch never
  # aborts the run when a profile has no calls/ dir yet. -newer keys off the marker
  # dropped at lane start, so we pick up ONLY this lane's recordings.
  local recs=( "${(@f)$(find "$profroot" -type f -path '*/agent/calls/*' -name 'call-recording*.mp4' -newer "$marker" 2>/dev/null)}" )
  recs=( ${recs:#} )   # drop the empty element find yields when nothing matched
  if (( ${#recs} == 0 )); then
    # Only note the absence on a lane that actually failed — a green lane with no
    # kept recording is the normal keep=fails case, not something to flag.
    [[ "$code" != "0" ]] && echo "=== 🎙️  no call recording produced by '$lane' (bots may have been killed before the merge finished) ===" | tee -a "$LOG"
    return 0
  fi
  if rec_keep_locally "$code"; then
    # In nightly mode, tag a FAILING lane's dir `.FAIL` so reap_prior_recordings
    # keeps it next run (greens have no tag and get reaped).
    local dest="$CALLREC_DIR/${lane}-${STAMP}"
    [[ "$REC_KEEP" == "nightly" && "$code" != "0" ]] && dest="${dest}.FAIL"
    mkdir -p "$dest"
    local f kept=0
    for f in "${recs[@]}"; do
      # Flatten into one dir. Prefix with the PROFILE (unique per bot) AND the callId
      # so two bots never collide — the callId alone isn't enough: both bots in one
      # room fall back to the same room+second callId, so a callId-only name made the
      # second bot's recording overwrite the first (logged "2 files", kept 1).
      local callid; callid="$(basename "$(dirname "$f")")"
      local prof; prof="${f#$profroot/}"; prof="${prof%%/*}"
      cp "$f" "$dest/${prof}__${callid}__$(basename "$f")" 2>/dev/null && (( kept++ ))
    done
    if (( kept > 0 )); then
      echo "=== 🎙️  call recordings kept: $dest ($kept file(s), $(du -sh "$dest" 2>/dev/null | cut -f1)) ===" | tee -a "$LOG"
      # Upload to the shared Drive folder — only for failures (or in all-mode); nightly
      # greens stay local. Best-effort, no-ops cleanly without rclone/the remote.
      local _remote="${VIBECONF_RCLONE_REMOTE:-Vibeconf Shared Files}"
      if rec_upload "$code" && command -v rclone >/dev/null 2>&1 && rclone listremotes 2>/dev/null | grep -qxF "${_remote}:"; then
        if rclone copy "$dest" "${_remote}:${lane}-${STAMP}-calls/" 2>>"$LOG"; then
          # Grab a shareable link to the uploaded FOLDER so the digest can point a
          # red night straight at the call's own audio/video (analog of the .mov link).
          local _clink; _clink="$(rclone link "${_remote}:${lane}-${STAMP}-calls" 2>/dev/null)"
          [[ -n "$_clink" ]] && echo "=== ☁️  call recordings uploaded to Drive: $_clink ===" | tee -a "$LOG" \
            || echo "=== ☁️  call recordings uploaded to Drive: ${lane}-${STAMP}-calls/ ===" | tee -a "$LOG"
          printf '{"ts":"%s","lane":"%s","files":%s,"dir":"%s","link":"%s"}\n' "$STAMP" "$lane" "$kept" "${lane}-${STAMP}-calls" "${_clink:-}" >> "$RESULTS/call-recording-uploads.jsonl"
        else
          echo "=== ⚠️  call-recording Drive upload failed for '$lane' (see log) ===" | tee -a "$LOG"
        fi
      fi
    fi
  fi
  # Always remove the SOURCE recordings this lane produced (kept or not) so the
  # throwaway test profiles don't grow without bound — call videos are large. The
  # kept COPY under $RESULTS survives. Drop the now-empty calls/<id> dirs too.
  for f in "${recs[@]}"; do rm -f "$f" 2>/dev/null; rmdir "$(dirname "$f")" 2>/dev/null; done
  # Prune to newest REC_MAX (mirror the .mov prune): (N)=nullglob, (om)=newest-first,
  # (/)=dirs only. Skipped in nightly mode — there the reap at run-start does the
  # capping (per outcome), and we must NOT drop this run's greens mid-run.
  if [[ "$REC_KEEP" != "nightly" ]]; then
    local dirs=( "$CALLREC_DIR"/*(Nom/) )
    (( ${#dirs} > REC_MAX )) && rm -rf -- "${(@)dirs[REC_MAX+1,-1]}"
  fi
}

rec_run() {  # rec_run <lane> -- <cmd...> : run cmd (tee'd to $LOG), return its exit.
             # VIBECONF_RECORD=1 → also screen-record the lane, keep the .mov per
             # policy. VIBECONF_RECORD_CALLS=1 → also harvest the bots' own
             # per-participant call recordings, independent of the screen recording.
  local lane="$1"; shift
  [[ "${1:-}" == "--" ]] && shift
  # Drop a start marker so collect_call_recordings picks up ONLY the recordings
  # this lane produces (by mtime), not ones an earlier lane left this run.
  local _cr_marker=""
  [[ "$REC_CALLS" == "1" ]] && { _cr_marker="$(mktemp -t vibeconf-cr-${lane} 2>/dev/null)" || _cr_marker=""; }
  local code
  if [[ "$REC" != "1" ]]; then
    "$@" 2>&1 | tee -a "$LOG"
    code=${pipestatus[1]:-$?}
    [[ -n "$_cr_marker" ]] && { collect_call_recordings "$lane" "$code" "$_cr_marker"; rm -f "$_cr_marker"; }
    return $code
  fi
  mkdir -p "$REC_DIR"
  local mov="$REC_DIR/${lane}-${STAMP}.mov"
  screencapture -v -k "$mov" >/dev/null 2>&1 &
  local rpid=$!
  "$@" 2>&1 | tee -a "$LOG"
  code=${pipestatus[1]:-$?}   # `code` was declared local at the top of rec_run
  kill -INT "$rpid" 2>/dev/null; wait "$rpid" 2>/dev/null
  if rec_keep_locally "$code"; then
    # screencapture silently produces NO file when the shell running it lacks Screen
    # Recording permission (the launchd context usually does). Don't claim a recording
    # was "kept" when nothing landed — that sent someone chasing a .mov that never
    # existed. Only claim it for a real (>10KB) file; otherwise say plainly that it
    # failed and why, so the digest/analysis never points at a ghost recording.
    if [[ -s "$mov" ]] && (( $(stat -f%z "$mov" 2>/dev/null || echo 0) > 10240 )); then
      # In nightly mode, tag a FAILING lane's .mov `.FAIL` so reap_prior_recordings
      # keeps it next run (greens have no tag and get reaped).
      [[ "$REC_KEEP" == "nightly" && "$code" != "0" ]] && { mv "$mov" "${mov%.mov}.FAIL.mov" 2>/dev/null && mov="${mov%.mov}.FAIL.mov"; }
      echo "=== 📹 recording kept: $mov ($(du -h "$mov" 2>/dev/null | cut -f1)) ===" | tee -a "$LOG"
      # On a RED lane, pull a few stills and ask what was actually on the screen.
      # A .mov nobody watches is not evidence: the 2026-08-13 night failed with a
      # macOS Automation prompt sitting on the display for the whole lane, and the
      # recording that would have shown it in one frame sat unopened while triage
      # read logs. Synchronous (a few seconds) and never gating — a missing ffmpeg
      # just logs. See scripts/failure-stills.mjs.
      if [[ "$code" != "0" && "${VIBECONF_STILLS:-1}" == "1" ]]; then
        node "$REPO/scripts/failure-stills.mjs" --mov "$mov" --lane "$lane" --stamp "$STAMP" 2>&1 | tee -a "$LOG" || true
      fi
      # Upload the kept recording to Drive + capture a shareable LINK for the digest —
      # only for failures (or in all-mode); nightly greens stay local. Best-effort:
      # needs `rclone` + the configured remote (VIBECONF_RCLONE_REMOTE, default
      # "Vibeconf Shared Files") — no-ops cleanly otherwise (e.g. a dev machine).
      # Braces around the remote name avoid zsh's `:r` modifier eating a spaced name.
      local _remote="${VIBECONF_RCLONE_REMOTE:-Vibeconf Shared Files}"
      if rec_upload "$code" && command -v rclone >/dev/null 2>&1 && rclone listremotes 2>/dev/null | grep -qxF "${_remote}:"; then
        local _base; _base="$(basename "$mov")"
        # ASYNC: background the copy+link so the next lane starts immediately instead of
        # blocking on a multi-hundred-MB Drive push. send_digest → wait_for_uploads joins
        # these (bounded) before reading recording-uploads.jsonl, so links still land in
        # the digest. The .mov is already finalized above, so it's safe to read here; even
        # if the prune below unlinks an older .mov mid-copy, the open fd keeps reading it.
        {
          if rclone copy "$mov" "${_remote}:" 2>>"$LOG"; then
            _link="$(rclone link "${_remote}:${_base}" 2>/dev/null)"
            [[ -n "$_link" ]] && echo "=== ☁️ uploaded to Drive: $_link ===" | tee -a "$LOG"
            printf '{"ts":"%s","lane":"%s","file":"%s","link":"%s"}\n' "$STAMP" "$lane" "$_base" "${_link:-}" >> "$RESULTS/recording-uploads.jsonl"
          else
            echo "=== ⚠️ Drive upload failed for $_base (see log) ===" | tee -a "$LOG"
          fi
        } &
        _UPLOAD_PIDS+=($!)
      fi
    else
      rm -f "$mov"
      echo "=== ⚠️ recording FAILED for '$lane' — screencapture produced no file (Screen Recording permission missing for the launchd shell). No .mov to pull. ===" | tee -a "$LOG"
    fi
  else
    rm -f "$mov"
  fi
  # Prune to newest REC_MAX. (N)=nullglob so an empty dir doesn't raise zsh's "no
  # matches found"; (om)=newest-first. Skipped in nightly mode — the reap at run-start
  # caps per outcome there, and we must NOT drop this run's greens mid-run.
  if [[ "$REC_KEEP" != "nightly" ]]; then
    local recs=( "$REC_DIR"/*.mov(Nom) )
    (( ${#recs} > REC_MAX )) && rm -f -- "${(@)recs[REC_MAX+1,-1]}"
  fi
  # Harvest the bots' per-participant call recordings (independent of the .mov).
  [[ -n "$_cr_marker" ]] && { collect_call_recordings "$lane" "$code" "$_cr_marker"; rm -f "$_cr_marker"; }
  return $code
}

echo "=== meet-test scheduled run $STAMP ===" | tee "$LOG"
echo "node: $(command -v node) $(node -v 2>/dev/null)" | tee -a "$LOG"
echo "pnpm: $(command -v pnpm) $(pnpm -v 2>/dev/null)" | tee -a "$LOG"
# #624 — print the EFFECTIVE watchdog, not the one anybody assumes.
#
# On 2026-08-31 three different values were live at once: 1800 in this script's
# default, 5400 in the repo's plist (raised 2026-08-24), and 2400 on the mini,
# whose LaunchAgent copy predated the change by five days and was never
# reinstalled. Each is discoverable and none is authoritative from wherever you
# happen to be reading, so the effective value has to appear in the artifact
# people actually open.
#
# It is not cosmetic. A watchdog firing 50 minutes early kills the lanes at the
# END of the run, and a killed lane writes nothing — which is how three nights
# of a silently-skipped Linux lane read as "no news" (see the ledger note above).
#
# Reads the same default as the watchdog block below; keep them in step. Says
# where the value came from, because "which of the three is this" was the
# question that cost the time.
_wd="${VIBECONF_GLOBAL_TIMEOUT:-1800}"
echo "watchdog: GLOBAL_TIMEOUT=${_wd}s ($(( _wd / 60 ))m)$([[ -n "${VIBECONF_GLOBAL_TIMEOUT:-}" ]] && echo ' from the environment/plist' || echo ' — SCRIPT DEFAULT, no plist override in effect')$([[ "${VIBECONF_NO_WATCHDOG:-0}" == "1" ]] && echo ' — DISABLED by VIBECONF_NO_WATCHDOG')" | tee -a "$LOG"
[[ "$REC_CALLS" == "1" ]] && echo "=== 🎙️  per-call recording ENABLED (VIBECONF_RECORD_CALL=1) — every test bot records its own call audio/video ===" | tee -a "$LOG"
echo "" | tee -a "$LOG"

# --- Recording preflight (Stan) — a test OF the recording: screencapture silently
# produces NO file when THIS (launchd) shell lacks Screen Recording permission, so
# the keep-on-fail recordings were empty ghosts nobody noticed. Prove up front that
# a real capture lands (>10KB in a 2s grab), record a result line the digest reads,
# and log it — so a broken recorder is REPORTED, not discovered later as empty
# .movs. Only when recording is enabled. Uses the same start→SIGINT→finalize dance
# as rec_run. ---
if [[ "$REC" == "1" ]]; then
  mkdir -p "$REC_DIR"
  _rectest="$REC_DIR/.preflight-$STAMP.mov"
  screencapture -v -k "$_rectest" >/dev/null 2>&1 &
  _rpid=$!
  sleep 2
  kill -INT "$_rpid" 2>/dev/null
  for _ in {1..6}; do kill -0 "$_rpid" 2>/dev/null || break; sleep 0.5; done
  kill -KILL "$_rpid" 2>/dev/null; wait "$_rpid" 2>/dev/null
  _recbytes=$(stat -f%z "$_rectest" 2>/dev/null || echo 0)
  rm -f "$_rectest"
  if (( _recbytes > 10240 )); then
    echo "=== ✅ recording preflight: screencapture OK (${_recbytes} bytes / 2s) ===" | tee -a "$LOG"
    printf '{"ts":"%s","ok":true,"bytes":%s}\n'  "$STAMP" "$_recbytes" >> "$RESULTS/recording-health-results.jsonl"
  else
    # Zero bytes has (at least) two very different causes, so DIAGNOSE rather
    # than assert. The old message named one — "Screen Recording permission is
    # MISSING" — which on 2026-08-19 was simply wrong, and cost a triage session
    # hunting a TCC dialog that never appears for a launchd job anyway. The real
    # cause was CPU starvation: ten orphaned busy-loops had the box at load 35,
    # and `screencapture -v` never finished spinning up inside its 2s window.
    # Permission had been fine the whole time — the preflight was green on the
    # 19 preceding runs, including the night before.
    #
    # A still capture needs the SAME TCC grant but none of the video start-up
    # latency, so it separates the two cleanly: still lands => the grant is
    # present and this was timing/load; still also empty => really permission.
    # NOT a dotfile, unlike the .mov probe above: `screencapture -x` refuses to
    # write a destination whose basename starts with "." ("cannot write file to
    # intended destination") while `-v` accepts one. Copying the .mov naming here
    # made the still probe fail unconditionally, which would have pinned the blame
    # on permission every time — the exact misdiagnosis this block exists to end.
    # THIRD cause, tested FIRST, and the one that bit on 2026-09-02: the
    # destination itself is not writable. Both capture probes write into
    # $REC_DIR, so an unwritable REC_DIR fails them BOTH — which lands in the
    # "still also empty => really permission" branch and blames a TCC grant that
    # is present and fine.
    #
    # Not hypothetical padding. recordings/ had been symlinked onto an external
    # volume the day before, and macOS does not grant a launchd job access to
    # removable volumes without Full Disk Access. Screen Recording was granted
    # the whole time; the WRITES were what got refused. A touch separates "cannot
    # capture" from "cannot write" in one syscall, so it goes before the more
    # exotic explanations rather than after them.
    _wtest="$REC_DIR/.writetest-$STAMP"
    if ! touch "$_wtest" 2>/dev/null; then
      _tgt="$REC_DIR"
      [[ -L "$REC_DIR" ]] && _tgt="$REC_DIR -> $(readlink "$REC_DIR")"
      echo "=== 🔴 recording preflight: screencapture produced ${_recbytes} bytes because THE DESTINATION IS NOT WRITABLE by this (launchd) shell: ${_tgt}. Screen Recording permission is NOT the issue. If that path is on an external volume, the launchd shell needs Full Disk Access — or move it back to the internal disk. ===" | tee -a "$LOG"
      printf '{"ts":"%s","ok":false,"bytes":%s,"cause":"dest-not-writable","dest":"%s"}\n' "$STAMP" "$_recbytes" "$REC_DIR" >> "$RESULTS/recording-health-results.jsonl"
    else
      rm -f "$_wtest"
      _still="$REC_DIR/preflight-still-$STAMP.png"
      screencapture -x "$_still" >/dev/null 2>&1
      _stillbytes=$(stat -f%z "$_still" 2>/dev/null || echo 0)
      rm -f "$_still"
      _load=$(sysctl -n vm.loadavg 2>/dev/null | tr -d '{}' | awk '{print $1}')
      if (( _stillbytes > 0 )); then
        _why="permission is OK (a still capture worked, ${_stillbytes} bytes) — the video recorder did not start inside its 2s window; load average ${_load}"
      else
        _why="a still capture produced nothing either, and the destination IS writable — Screen Recording permission for the launchd shell is the likely cause; load average ${_load}"
      fi
      echo "=== 🔴 recording preflight: screencapture -v produced ${_recbytes} bytes; ${_why}. Kept .mov recordings will be empty. ===" | tee -a "$LOG"
      printf '{"ts":"%s","ok":false,"bytes":%s,"stillBytes":%s,"load":"%s"}\n' "$STAMP" "$_recbytes" "$_stillbytes" "$_load" >> "$RESULTS/recording-health-results.jsonl"
    fi
  fi
  echo "" | tee -a "$LOG"
fi

# Nightly-mode retention: reap the PRIOR run's green recordings (keep its failures)
# before this run produces any of its own. No-op unless VIBECONF_RECORD_KEEP=nightly.
reap_prior_recordings
# Housekeeping (unconditional): prune the per-profile call recordings rec_run's harvest
# never cleaned, and clear the backlog of stray Google Meet tabs in the runner's Chrome.
# Both also run at exit (Chrome via the EXIT trap) so a run leaves the box tidy.
prune_profile_recordings
close_chrome_meet_tabs

# --- Ecosystem preflight. RUNS FIRST, before even the self-update, because its
# whole job is to reframe everything after it: when a dependency is down, the red
# lanes below are CONSEQUENCES, not regressions, and learning that at 3am beats
# reconstructing it the next morning from a screenshot and three runs of version
# numbers (2026-09-01, Upstash).
#
# Before the self-update specifically, so that "GitHub unreachable" is on the
# record as the reason the DMG silently stayed on yesterday's build.
#
# NEVER GATES. It always exits 0 and the run continues regardless — if Redis is
# down the app-local lanes still carry real signal, and letting one flaky 3am DNS
# lookup abort the night is the failure the watchdog note above already warns
# about. The digest carries the warning; the lanes carry on. ---
echo "=== ecosystem preflight ===" | tee -a "$LOG"
node "$REPO/scripts/ecosystem-preflight.mjs" 2>&1 | tee -a "$LOG" || true
lane_done preflight
echo "" | tee -a "$LOG"

# --- Self-update the artifacts before testing (Stan): pull latest `main` so the
# SOURCE lanes test HEAD, and install the latest published DMG so the DMG-meet lane
# tests the current build. Both best-effort — any failure logs and the run
# continues on whatever's already present (never touches the gating exit). Skip all
# of it with VIBECONF_NO_SELFUPDATE=1. ---
if [[ "${VIBECONF_NO_SELFUPDATE:-0}" != "1" ]]; then
  echo "=== self-update: main ===" | tee -a "$LOG"
  git -C "$REPO" fetch origin -q 2>&1 | tee -a "$LOG"
  _before=$(git -C "$REPO" rev-parse HEAD 2>/dev/null)
  git -C "$REPO" pull --ff-only origin main 2>&1 | tee -a "$LOG" || echo "  (pull failed — staying on current checkout)" | tee -a "$LOG"
  _after=$(git -C "$REPO" rev-parse HEAD 2>/dev/null)
  # What changed in the pulled range (empty if the pull was a no-op).
  _changed=""
  [[ -n "$_before" && "$_before" != "$_after" ]] && _changed=$(git -C "$REPO" diff --name-only "$_before" "$_after" 2>/dev/null)
  echo "$_changed" | grep -q '^pnpm-lock.yaml$' && { echo "  root deps changed — pnpm install" | tee -a "$LOG"; (cd "$REPO" && pnpm install) 2>&1 | tee -a "$LOG" || true; }
  # Each sub-package is a SEPARATE install (not a workspace). (Re)install when its
  # lockfile changed in the pulled range OR its node_modules is missing entirely —
  # the latter self-heals a fresh checkout that was never installed. That gap
  # silently broke the codex MCP smoke: the repo move left mcp-server uninstalled,
  # and since no lockfile "changed" (and no-op pulls skip the range diff), nothing
  # ever ran pnpm install for it until it was done by hand.
  for _sub in electron-app mcp-server; do
    if echo "$_changed" | grep -q "^${_sub}/pnpm-lock.yaml\$" || [[ ! -d "$REPO/$_sub/node_modules" ]]; then
      echo "  $_sub deps — pnpm install (lockfile changed or node_modules missing)" | tee -a "$LOG"
      (cd "$REPO/$_sub" && pnpm install) 2>&1 | tee -a "$LOG" || true
    fi
  done

  echo "=== self-update: DMG ===" | tee -a "$LOG"
  # Renamed Dec 2026. An auto-updated Mac keeps the old bundle file name, so
  # read whichever is there; the install below always lands the new name.
  _app="/Applications/Open Meetings.app"
  [[ -d "$_app" ]] || [[ ! -d "/Applications/Vibeconferencing.app" ]] || _app="/Applications/Vibeconferencing.app"
  _installed=$(defaults read "$_app/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null)
  _tag=$(gh release list --repo wanderingstan/openmeetings --limit 1 --json tagName -q '.[0].tagName' 2>/dev/null)
  _latest="${_tag#v}"
  echo "  installed=$_installed latest=$_latest" | tee -a "$LOG"
  if [[ -n "$_latest" && "$_installed" != "$_latest" ]]; then
    _dmg="/tmp/vibeconf-$_tag.dmg"; rm -f "$_dmg"
    if gh release download "$_tag" --repo wanderingstan/openmeetings --pattern '*arm64.dmg' --output "$_dmg" 2>&1 | tee -a "$LOG" && [[ -f "$_dmg" ]]; then
      # Version-gated, so the always-on production app is only restarted on nights a
      # new build actually drops. Quit it → replace the bundle → relaunch it.
      osascript -e 'quit app id "com.vibeconferencing.agent"' 2>/dev/null; sleep 3
      pkill -f "$_app/Contents/MacOS/" 2>/dev/null; sleep 1
      _mp=$(hdiutil attach "$_dmg" -nobrowse -noverify 2>/dev/null | grep -o '/Volumes/[^"]*' | tail -1)
      _new=$(ls -d "$_mp"/*.app 2>/dev/null | head -1)
      if [[ -n "$_mp" && -d "$_new" ]]; then
        rm -rf "$_app" && cp -R "$_new" /Applications/ && _app="/Applications/$(basename "$_new")" && echo "  installed $_latest ✓" | tee -a "$LOG"
        xattr -dr com.apple.quarantine "$_app" 2>/dev/null
        hdiutil detach "$_mp" -quiet 2>/dev/null
      else
        echo "  ✗ mount/copy failed — keeping $_installed" | tee -a "$LOG"
        [[ -n "$_mp" ]] && hdiutil detach "$_mp" -quiet 2>/dev/null
      fi
      open -a "$_app" 2>/dev/null || true  # relaunch the production (default-profile) instance
      rm -f "$_dmg"
    else
      echo "  ✗ DMG download failed — keeping $_installed" | tee -a "$LOG"
    fi
  else
    echo "  already current — no install (production app untouched)" | tee -a "$LOG"
  fi
  echo "" | tee -a "$LOG"
fi

# --- join-route smoke (#105) + tonight's meet room (#122). RUNS FIRST, on purpose.
#
# Two jobs. It covers the /join-call and /call routes through the MCP server —
# nothing else does, which is how #105 shipped and cost most of the Jul 28
# standup. And because /call mints a fresh open Meet via /api/meet/create, it
# hands that room to every lane below via VIBECONF_MEET_ROOM.
#
# Why that matters: the live-call lanes otherwise share one hard-coded room
# (meet-targets.mjs). The day Google reaps it, every lane goes red at once for a
# reason that looks exactly like our bug. Minting per run also exercises the
# create endpoint, which nothing else tested.
#
# Safe to mint here and use later: a minted room stays joinable AFTER
# /api/meet/retire (verified 2026-07-29) — retire releases our quota claim, it
# does not close the room. So this lane leaving does not take the room with it.
#
# FALLBACK: if the mint fails (site down, expired session, network),
# VIBECONF_MEET_ROOM stays empty and resolveTarget falls back to the hard-coded
# room — the lanes below run exactly as they did before. We log which was used,
# so a silent drift to the fallback can't hide a create endpoint that has been
# broken for a month.
#
# The join-route checks themselves are Google-free: they assert the app
# NAVIGATED, never that anyone was admitted. Non-gating for its first nights,
# same as the codex lane; promote once it has a green streak. ---
echo "" | tee -a "$LOG"
echo "=== join-route smoke (#105) $STAMP ===" | tee -a "$LOG"
JOINROUTE_OUT="$(pnpm test:join-route:ci 2>&1)"
JOINROUTE_CODE=$?
echo "$JOINROUTE_OUT" | tee -a "$LOG"
printf '{"ts":"%s","exit":%s,"log":"%s"}\n' "$STAMP" "$JOINROUTE_CODE" "$(basename "$LOG")" \
  >> "$RESULTS/join-route-results.jsonl"
echo "=== join-route exit: $JOINROUTE_CODE (recorded, not gating) ===" | tee -a "$LOG"
lane_done join-route

# --- multi-bot displacement (#518) — two REAL app instances, no Meet.
#
# The only lane that exercises two bots COORDINATING. Everything it asserts is
# decided by our own HTTP layer (who may displace whose wait_for_speech), so
# unlike the live lanes a red here means WE broke something — no Google, no
# admission queue, no #57-style environmental failure.
#
# Recorded, not gating, like every lane except dmg-meet: only that one sets
# $CODE, and quietly adding a second gating lane would change what a red nightly
# means. Deterministic enough to promote later if you want a second primary
# signal — that is a decision, not a default.
#
# Placed here on purpose: seconds long, so it finishes well before the
# experimental fuzz lane can spend the remaining budget (see the lane-ORDER note
# further down). Its result is registered in notify-nightly.mjs — a lane that
# records but never reports is a lane nobody reads.
echo "" | tee -a "$LOG"
echo "=== multi-bot displacement (#518) $STAMP ===" | tee -a "$LOG"
rec_run displacement -- pnpm test:displacement:ci
DISPLACEMENT_CODE=$?
printf '{"ts":"%s","exit":%s,"log":"%s"}\n' "$STAMP" "$DISPLACEMENT_CODE" "$(basename "$LOG")" \
  >> "$RESULTS/displacement-results.jsonl"
echo "=== displacement exit: $DISPLACEMENT_CODE (recorded, not gating) ===" | tee -a "$LOG"
lane_done displacement

MINTED="$(echo "$JOINROUTE_OUT" | grep -oE 'VIBECONF_MINTED_ROOM=[a-z]{3}-[a-z]{4}-[a-z]{3}' | tail -1 | cut -d= -f2)"
if [[ -n "$MINTED" ]]; then
  export VIBECONF_MEET_ROOM="$MINTED"
  echo "=== tonight's meet room: $MINTED (freshly minted via /api/meet/create) ===" | tee -a "$LOG"
  printf '{"ts":"%s","source":"minted","room":"%s"}\n' "$STAMP" "$MINTED" > "$RESULTS/meet-room-source.json"
else
  # ⚠️ EXPOSURE: with no minted room, every live lane runs on the FIXED,
  # publicly-joinable fallback room — its code appears in logs/screenshots, so
  # anyone who sees it could join a live test and interfere. notify-nightly
  # surfaces this in the Telegram digest (and pushes even on a green night).
  # The old message named ONE cause — "sign the test profile into
  # vibeconferencing.com" — and it was wrong twice over. There is no per-profile
  # login to do: vcSessionToken is APP-LEVEL (#366, see config-scope.js), one
  # machine-wide session that every profile inherits, and on this host it is a
  # dedicated project account rather than anyone's personal one. And on
  # 2026-08-19 that session was valid the whole time; the mint never ran because
  # the join-route smoke — whose stdout the room code is scraped from, just
  # above — died on an MCP timeout under CPU starvation.
  #
  # So report what is actually observable here: the smoke's exit code (an empty
  # scrape follows from a failed smoke) and whether the machine-wide session
  # still authenticates. Guessing a cause is what sent triage the wrong way.
  _authstate="unknown (could not reach the site)"
  _me="$(curl -s -m 10 -b "vc_session=$(_vc_session_token)" "$(_website_url)/api/auth/me" 2>/dev/null)"
  case "$_me" in
    *'"authenticated":true'*) _authstate="OK — the machine-wide session still authenticates" ;;
    *'"authenticated":false'*) _authstate="SIGNED OUT — the machine-wide vibeconferencing.com session is gone; sign in once in the app (it is shared by every profile)" ;;
  esac
  echo "=== ⚠️  meet room: FALLING BACK to the SHARED hard-coded room — no VIBECONF_MINTED_ROOM in the join-route smoke output (that smoke exited ${JOINROUTE_CODE}). Live lanes ran on a FIXED, publicly-joinable Meet. Sign-in state: ${_authstate}. ===" | tee -a "$LOG"
  printf '{"ts":"%s","source":"fallback","joinRouteExit":%s,"auth":"%s"}\n' "$STAMP" "$JOINROUTE_CODE" "$_authstate" > "$RESULTS/meet-room-source.json"
fi

# Run the one-shot DMG target — the scheduled run on the always-on Mac mini
# drives the PACKAGED app so it tests the exact artifact an average user runs
# (no source-vs-package fidelity gap). Capture everything, preserve exit code.
# Record WHICH version this lane tests (post self-update) so promote.sh can gate
# a release promotion on "the nightly for THIS exact version was green" (#release).
DMG_VER=$(defaults read "/Applications/Open Meetings.app/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null || defaults read /Applications/Vibeconferencing.app/Contents/Info.plist CFBundleShortVersionString 2>/dev/null || echo unknown)
rec_run dmg-meet -- pnpm test:meet:dmg
CODE=$?   # exit code of the lane (recorded if VIBECONF_RECORD=1)

echo "" | tee -a "$LOG"
echo "=== exit code: $CODE ===" | tee -a "$LOG"

# Pull the harness's SIGNALS summary lines into a one-line JSON history entry.
stalls=$(grep -oE '\([0-9]+ real stall' "$LOG" | tail -1 | grep -oE '[0-9]+' || echo "?")
fails=$(grep -oE 'failed steps: +[0-9]+' "$LOG" | tail -1 | grep -oE '[0-9]+$' || echo "?")
overlaps=$(grep -oE 'cross-bot speak overlaps \(<1.2s\): [0-9]+' "$LOG" | tail -1 | grep -oE '[0-9]+$' || echo "?")

printf '{"ts":"%s","ver":"%s","exit":%s,"stalls":"%s","fails":"%s","overlaps":"%s","log":"%s"}\n' \
  "$STAMP" "$DMG_VER" "$CODE" "$stalls" "$fails" "$overlaps" "$(basename "$LOG")" >> "$RESULTS/results.jsonl"
lane_done dmg-meet

# --- main-source meet regression run (test:meet:ci) — same two-bot meet-test, but
# against the SOURCE checkout on `main` instead of the installed DMG. The DMG run
# above validates the SHIPPED artifact; this catches a regression the moment it
# lands on main, before it's ever cut into a build (the installed beta always lags
# main, so they diverge between releases). Non-gating for now — own results file,
# does NOT touch $CODE — promote into the primary exit once trusted. ---
echo "" | tee -a "$LOG"
echo "=== main-source meet regression (test:meet:ci) $STAMP ===" | tee -a "$LOG"
rec_run main-meet -- pnpm test:meet:ci
MAIN_CODE=$?
mstalls=$(grep -oE '\([0-9]+ real stall' "$LOG" | tail -1 | grep -oE '[0-9]+' || echo "?")
mfails=$(grep -oE 'failed steps: +[0-9]+' "$LOG" | tail -1 | grep -oE '[0-9]+$' || echo "?")
printf '{"ts":"%s","exit":%s,"stalls":"%s","fails":"%s","branch":"main","log":"%s"}\n' \
  "$STAMP" "$MAIN_CODE" "$mstalls" "$mfails" "$(basename "$LOG")" >> "$RESULTS/results-main.jsonl"
echo "=== main-source meet exit: $MAIN_CODE (recorded, not gating) ===" | tee -a "$LOG"
lane_done main-meet

# --- Whiteboard write→read ROUND-TRIP (backend/Upstash) — the DATA-path check
# under whiteboard-e2e: bot A writes via update_whiteboard, bot B reads it back via
# read_whiteboard, cross-instance (they share state only through the backend). No
# screen-share, no vision — so a failure points squarely at the whiteboard store
# (e.g. Upstash throttling), unambiguously. NON-GATING (own results file). ---
echo "" | tee -a "$LOG"
echo "=== whiteboard write/read round-trip (backend/Upstash) $STAMP ===" | tee -a "$LOG"
rec_run wb-roundtrip -- pnpm test:whiteboard-roundtrip:ci
WBRT_CODE=$?
wbfails=$(grep -oE 'failed steps: +[0-9]+' "$LOG" | tail -1 | grep -oE '[0-9]+$' || echo "?")
printf '{"ts":"%s","exit":%s,"fails":"%s","log":"%s"}\n' \
  "$STAMP" "$WBRT_CODE" "$wbfails" "$(basename "$LOG")" >> "$RESULTS/whiteboard-roundtrip-results.jsonl"
echo "=== whiteboard round-trip exit: $WBRT_CODE (recorded, not gating) ===" | tee -a "$LOG"
lane_done wb-roundtrip

# --- Slack backend test (test:slack:ci) — the huddle-fleet analog of the meet test
# (#265). Drives the two SIGNED-IN test-slack profiles through join/speak/hear/chat/
# whiteboard in a real Slack huddle. Non-gating — own results file. Depends on the
# one-time Slack login persisting (scripts/setup-test-profiles.sh --slack); if the
# session lapses this line goes red until it's re-done (that red IS the signal). ---
echo "" | tee -a "$LOG"
echo "=== Slack backend test (#265) $STAMP ===" | tee -a "$LOG"
rec_run slack -- pnpm test:slack:ci
SLACK_CODE=$?
sstalls=$(grep -oE '\([0-9]+ real stall' "$LOG" | tail -1 | grep -oE '[0-9]+' || echo "?")
sfails=$(grep -oE 'failed steps: +[0-9]+' "$LOG" | tail -1 | grep -oE '[0-9]+$' || echo "?")
printf '{"ts":"%s","exit":%s,"stalls":"%s","fails":"%s","log":"%s"}\n' \
  "$STAMP" "$SLACK_CODE" "$sstalls" "$sfails" "$(basename "$LOG")" >> "$RESULTS/slack-results.jsonl"
echo "=== Slack test exit: $SLACK_CODE (recorded, not gating) ===" | tee -a "$LOG"
lane_done slack

# --- Whiteboard SHARE-VERIFY (#267 step 3) — the ONLY lane that proves the
# whiteboard actually RENDERS and reaches viewers, not just that the share toggle
# engaged. Bot A puts a nonce on the board + shares; Bot B screenshots its own
# call view; a `claude -p` VISION read (uses the machine's Claude subscription —
# no API key) asserts the nonce is visible. It exercises the FULL stack: write →
# vibeconferencing.com → Upstash → web-whiteboard render → screen-share → pixels.
# NON-GATING (own results file): it depends on live Meet + the Upstash-backed
# whiteboard, so a throttled backend can red it without the APP being broken —
# the Telegram digest's analysis line explains which. ---
echo "" | tee -a "$LOG"
echo "=== whiteboard end-to-end (#267 step 3) $STAMP ===" | tee -a "$LOG"
rec_run whiteboard-e2e -- pnpm test:whiteboard-e2e:ci
SV_CODE=$?
svfails=$(grep -oE 'failed steps: +[0-9]+' "$LOG" | tail -1 | grep -oE '[0-9]+$' || echo "?")
# Skipped steps ride along in the record (#627). The vision nonce check is the
# only assertion in this lane that a VIEWER saw the share; when its credential is
# missing it now records as skipped rather than as a pass, and the digest has to
# be able to say so — a lane whose result nobody has must not read as green.
svskips=$(grep -oE 'skipped steps: +[0-9]+' "$LOG" | tail -1 | grep -oE '[0-9]+$' || echo "?")
printf '{"ts":"%s","exit":%s,"fails":"%s","skips":"%s","log":"%s"}\n' \
  "$STAMP" "$SV_CODE" "$svfails" "$svskips" "$(basename "$LOG")" >> "$RESULTS/whiteboard-e2e-results.jsonl"
echo "=== whiteboard-e2e exit: $SV_CODE (recorded, not gating) ===" | tee -a "$LOG"
lane_done whiteboard-e2e


# --- Codex MCP wire smoke (#373) — deterministic + tokenless (agent-less fleet
# body + stdio MCP handshake/tools/get_room_info; no GUI interaction beyond app
# launch, so low flake risk). Decoupled from the primary exit like the fuzz
# block for its first nights; writes its own verdict line. PROMOTE into the
# primary exit code once it has a green streak. ---
echo "" | tee -a "$LOG"
echo "=== codex MCP smoke (#373) $STAMP ===" | tee -a "$LOG"
pnpm test:codex:ci 2>&1 | tee -a "$LOG"
CODEX_CODE=${pipestatus[1]:-$?}
printf '{"ts":"%s","exit":%s,"log":"%s"}\n' "$STAMP" "$CODEX_CODE" "$(basename "$LOG")" \
  >> "$RESULTS/codex-smoke-results.jsonl"
echo "=== codex smoke exit: $CODEX_CODE (recorded, not gating) ===" | tee -a "$LOG"
lane_done codex

# --- Linux lane (#329/#324) — the only lane that does not run on this machine.
#
# Starts a DISPOSABLE Linux test box, runs the agent-terminal check on it over
# SSM, stops it again (only if this lane started it — a human may be on it).
#
# VIBECONF_TEST_INSTANCE must name a box we are ALLOWED TO DESTROY. The check
# git-reset --hards the clone, tmux kill-servers, pkills the app and rewrites
# app-level preferences — pointed at the cloud-TA box (#324) it would kill an
# instructor's live agent mid-session, nightly. The lane refuses to run without
# it rather than defaulting to any particular machine.
#
# NOT wrapped in rec_run: that screen-records THIS mac's display, and there is
# nothing of this lane on it. The interesting output is the remote log, which
# the lane tee's here.
#
# It deliberately does NOT run the unit suite: since #363 that runs on
# ubuntu-latest for every PR, so a nightly copy would just repeat CI a day late.
# This covers what no GitHub runner can — Electron under Xvfb, a real call, a
# real agent process in a real terminal.
#
# Decoupled from the primary exit for its first nights, like the codex and fuzz
# blocks above: it depends on AWS reachability and a box that has to boot, so an
# infrastructure hiccup should not turn the whole night red. PROMOTE into the
# primary exit once it has a green streak.
echo "" | tee -a "$LOG"
echo "=== linux agent-terminal lane (#329) $STAMP ===" | tee -a "$LOG"
if command -v aws >/dev/null 2>&1; then
  STAMP="$STAMP" VIBECONF_RESULTS_DIR="$RESULTS" \
    VIBECONF_TEST_INSTANCE="${VIBECONF_TEST_INSTANCE:-}" \
    scripts/nightly-linux-lane.sh 2>&1 | tee -a "$LOG"
  LINUX_CODE=${pipestatus[1]:-$?}
  echo "=== linux lane exit: $LINUX_CODE (recorded, not gating) ===" | tee -a "$LOG"
else
  # Say so rather than skipping into silence: a missing awscli would otherwise
  # present in the digest as "no result", indistinguishable from a lane that
  # never got to run because the night died earlier.
  echo "=== linux lane SKIPPED: no awscli on this machine ===" | tee -a "$LOG"
  printf '{"ts":"%s","exit":75,"fails":1,"note":"awscli not installed on the runner"}\n' \
    "$STAMP" >> "$RESULTS/linux-results.jsonl"
fi
# After the fi, so BOTH branches count as "reported". A deliberate skip that says
# why is a result; only never reaching this line at all is the silent gap.
lane_done linux

# --- Lane ORDER note: the experimental fuzz lane runs LAST, deliberately.
# It used to sit ahead of the codex and linux lanes, and it is both the slowest
# lane and the least deterministic (real agents, an LLM judge, ~7 min). On
# 2026-08-19 it was still running when the 30-min watchdog fired, so codex and
# linux never ran at all — and because they never ran they wrote no results,
# which read as "no news" rather than "not tested". The Linux lane had been
# silently absent for three nights that way.
#
# So the cheap, deterministic, infrastructure-dependent lanes now finish BEFORE
# the experimental one can spend the remaining budget. Reordering is the honest
# fix here; raising VIBECONF_GLOBAL_TIMEOUT alone would just let a growing suite
# keep hiding whichever lane happens to be last.

# --- conversational etiquette (#468). Until now this suite has only ever been
# run by hand, which is how "it passed last night" got said out loud about a
# suite nobody had run.
#
# ONE RULE PER FRESH FLEET, deliberately — see scripts/etiquette-nightly.sh.
# #494 measured a full ten-rule run producing four reds that a reader then had
# to re-test individually to dismiss, on a build where the same rules passed in
# small groups. A nightly whose reds need manual confirmation is the
# impression-based loop the suite was built to replace, with a cron job attached.
# So this pays ~25s of fleet boot per rule to buy a red that means something.
#
# Budgeted rather than open-ended. The watchdog is the wedge-breaker
# (VIBECONF_GLOBAL_TIMEOUT, 5400s on the mini as of 2026-08-31) and a lane that
# ate it would take every lane after it down — which is how the Linux lane went
# missing for three nights. Sizing, measured 2026-08-31: a full run takes ~13.5
# min (03:00:05 -> 03:13:39), so 25 min here still leaves ~50 min of headroom.
#
# Rules the budget cuts off are recorded as "not-run", never as passing.
#
# Recorded, not gating. Needs the minted room, so it runs after join-route.
if [[ -n "${VIBECONF_MEET_ROOM:-}" ]]; then
  echo "" | tee -a "$LOG"
  echo "=== conversational etiquette (#468) $STAMP ===" | tee -a "$LOG"
  # THROUGH rec_run, like every other live-call lane. It was invoked directly
  # until 2026-09-02, so it produced no .mov and no Drive upload — while the log
  # line below said "recorded". A lane whose whole subject is audio TIMING is the
  # one where footage is worth most: the 09-02 failure turned on why an 8s clip
  # registered as 416ms of speech at the peer, which is a question you answer by
  # listening to the call, not by reading a verdict.
  rec_run etiquette -- "$VIBECONF_REPO/scripts/etiquette-nightly.sh" --room "$VIBECONF_MEET_ROOM" --budget-sec 1500
  ETIQ_CODE=$?
  echo "=== etiquette exit: $ETIQ_CODE (recorded, not gating) ===" | tee -a "$LOG"
else
  echo "=== ⚠️  etiquette SKIPPED — no VIBECONF_MEET_ROOM (join-route never minted one) ===" | tee -a "$LOG"
fi
lane_done etiquette

# --- remote log shipping (#619). Runs LATE, on purpose: it asks whether the log
# of THIS run reached the server, so it needs the run to have happened first.
#
# Why a lane and not a unit test: #619 shipped the first few seconds of every
# session and then stopped, silently, for weeks. The pref read `true`, the app
# logged "Remote logging ENABLED", and no error was ever produced because no
# request was ever attempted again. Three investigations died on it (#417, the
# "first ~96 seconds of a 54-minute call" note in session-log.js, and the
# 2026-08-31 report that turned out to have no log behind it). A unit test can
# prove the scheduler reschedules; only a real long session over a real network
# can prove a complete log actually arrived.
#
# It compares the NEWEST line on the server against the newest on disk, because
# the failure is never "no log at all" — it is "only the beginning of the log",
# which a mere is-anything-there check would pass. Recorded, not gating.
echo "" | tee -a "$LOG"
echo "=== remote log shipping check (#619) $STAMP ===" | tee -a "$LOG"
RLOG_OUT="$(node "$VIBECONF_REPO/scripts/check-remote-log-shipping.mjs" --json 2>&1)"
RLOG_CODE=$?
echo "$RLOG_OUT" | tee -a "$LOG"
# Exit 2 is "could not check" (logging off, no credential, API unreachable) and
# is deliberately NOT a pass — a skipped check that reads as green is the exact
# shape of failure this whole file keeps warning about.
print -r -- "$RLOG_OUT" >> "$RESULTS/remote-log-results.jsonl"
echo "=== remote log check exit: $RLOG_CODE (recorded, not gating) ===" | tee -a "$LOG"
lane_done remote-log

# --- EXPERIMENTAL: real-agent fuzzing test (#267 item 5) — NEW, take with a grain
# of salt. Real Claude agents run the 'smoke' mission and an LLM judge grades it.
# Best-effort and DECOUPLED from the primary signal above: the `|| true` means it
# NEVER changes this run's exit code, and it writes its OWN verdict line to
# $RESULTS/agent-fuzz/results.jsonl (so the deterministic dmg result stays clean).
# It self-spawns + tears down its own source-mode fleet. Costs tokens (real agents)
# and depends on the same display-on + unlocked conditions as any live test. Delete
# this block to disable. ---
echo "" | tee -a "$LOG"
echo "=== real-agent fuzz test (experimental, grain of salt) $STAMP ===" | tee -a "$LOG"
# Wrapped in rec_run so the fuzz lane's per-participant call recordings are
# harvested like every other live lane (when VIBECONF_RECORD_CALLS=1, as the mini
# sets). It's the only lane driven by real, non-deterministic agents, so its
# footage is the most useful of any lane when a judge verdict looks off. rec_run
# already tee's to $LOG; keep the `|| true` so this experimental lane still never
# changes the run's exit code.
rec_run fuzz -- node scripts/agent-fuzz-test.mjs --mission smoke --duration 170 || true
lane_done fuzz

# --- Telegram digests — two separate messages to Stan's DM: tonight's test-suite
# results (notify-nightly.mjs) and a real-user call summary (nightly-call-digest.mjs,
# built from the archive scripts/archive-logs.mjs keeps fed on a */20 cron —
# independent of tonight's test run, so a broken test suite never blocks it and
# vice versa). Neither is called inline anymore: send_digest()/send_call_digest()
# run from the EXIT trap (see top), so both fire even when the run is killed
# before reaching here. Disable with VIBECONF_NOTIFY=0. ---

# Keep only the last 30 full logs (history line in results.jsonl is permanent).
ls -1t "$RESULTS"/run-*.log 2>/dev/null | tail -n +31 | xargs rm -f 2>/dev/null || true

exit "$CODE"
