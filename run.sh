#!/usr/bin/env bash
# Keep-alive wrapper: restarts index.js after a crash, stops on clean exit (done / STOP_AT / --limit / signal).
set -u
cd "$(dirname "$0")"
mkdir -p logs state
if [ -f .env ]; then set -a; . ./.env; set +a; fi

# Single instance: hold an exclusive lock for the life of the wrapper.
exec 9>state/run.lock
if ! flock -n 9; then
  echo "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"level\":\"warn\",\"event\":\"wrapper_already_running\"}" >>"logs/run-$(date +%Y%m%d).log"
  exit 0
fi

KEEPAWAKE=()
if [ "$(uname)" = "Darwin" ]; then KEEPAWAKE=(caffeinate -is); fi

stop=0
child=0
trap 'stop=1; [ "$child" -ne 0 ] && kill -TERM "$child" 2>/dev/null' TERM INT

while true; do
  LOG="logs/run-$(date +%Y%m%d).log"
  "${KEEPAWAKE[@]}" node index.js "$@" >>"$LOG" 2>&1 &
  child=$!
  wait "$child"; code=$?
  while kill -0 "$child" 2>/dev/null; do wait "$child"; code=$?; done
  child=0
  if [ "$stop" -eq 1 ] || [ "$code" -eq 0 ] || [ "$code" -eq 130 ] || [ "$code" -eq 143 ]; then
    echo "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"level\":\"info\",\"event\":\"wrapper_done\",\"code\":$code}" >>"$LOG"
    exit 0
  fi
  echo "{\"ts\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"level\":\"warn\",\"event\":\"wrapper_restart\",\"code\":$code}" >>"$LOG"
  sleep 60 & wait $!
done
