#!/bin/zsh
# migrate-to-open-meetings.command: tidy a Mac up after Vibeconferencing became
# Open Meetings (Dec 2026). Double-click it in Finder.
#
# The app moves your bots itself: the first time Open Meetings starts, it asks
# "Move my bots?" and moves the data folder. What it can't do to itself while
# running is rename its own app bundle. A Mac that auto-updated keeps the file
# name /Applications/Vibeconferencing.app even though the app inside is Open
# Meetings. This script:
#
#   1. quits the app (by bundle id, whatever its file is called);
#   2. renames /Applications/Vibeconferencing.app to "Open Meetings.app", or,
#      if both exist, moves the old one to the Trash (recoverable);
#   3. opens Open Meetings, which then offers to move your bots.
#
# Safe to run twice. It deletes nothing: the Trash keeps the old app, and the
# data folder is moved by the app, which leaves a link at the old path.

set -u
BUNDLE_ID="com.vibeconferencing.agent"
OLD="/Applications/Vibeconferencing.app"
NEW="/Applications/Open Meetings.app"

say() { print -r -- "$*"; }

version_of() { defaults read "$1/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null || echo "?"; }
name_of() { defaults read "$1/Contents/Info.plist" CFBundleName 2>/dev/null || echo "?"; }

say "Open Meetings: tidying up after the rename"
say ""

if [[ ! -d "$OLD" && ! -d "$NEW" ]]; then
  say "Neither $OLD nor $NEW is installed."
  say "Download Open Meetings from the website, drag it to Applications, and open it."
  read -r "?Press Return to close."
  exit 1
fi

# 1. Quit, gently first.
if pgrep -f "/Contents/MacOS/(Vibeconferencing|Open Meetings)" >/dev/null 2>&1; then
  say "Quitting the app..."
  osascript -e "tell application id \"$BUNDLE_ID\" to quit" >/dev/null 2>&1
  for i in {1..20}; do
    pgrep -f "/Contents/MacOS/(Vibeconferencing|Open Meetings)" >/dev/null 2>&1 || break
    sleep 0.5
  done
  if pgrep -f "/Contents/MacOS/(Vibeconferencing|Open Meetings)" >/dev/null 2>&1; then
    say "The app is still running (a bot may be in a call). Quit it from the menu bar, then run this again."
    read -r "?Press Return to close."
    exit 1
  fi
fi

# 2. One app, under the new name.
if [[ -d "$OLD" && -d "$NEW" ]]; then
  say "Both are installed: $NEW ($(version_of "$NEW")) and $OLD ($(version_of "$OLD"))."
  say "Moving the old Vibeconferencing.app to the Trash..."
  osascript -e "tell application \"Finder\" to delete POSIX file \"$OLD\"" >/dev/null 2>&1 \
    && say "  done (it's in the Trash if you need it)." \
    || say "  couldn't; drag $OLD to the Trash yourself."
elif [[ -d "$OLD" ]]; then
  if [[ "$(name_of "$OLD")" == "Open Meetings" ]]; then
    say "Renaming Vibeconferencing.app to Open Meetings.app ($(version_of "$OLD"))..."
    if mv "$OLD" "$NEW"; then
      say "  done."
    else
      say "  couldn't rename it (permissions?). Rename it in Finder instead."
      read -r "?Press Return to close."
      exit 1
    fi
  else
    say "$OLD is still the old Vibeconferencing ($(version_of "$OLD")), not Open Meetings."
    say "Update it first (app menu > Check for Updates), or install Open Meetings from the website,"
    say "then run this again."
    read -r "?Press Return to close."
    exit 1
  fi
else
  say "Already tidy: $NEW ($(version_of "$NEW"))."
fi

# 3. Open it: on first start it offers to move your bots over.
say ""
say "Opening Open Meetings. If it asks, choose \"Move my bots\"."
open "$NEW"
sleep 1
say "All set. You can close this window."
