#!/bin/sh
set -eu
umask 077

prefix=${JARVIS_RULES_ROOT:-}
apply=false
if [ "${1:-}" = --apply ]; then
  apply=true
  shift
fi
if [ -n "$prefix" ]; then
  case "$prefix" in /*) ;; *) echo 'JARVIS_RULES_ROOT must be absolute' >&2; exit 1 ;; esac
  prefix=$(cd "$prefix" && pwd -P)
  [ "$prefix" != / ] || exit 1
elif $apply && [ "$(id -u)" != 0 ]; then
  echo 'Root required for --apply on the VPS' >&2
  exit 1
fi

installation_path() {
  case "$1" in
    /*) ;;
    *) echo 'Installation paths must be absolute' >&2; return 1 ;;
  esac
  case "$prefix$1" in
    *[!a-zA-Z0-9_./-]*) echo 'Unsupported character in installation path' >&2; return 1 ;;
  esac
  printf '%s%s' "$prefix" "$1"
}

keydir=$(installation_path "${JARVIS_RULES_KEYDIR:-/etc/rules-signer}")
staging=$(installation_path "${JARVIS_RULES_STAGING:-/var/lib/rules-signer}")
live=$(installation_path "${JARVIS_RULES_LIVE:-/etc/rules-live}")
state=$(installation_path "${JARVIS_RULES_STATE:-/var/lib/rules-state}")
code=$(installation_path "${JARVIS_RULES_CODE:-/usr/local/lib/rules-tools}")
backup=$(installation_path "${JARVIS_RULES_BACKUP:-/var/lib/rules-signer-backup}")
unit=$(installation_path "${JARVIS_RULES_UNIT:-/etc/systemd/system/jarvis-rules-sign.service}")
db=$(installation_path "${JARVIS_RULES_DB:-/var/lib/rules-knowledge}")
environment=${JARVIS_RULES_ENV:-jarvis}

run() {
  if $apply; then
    "$@"
  else
    printf 'dry-run'
    printf ' %s' "$@"
    printf '\n'
  fi
}
owner() {
  if [ -z "$prefix" ]; then run chown "$@"; fi
}
atomic_install() (
  mode=$1
  src=$2
  dst=$3
  if ! $apply; then
    printf 'dry-run install %s %s %s\n' "$mode" "$src" "$dst"
    exit
  fi
  tmp=$(mktemp "${dst}.XXXXXX")
  trap 'rm -f -- "$tmp"' EXIT
  install -m "$mode" -- "$src" "$tmp"
  if [ "$#" = 4 ]; then owner "$4" "$tmp"; fi
  sync -- "$tmp"
  mv -fT -- "$tmp" "$dst"
  sync -- "$(dirname "$dst")"
)


copy_signer_file() {
  node --input-type=module - "$1" "$2" <<'JS'
import { closeSync, constants, fstatSync, openSync, readSync, writeFileSync } from 'node:fs'

const [source, destination] = process.argv.slice(2)
const limit = 1024 * 1024
const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
try {
  const stat = fstatSync(fd)
  if (!stat.isFile()) throw new Error('Expected a regular signer file')
  if (stat.size > limit) throw new Error('Signer file exceeds 1 MiB')
  const buffer = Buffer.alloc(limit + 1)
  let size = 0
  while (size < buffer.length) {
    const count = readSync(fd, buffer, size, buffer.length - size, null)
    if (count === 0) break
    size += count
  }
  if (size > limit) throw new Error('Signer file exceeds 1 MiB')
  writeFileSync(destination, buffer.subarray(0, size), { flag: 'wx', mode: 0o400 })
} finally {
  closeSync(fd)
}
JS
}

publish_lock() {
  if $apply; then
    # Leave the inode in place. The kernel releases stale locks on process exit.
    exec 9>>"$live/.publish.lock"
    flock -x 9
  fi
}
