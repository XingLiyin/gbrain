#!/bin/bash
# Run the built-in retention phase once at startup and daily thereafter.
# The phase uses purge.retention_hours (72 hours by default).
set -u

while true; do
  echo "[purge-loop] Running daily retention cleanup"
  gbrain dream --phase purge --json || echo "[purge-loop] purge reported failures (exit $?)" >&2
  sleep 86400
done
