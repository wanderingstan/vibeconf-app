#!/bin/bash
# vibeconf-box-update.sh — update a cloud box to a released version, and make
# sure the app actually starts on boot.
#
#   scripts/vibeconf-box-update.sh                    # default box, latest release
#   scripts/vibeconf-box-update.sh cloud-ta           # a specific box
#   scripts/vibeconf-box-update.sh cloud-ta v0.8.42   # a specific version
#   scripts/vibeconf-box-update.sh --force ...        # even if a gateway bot is in a call
#
# WHY A SCRIPT: updating a box by hand is three commands, two of which have a
# silent wrong answer.
#
#   * `dpkg -i` instead of `apt install ./x.deb` upgrades the app but SKIPS
#     Recommends, so the box gets the new build without espeak-ng and the bot
#     is mute with nothing in the output saying why (#482).
#   * The systemd unit is easy to forget entirely. The TA box ran for weeks
#     without it: every service EXCEPT the app came back on boot, so a rebooted
#     box showed a working VNC view of an empty desktop.
#
# The .deb comes straight from the GitHub release — the repo is public, so the
# box curls it directly rather than us shuttling 108MB through SSM (whose
# output cap is ~24KB).
#
# THE APP'S FOLDER IS READ, NOT ASSUMED. The rename (#1006) moves the install
# from /opt/Vibeconferencing to "/opt/Open Meetings" (with a space), and on the
# hosted box (#971) that path lives in three places, not one:
#
#   * the unit, refreshed on every run;
#   * a drop-in, /etc/systemd/system/vibeconf-app.service.d/*.conf, that
#     overrides ExecStart (vibeconf-stan's hosted.conf adds --disable-gpu). A
#     stale one wins over the unit, and the app crash-loops on 203/EXEC;
#   * the demo gateway's ~/demo-gateway/run.sh, which runs gateway.mjs on the
#     app's own Electron and spawns the MCP server from its resources.
#
# So after the install the folder comes from `dpkg -L`, and every ExecStart
# that runs the app, and the gateway's paths, are pointed at it.
#
# A box running the demo gateway keeps its sessions in memory: restarting the
# app or the gateway ends every live call. So the update refuses while a
# gateway bot is in a session, unless --force.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
FORCE=0
ARGS=()
for a in "$@"; do
  if [ "$a" = "--force" ]; then FORCE=1; else ARGS+=("$a"); fi
done
BOX="${ARGS[0]:-${VIBECONF_BOX:-vibeconf-stan}}"
VERSION="${ARGS[1]:-}"
REPO="wanderingstan/openmeetings"

if [ -z "$VERSION" ]; then
  VERSION=$(gh release list --repo "$REPO" --limit 1 --json tagName --jq '.[0].tagName') \
    || { echo "could not read the latest release (is gh authenticated?)" >&2; exit 1; }
fi
NUM="${VERSION#v}"
URL="https://github.com/$REPO/releases/download/$VERSION/vibeconferencing-agent_${NUM}_amd64.deb"

echo "box     : $BOX" >&2
echo "version : $VERSION" >&2
echo "deb     : $URL" >&2
echo >&2

UNIT_B64=$(base64 < "$HERE/systemd/vibeconf-app.service" | tr -d '\n')

# The remote script is a QUOTED heredoc, so it reads exactly as it runs on the
# box; the few local values it needs go ahead of it as plain assignments. It
# goes through --run, which base64s it, so quoting and newlines survive.
read -r -d '' BODY <<'REMOTE'
set -e
echo "--- before"
dpkg-query -W -f='  installed: ${Version}\n' vibeconferencing-agent 2>/dev/null || echo "  installed: (none)"

