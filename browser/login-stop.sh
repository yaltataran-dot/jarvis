#!/bin/bash
# Stops the login window (the transient unit and everything in it) and says whether the port is closed and no browser of
# the profile is left. Touches nothing outside that unit.
set -uo pipefail
UNIT=jarvis-vz-login
DIR="$(cd "$(dirname "$0")" && pwd)"
PORT="${1:-9333}"
PROFILE="${PROFILE:-$DIR/profile}"
systemctl stop "$UNIT" 2>/dev/null || true
for _ in $(seq 1 20); do
  ss -ltnH "sport = :$PORT" | grep -q . || break
  sleep 0.5
done
OPEN=0; LEFT=0
ss -ltnH "sport = :$PORT" | grep -q . && OPEN=1
ps -eo pid,args | grep -F -- "--user-data-dir=$PROFILE" | grep -v grep | grep -q . && LEFT=1
echo "unit: $(systemctl is-active "$UNIT" 2>/dev/null || true) | port $PORT open: $OPEN | browser of the profile left: $LEFT"
[ "$OPEN" = 0 ] && [ "$LEFT" = 0 ]
