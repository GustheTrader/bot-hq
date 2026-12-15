#!/bin/sh
# Kokoro's model (fp32, 310 MB; KOKORO_MODEL=kokoro-v1.0.int8.onnx for the 88 MB one) and voices for speech_server.py. Whisper models download themselves on first use.
set -e
DIR="${KOKORO_DIR:-$(dirname "$0")/models}"
mkdir -p "$DIR"
BASE=https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0
for f in "${KOKORO_MODEL:-kokoro-v1.0.onnx}" voices-v1.0.bin; do
  if [ ! -s "$DIR/$f" ]; then
    curl -fsSL -o "$DIR/$f.part" "$BASE/$f"
    mv -f "$DIR/$f.part" "$DIR/$f"
  fi
done
ls -la "$DIR"
