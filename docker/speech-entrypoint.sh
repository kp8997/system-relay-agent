#!/bin/sh
# Plan 46: starts whisper.cpp's server on the shared Unix socket.
set -eu

SOCKET="${SPEECH_SOCKET:-/run/relay-speech/whisper.sock}"
# A socket left by the previous container would make the bind fail.
rm -f "$SOCKET"

exec /usr/local/bin/whisper-server \
  --host "$SOCKET" \
  --model /models/model.bin \
  --language en \
  --threads "${SPEECH_THREADS:-3}" \
  --no-timestamps \
  --flash-attn
