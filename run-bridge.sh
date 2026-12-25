#!/bin/zsh
# Usage: ./run-bridge.sh          -> HTTP on the Tailscale IP + `tailscale serve` (tailnet-only HTTPS) for the PWA (default)
#        ./run-bridge.sh --http  -> HTTP on the Tailscale IP only (no HTTPS proxy)
# Never uses `tailscale funnel` (that would expose it to the public internet).
cd "$(dirname "$0")/bridge" || exit 1
[[ -d ../node_modules/ws ]] || (cd .. && npm ci --omit=dev --no-audit --no-fund) || { echo "npm ci failed: the bridge needs its dependencies (ws)"; exit 1; }  # first run after pulling the WebSocket transport
# Device mode: if ../device.conf exists, this computer is a DEVICE of a coordinator (see coordinator-main.mjs) instead of serving the PWA itself:
# no listener and no `tailscale serve`; it dials out and logs in with this computer's Tailscale identity. Runs (the detached runner processes
# and their logs in ../runs) are adopted exactly as after any other restart. Delete device.conf to go back to the standalone bridge below.
# device.conf holds shell assignments such as:  CR_COORDINATOR=wss://claude-omscloset.<tailnet>.ts.net/device   CR_DEVICE_NAME="MacBook Pro"
if [[ -f ../device.conf ]]; then
  set -a; source ../device.conf; set +a
  exec node device-main.mjs
fi
if [[ "$1" != "--http" ]]; then  # HTTPS (tailscale serve) is the default so the phone PWA works under the LaunchAgent; pass --http for Tailscale-IP-only
  export SERVE_LOOPBACK=1
  # At login Tailscale may not be ready yet, so retry for ~2 minutes instead of failing once.
  served=0
  for i in {1..24}; do
    if tailscale serve --bg --https=443 http://127.0.0.1:${PORT:-7878} >/dev/null 2>&1; then served=1; break; fi
    echo "tailscale serve attempt $i failed; retrying in 5s"; sleep 5
  done
  if (( served )); then
    echo "PWA (tailnet-only HTTPS): https://$(tailscale status --json 2>/dev/null | python3 -c 'import sys,json;print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))')"
  else
    echo "tailscale serve failed (enable HTTPS certs in the Tailscale admin console?)"
  fi
fi
node server.mjs
