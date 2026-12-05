#!/bin/bash
# Opens the OWNER's login window (login.mjs) under a transient systemd unit that is killed, with every process in its
# group (Chromium included), at a hard time limit — whatever the window does. Prints how to connect. Changes nothing else.
#
#   browser/login.sh [minutes=10] [port=9333]        env: SITE (default: the real site), PROFILE, LOGIN_GRACE (seconds, default 45)
set -euo pipefail
MIN="${1:-10}"
PORT="${2:-9333}"
UNIT=jarvis-vz-login
DIR="$(cd "$(dirname "$0")" && pwd)"
PROFILE="${PROFILE:-$DIR/profile}"
GRACE="${LOGIN_GRACE:-45}"

[[ "$MIN" =~ ^[0-9]+([.][0-9]+)?$ ]] || { echo "minutes must be a number"; exit 2; }
[[ "$PORT" =~ ^[0-9]+$ && "$PORT" -ge 1024 && "$PORT" -le 65535 ]] || { echo "port must be 1024..65535"; exit 2; }

# --- before anything starts
if systemctl is-active --quiet "$UNIT"; then echo "A login window is already open: run $DIR/login-stop.sh first."; exit 3; fi
if ss -ltnH | awk '{print $4}' | grep -qE "[:.]${PORT}\$"; then echo "Port $PORT is busy: nothing was started."; exit 3; fi
if ps -eo pid,args | grep -F -- "--user-data-dir=$PROFILE" | grep -v grep | grep -q .; then echo "A browser already uses this profile: nothing was started."; exit 3; fi

RT="$(python3 -c "print(int(float('$MIN')*60 + float('$GRACE')))")"
EXTRA=()
[ -n "${SITE:-}" ] && EXTRA=(--site "$SITE")

systemd-run --unit="$UNIT" --collect --quiet \
  -p RuntimeMaxSec="$RT" -p KillMode=control-group -p SendSIGKILL=yes -p TimeoutStopSec=10 \
  -p Environment=HOME=/root \
  "$(command -v node)" "$DIR/login.mjs" --minutes "$MIN" --port "$PORT" --profile "$PROFILE" "${EXTRA[@]}"

# --- once it is up: loopback only, or it is stopped at once
for _ in $(seq 1 60); do
  ss -ltnH "sport = :$PORT" | grep -q . && break
  systemctl is-active --quiet "$UNIT" || { echo "The window did not start:"; journalctl -u "$UNIT" --no-pager -o cat | tail -4; exit 4; }
  sleep 0.5
done
LISTEN="$(ss -ltnH "sport = :$PORT" | awk '{print $4}')"
if [ -z "$LISTEN" ]; then systemctl stop "$UNIT" || true; echo "No listener appeared: stopped."; exit 4; fi
if echo "$LISTEN" | grep -qvE '^127\.0\.0\.1:'; then systemctl stop "$UNIT" || true; echo "STOPPED: the port listens beyond loopback ($LISTEN)."; exit 5; fi

echo "Window open. Listening on: $LISTEN (loopback only). Closes by itself at the latest at $(date -d "+${RT} seconds" +%H:%M:%S) server time."
echo "Stop it earlier with: $DIR/login-stop.sh"
journalctl -u "$UNIT" --no-pager -o cat | tail -3
