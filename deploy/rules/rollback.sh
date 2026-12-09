#!/bin/sh
. "$(dirname "$0")/common.sh"

[ "$#" = 0 ]
# Stop signing. Preserve the active release, public keys and anti-rollback state.
if [ -z "$prefix" ]; then run systemctl stop "${unit##*/}"; fi
run rm -f -- "$unit"
if [ -z "$prefix" ]; then run systemctl daemon-reload; fi
