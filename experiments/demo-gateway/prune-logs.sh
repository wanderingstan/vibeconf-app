#!/bin/bash
# prune-logs.sh: keep the hosted box's call logs for 30 days, then delete them.
#
# The website's privacy page (vibeconferencing.com/privacy) promises that call
# logs on the hosted bot are kept "up to 30 days, then deleted". Until this
# existed, the box kept them indefinitely (back to November 2026). deploy.sh
# installs it as a daily cron job for the ubuntu user.
#
# What it removes, each file once it is older than KEEP_DAYS:
#   - the bots' session logs: ~/.config/{Open Meetings,Vibeconferencing}/profiles/*/logs/
#   - call screenshots the bots saved: /tmp/vibeconf-screenshots/
#   - the gateway's log: gateway.log is one growing file, so it is rotated
#     daily and rotated copies older than KEEP_DAYS are deleted.
#
# Never touched: ~/demo-gateway/kept-logs/. The gateway saves there the
# call-log slices of the people KEEP_LOGS_FOR names (the team's own
# accounts), which are kept indefinitely. See KEEP_LOGS_FOR in gateway.mjs.
#
# Usage: prune-logs.sh [--dry-run]     (HOME and KEEP_DAYS can be overridden, for testing)
set -euo pipefail
KEEP_DAYS="${KEEP_DAYS:-30}"
DRY=0; [ "${1:-}" = "--dry-run" ] && DRY=1
GW_DIR="${GW_DIR:-$HOME/demo-gateway}"
SHOTS="${SHOTS:-/tmp/vibeconf-screenshots}"

prune() { # prune <dir>: delete regular files older than KEEP_DAYS, then empty subfolders
  local dir="$1"
  [ -d "$dir" ] || return 0
  if [ $DRY = 1 ]; then
    find "$dir" -type f -mtime +"$KEEP_DAYS" -print
  else
    find "$dir" -type f -mtime +"$KEEP_DAYS" -print -delete
    find "$dir" -mindepth 1 -type d -empty -delete
  fi
}

shopt -s nullglob
for logs in "$HOME/.config/Open Meetings/profiles/"*/logs "$HOME/.config/Vibeconferencing/profiles/"*/logs; do
  prune "$logs"
done
prune "$SHOTS"

# gateway.log: run.sh appends to it (>>), so copy-then-truncate is safe while
# the gateway keeps writing. One copy per day, named by date.
#
# First run: gateway.log holds everything since the gateway started, and its
# lines carry no dates, so the old part can't be told from the last 30 days.
# Keeping it for 30 more days would break the promise for that long, so the
# backlog is emptied once, and daily rotation starts from there.
if [ -s "$GW_DIR/gateway.log" ] && [ ! -d "$GW_DIR/old-logs" ]; then
  if [ $DRY = 1 ]; then
    echo "would empty the gateway.log backlog (first run)"
  else
    : > "$GW_DIR/gateway.log"
    mkdir -p "$GW_DIR/old-logs"
    echo "emptied the gateway.log backlog (first run)"
  fi
fi
if [ -s "$GW_DIR/gateway.log" ]; then
  out="$GW_DIR/old-logs/gateway-$(date +%Y-%m-%d).log"
  if [ $DRY = 1 ]; then
    echo "would rotate $GW_DIR/gateway.log -> $out"
  elif [ ! -e "$out" ]; then
    mkdir -p "$GW_DIR/old-logs"
    cp -p "$GW_DIR/gateway.log" "$out" && : > "$GW_DIR/gateway.log"
  fi
fi
prune "$GW_DIR/old-logs"