# The demo gateway (#971), if this box runs one. Its sessions live in memory.
GW="$HOME/demo-gateway"
HAS_GW=0
[ -x "$GW/run.sh" ] && HAS_GW=1
if [ $HAS_GW = 1 ]; then
  busy=$( (set -a; . "$GW/env" 2>/dev/null; curl -s --max-time 5 127.0.0.1:8787/admin/pool \
      -H "Authorization: Bearer ${ADMIN_TOKEN:-}") \
    | python3 -c 'import sys, json
try: print(any(b.get("session") for b in json.load(sys.stdin)["bots"]))
except Exception: print("unknown")')
  echo "  gateway: a bot in a session: $busy"
  if [ "$busy" = "True" ] && [ "$FORCE" != 1 ]; then
    echo "A gateway bot is in a live call: not updating (wait, or pass --force)." >&2
    exit 3
  fi
fi

echo "--- fetching $(basename "$URL")"
cd /tmp
curl -fsSL -o vibeconf-update.deb "$URL"
ls -l vibeconf-update.deb | awk '{print "  " $5 " bytes"}'

echo "--- stopping the app so the upgrade is not racing a live process"
sudo systemctl stop vibeconf-app 2>/dev/null || true
# Any app folder, old name or new. This also stops the gateway, which runs on
# the app's Electron; it is started again at the end.
sudo pkill -f '/vibeconferencing-agent' 2>/dev/null || true
sleep 2

echo "--- installing with apt (NOT dpkg -i — Recommends must be honoured)"
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q /tmp/vibeconf-update.deb 2>&1 | tail -3

# Where the package put the app: /opt/Vibeconferencing before #1006,
# "/opt/Open Meetings" after.
BIN=$(dpkg -L vibeconferencing-agent | grep -E '^/opt/[^/]+/vibeconferencing-agent$' | head -1)
[ -n "$BIN" ] || { echo "could not find the app binary in the package" >&2; exit 4; }
APPDIR=$(dirname "$BIN")
echo "  app: $BIN"

echo "--- installing/refreshing the systemd unit"
echo "$UNIT_B64" | base64 -d | sudo tee /etc/systemd/system/vibeconf-app.service >/dev/null

# Point every ExecStart that runs the app (the unit and any drop-in) at the
# installed binary. Other ExecStart lines, and the blank "ExecStart=" a
# drop-in uses to clear the unit's, are left alone.
sudo env BIN="$BIN" python3 - /etc/systemd/system/vibeconf-app.service \
    /etc/systemd/system/vibeconf-app.service.d/*.conf <<'PY'
import os, re, sys
b = os.environ["BIN"]
def fix(m):
    if not m.group(2).strip('"').endswith("/vibeconferencing-agent"):
        return m.group(0)
    return m.group(1) + '"' + b + '"'
for p in sys.argv[1:]:
    if not os.path.isfile(p):
        continue
    s = open(p).read()
    n = re.sub(r'^(ExecStart=)("[^"]*"|[^ \n]+)', fix, s, flags=re.M)
    if n != s:
        open(p, "w").write(n)
        if not p.endswith("/vibeconf-app.service"):
            print("  repointed ExecStart in " + p)
PY
sudo systemctl daemon-reload
sudo systemctl enable vibeconf-app.service 2>&1 | tail -1

if [ $HAS_GW = 1 ]; then
  echo "--- pointing the gateway's run.sh at $APPDIR"
  cp "$GW/run.sh" "$GW/run.sh.bak-$(date +%Y%m%d%H%M)"
  APPDIR="$APPDIR" python3 - "$GW/run.sh" <<'PY'
import os, re, sys
d, p = os.environ["APPDIR"], sys.argv[1]
s = open(p).read()
n = re.sub(r'"?/opt/[^/"]+/(vibeconferencing-agent|resources/mcp-server)"?',
           lambda m: '"' + d + "/" + m.group(1) + '"', s)
if n != s:
    open(p, "w").write(n)
PY
  bash -n "$GW/run.sh" || { echo "run.sh no longer parses: restore $GW/run.sh.bak-*" >&2; exit 5; }
fi

sudo systemctl restart vibeconf-app.service
sleep 12

if [ $HAS_GW = 1 ]; then
  echo "--- starting the gateway"
  pkill -f 'demo-gateway/gateway[.]mjs' 2>/dev/null || true
  (cd "$GW" && setsid ./run.sh >> gateway.log 2>&1 < /dev/null &)
  sleep 10
fi

echo "--- after"
dpkg-query -W -f='  installed: ${Version}\n' vibeconferencing-agent
printf '  espeak-ng: %s\n' "$(command -v espeak-ng || echo ABSENT)"
for s in xvfb x11vnc novnc vibeconf-app; do
  printf '  %-13s %s / %s\n' "$s" "$(systemctl is-active $s)" "$(systemctl is-enabled $s 2>/dev/null)"
done
systemctl cat vibeconf-app 2>/dev/null | grep -E '^ExecStart=.+' | tail -1 | sed 's/^/  effective /'
if [ $HAS_GW = 1 ]; then
  grep -E 'MCP_DIR|^exec' "$GW/run.sh" | sed 's/^/  gateway: /'
  printf '  gateway: %s\n' "$(pgrep -f 'demo-gateway/gateway[.]mjs' >/dev/null && echo running || echo NOT RUNNING)"
  grep 'listening on' "$GW/gateway.log" | tail -1 | sed 's/^/  /'
fi
rm -f /tmp/vibeconf-update.deb
REMOTE

SCRIPT="URL='$URL'
FORCE='$FORCE'
UNIT_B64='$UNIT_B64'
$BODY"

if [ -n "${VIBECONF_BOX_UPDATE_PRINT:-}" ]; then
  printf '%s\n' "$SCRIPT"   # dry run: show the remote script, change nothing
  exit 0
fi

VIBECONF_BOX="$BOX" bash "$HERE/vibeconf-attach.sh" --run "$SCRIPT"
