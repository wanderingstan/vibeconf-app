# vc-data-dir.zsh — where the app's data folder is on this Mac right now.
#
# Source it, then call `vc_data_dir`. The folder is "Open Meetings" since #1006,
# but a Mac that hasn't launched the renamed app yet still keeps everything in
# "Vibeconferencing", and the app moves it on first launch
# (electron-app/data-folder-migration.js).
#
# The app moves it only while "Open Meetings" holds no profiles/ or config.json.
# So a test script must NOT create the new folder on an unmigrated Mac: that
# makes the app skip the move and start every bot signed out. Writing into the
# old folder instead is safe, because the move carries it over.
#
#   new folder exists           → new (already moved, or a fresh machine)
#   only the old one is a real dir → old (not moved yet)
#   neither                     → new (a fresh machine)

vc_data_dir() {
  local base="$HOME/Library/Application Support"
  local new="$base/Open Meetings" old="$base/Vibeconferencing"
  if [[ ! -e "$new" && -d "$old" && ! -L "$old" ]]; then
    print -r -- "$old"
  else
    print -r -- "$new"
  fi
}
