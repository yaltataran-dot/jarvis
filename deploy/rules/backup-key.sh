#!/bin/sh
. "$(dirname "$0")/common.sh"

[ "$#" = 1 ]
case "$1" in ''|.*|*[!a-zA-Z0-9._-]*) echo 'Invalid backup name' >&2; exit 1 ;; esac
destination=$backup/$1.pem
[ ! -e "$destination" ]
run install -d -m 0700 "$backup"
if $apply; then
  scratch=$(mktemp -d "$backup/.backup.XXXXXX")
  trap 'rm -rf -- "$scratch"' EXIT
  tmp=$scratch/private.pem
  copy_signer_file "$keydir/private.pem" "$tmp"
  sync -- "$tmp"
  # Publish a complete copy and refuse to replace a concurrent backup.
  ln -T -- "$tmp" "$destination"
  sync -- "$backup"
else
  printf 'dry-run backup key to %s\n' "$destination"
fi
