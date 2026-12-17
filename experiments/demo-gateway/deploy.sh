#!/bin/bash
# Deploy the demo gateway to vibeconf-stan, but only when no bot is in a
# session: sessions live in memory, so a restart ends every live call.
# Usage: experiments/demo-gateway/deploy.sh [--wait]   (--wait: wait for a free moment, up to 30 min)
set -euo pipefail
K=~/.ssh/vibeconf-ta.pem; H=ubuntu@3.17.181.198; D="$(cd "$(dirname "$0")" && pwd)"
busy() {
  ssh -i $K $H 'set -a; . ~/demo-gateway/env; curl -s 127.0.0.1:8787/admin/pool -H "Authorization: Bearer $ADMIN_TOKEN"' < /dev/null \
    | python3 -c 'import sys,json;print(any(b["session"] for b in json.load(sys.stdin)["bots"]))'
}
for i in $(seq 1 120); do
  [ "$(busy)" = "False" ] && break
  [ "${1:-}" = "--wait" ] || { echo "A bot is in a live session: not deploying (use --wait)."; exit 1; }
  sleep 15
done
[ "$(busy)" = "False" ] || { echo "Still busy after 30 min: not deploying."; exit 1; }
scp -q -i $K "$D/gateway.mjs" "$D/prompt.md" $H:demo-gateway/
scp -q -i $K "$D/../../mcp-server/tool-annotations.js" $H:demo-gateway/tool-annotations.mjs
scp -q -i $K "$D/../../mcp-server/participants.js" $H:demo-gateway/participants.mjs
# The privacy page promises call logs are kept 30 days at most: a daily cron
# job deletes older ones (see prune-logs.sh). Installed once, run now as well.
scp -q -i $K "$D/prune-logs.sh" $H:demo-gateway/
ssh -i $K $H 'chmod +x ~/demo-gateway/prune-logs.sh
  line="17 4 * * * $HOME/demo-gateway/prune-logs.sh >> $HOME/demo-gateway/prune-logs.out 2>&1"
  (crontab -l 2>/dev/null | grep -v "demo-gateway/prune-logs.sh"; echo "$line") | crontab -
  ~/demo-gateway/prune-logs.sh | tail -3' < /dev/null
ssh -i $K $H 'pkill -f "demo-gateway/gateway[.]mjs"; sleep 1' < /dev/null || true
ssh -f -n -i $K $H 'cd ~/demo-gateway && setsid ./run.sh >> gateway.log 2>&1 < /dev/null &' > /dev/null 2>&1
sleep 8
ssh -i $K $H 'grep "listening on" ~/demo-gateway/gateway.log | tail -1' < /dev/null
