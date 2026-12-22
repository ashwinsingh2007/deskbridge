#!/bin/sh
# Build the server and run it as a launchd agent that starts at login and restarts if it stops.
set -eu
DIR="$(cd "$(dirname "$0")/.." && pwd)"
NODE="$(command -v node)"
PLIST="$HOME/Library/LaunchAgents/dev.deskbridge.plist"

[ -f "$DIR/config.json" ] || { echo "Create $DIR/config.json first (see config.example.json)."; exit 1; }
grep -q passwordHash "$DIR/config.json" || { echo "Run 'npm run set-password' first."; exit 1; }

(cd "$DIR" && npm run build >/dev/null)
mkdir -p "$HOME/.deskbridge" "$HOME/Library/LaunchAgents"
sed -e "s#__NODE__#$NODE#g" -e "s#__DIR__#$DIR#g" -e "s#__HOME__#$HOME#g" -e "s#__PATH__#$PATH#g" \
  "$DIR/deploy/deskbridge.plist.template" > "$PLIST"

launchctl bootout "gui/$(id -u)/dev.deskbridge" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Running. Logs: ~/.deskbridge/server.log  Stop: launchctl bootout gui/$(id -u)/dev.deskbridge"
