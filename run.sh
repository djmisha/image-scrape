#!/usr/bin/env bash
# Keep-alive wrapper: restarts index.js after a crash, stops on clean exit (done / STOP_AT / SIGTERM).
set -u
cd "$(dirname "$0")"
mkdir -p logs state
if [ -f .env ]; then set -a; . ./.env; set +a; fi

KEEPAWAKE=()
if [ "$(uname)" = "Darwin" ]; then KEEPAWAKE=(caffeinate -is); fi

while true; do
  LOG="logs/run-$(date +%Y%m%d).log"
  "${KEEPAWAKE[@]}" node index.js "$@" >>"$LOG" 2>&1
  code=$?
  if [ "$code" -eq 0 ]; then
    echo "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"level\":\"info\",\"event\":\"wrapper_done\"}" >>"$LOG"
    exit 0
  fi
  echo "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"level\":\"warn\",\"event\":\"wrapper_restart\",\"code\":$code}" >>"$LOG"
  sleep 60
done
