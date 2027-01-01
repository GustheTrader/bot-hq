#!/usr/bin/env bash
# Installs OpenSky's command line for the bots (server/src/opensky.ts): one fixed release, checked by commit, with no
# package install scripts run. Usage: install-opensky.sh [folder]   (default /opt/opensky)
set -euo pipefail
DIR="$(realpath -m "${1:-/opt/opensky}")"
# The Node that scripts/install-on-computer.sh installs, where there is one.
export PATH="/opt/hq/node/bin:$PATH"
TAG=v0.9.22
COMMIT=73c2d1f154dba102e08976300aff4f259f5221ff

[ "$(cat "$DIR/.commit" 2>/dev/null || true)" = "$COMMIT" ] && { echo "OpenSky $TAG is already in $DIR"; exit 0; }
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl -fsSL --max-time 120 "https://codeload.github.com/saadkamal/opensky/tar.gz/$COMMIT" | tar -xz -C "$tmp" --strip-components=1
cd "$tmp"
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
new="$DIR.new"
rm -rf "$new"
mkdir -p "$new"
cp -r app bin node_modules package.json LICENSE "$new/"
chmod -R a+rX,go-w "$new"
node "$new/bin/opensky-cli.js" --help >/dev/null
echo "$COMMIT" > "$new/.commit"
rm -rf "$DIR.old"
if [ -e "$DIR" ]; then mv "$DIR" "$DIR.old"; fi
mv "$new" "$DIR"
echo "OpenSky $TAG installed in $DIR"
