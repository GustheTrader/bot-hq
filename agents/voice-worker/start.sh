#!/bin/sh
# Start one part of the voice stack: `start.sh speech` (speech_server.py) or `start.sh worker` (worker.py).
# Reads settings from $VOICE_ENV (default /etc/bothq-voice/env) when it exists. See README.md.
set -e
cd "$(dirname "$0")"
ENV_FILE="${VOICE_ENV:-/etc/bothq-voice/env}"
if [ -f "$ENV_FILE" ]; then set -a; . "$ENV_FILE"; set +a; fi
PY="${VOICE_PYTHON:-.venv/bin/python}"
case "$1" in
  speech) exec "$PY" speech_server.py ;;
  worker) exec "$PY" worker.py start ;;
  *) echo "usage: $0 speech|worker" >&2; exit 2 ;;
esac
