#!/bin/sh
# Create a named Cloudflare Tunnel for the bridge, point the hostname at it, and run it at login.
# Run `cloudflared tunnel login` once before this.
set -eu
HOST="${1:?usage: setup-tunnel.sh bridge.example.com [port]}"
PORT="${2:-8787}"
NAME="deskbridge"
CF="$(command -v cloudflared || echo "$HOME/.local/bin/cloudflared")"

[ -f "$HOME/.cloudflared/cert.pem" ] || { echo "Run '$CF tunnel login' first."; exit 1; }

if ! "$CF" tunnel info "$NAME" >/dev/null 2>&1; then
  "$CF" tunnel create "$NAME"
fi
ID="$("$CF" tunnel info -o json "$NAME" | sed -n 's/.*"id": *"\([0-9a-f-]\{36\}\)".*/\1/p' | head -1)"
[ -n "$ID" ] || { echo "Could not read the tunnel id."; exit 1; }

"$CF" tunnel route dns --overwrite-dns "$NAME" "$HOST"

cat > "$HOME/.cloudflared/config.yml" <<YML
tunnel: $ID
credentials-file: $HOME/.cloudflared/$ID.json
ingress:
  - hostname: $HOST
    service: http://127.0.0.1:$PORT
  - service: http_status:404
YML

# Runs as a LaunchAgent for this user (no sudo), starting at login.
"$CF" service install 2>/dev/null || echo "Service may already be installed; restarting it."
launchctl kickstart -k "gui/$(id -u)/com.cloudflare.cloudflared" 2>/dev/null || true
echo "Tunnel $NAME ($ID) -> https://$HOST -> http://127.0.0.1:$PORT"
