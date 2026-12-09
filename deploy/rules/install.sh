#!/bin/sh
. "$(dirname "$0")/common.sh"

here=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
repo=$(CDPATH= cd -- "$here/../.." && pwd)
case "${1:-setup}" in
  setup)
    if [ -z "$prefix" ]; then
      if ! id jarvis-signer >/dev/null 2>&1; then
        run useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin jarvis-signer
      else
        case "$(getent passwd jarvis-signer | cut -d: -f7)" in
          /usr/sbin/nologin|/sbin/nologin) ;;
          *) echo 'Existing jarvis-signer has a login shell' >&2; exit 1 ;;
        esac
      fi
    fi
    run install -d -m 0700 "$keydir" "$staging/output" "$backup" "$state"
    run install -d -m 0755 "$staging" "$live" "$code/bridge" "$code/scripts" "$(dirname "$unit")"
    owner jarvis-signer:jarvis-signer "$keydir" "$staging/output"
    atomic_install 0644 "$repo/bridge/ruleManifest.mjs" "$code/bridge/ruleManifest.mjs"
    atomic_install 0644 "$repo/scripts/rules.mjs" "$code/scripts/rules.mjs"
    if $apply; then
      rendered=$(mktemp "${unit}.render.XXXXXX")
      trap 'rm -f -- "$rendered"' EXIT
      sed -e "s|@KEYDIR@|$keydir|g" -e "s|@STAGING@|$staging|g" \
        -e "s|@LIVE@|$live|g" -e "s|@CODE@|$code|g" -e "s|@DB@|$db|g" \
        "$here/jarvis-rules-sign.service" > "$rendered"
      atomic_install 0644 "$rendered" "$unit"
    else
      printf 'dry-run render %s to %s\n' "$here/jarvis-rules-sign.service" "$unit"
    fi
    if [ -z "$prefix" ]; then run systemctl daemon-reload; fi
    ;;
  key|rotate-key)
    [ "$#" = 2 ]
    publish_lock
    if [ "$1" = key ]; then
      [ ! -e "$keydir/private.pem" ]
    elif $apply; then
      node --input-type=module - "$2" "$live/public.pem" <<'JS'
import { createPrivateKey, createPublicKey } from 'node:crypto'
import { readFileSync } from 'node:fs'

const key = createPrivateKey(readFileSync(process.argv[2]))
const pub = createPublicKey(key).export({ type: 'spki', format: 'pem' }).trim()
if (key.asymmetricKeyType !== 'ed25519' || !readFileSync(process.argv[3], 'utf8').includes(pub)) {
  throw new Error('Replacement key must match a deployed Ed25519 public key')
}
JS
    fi
    atomic_install 0400 "$2" "$keydir/private.pem" jarvis-signer:jarvis-signer
    ;;
  pub)
    [ "$#" = 2 ]
    publish_lock
    atomic_install 0444 "$2" "$live/public.pem"
    ;;
  stage)
    [ "$#" = 2 ]
    publish_lock
    atomic_install 0444 "$2" "$staging/unsigned.json"
    ;;
  publish)
    [ "$#" -le 2 ]
    previous_pub=${2:-}
    if ! $apply; then
      printf 'dry-run verify and publish %s to %s\n' "$staging/output/signed.json" "$live/manifest.json"
      exit
    fi
    publish_lock
    scratch=$(mktemp -d "$live/.manifest.XXXXXX")
    trap 'rm -rf -- "$scratch"' EXIT
    candidate=$scratch/signed.json
    copy_signer_file "$staging/output/signed.json" "$candidate"
    set -- publish --env "$environment" --pub "$live/public.pem" --input "$candidate" \
      --floor "$live/floor.json" --out "$live/manifest.json"
    if [ -f "$live/manifest.json" ]; then
      set -- "$@" --previous "$live/manifest.json"
      if [ -n "$previous_pub" ]; then set -- "$@" --previous-pub "$previous_pub"; fi
    fi
    node "$code/scripts/rules.mjs" "$@"
    ;;
  *) echo 'usage: install.sh [--apply] setup|key FILE|rotate-key FILE|pub FILE|stage FILE|publish [OLD_PUB]' >&2; exit 1 ;;
esac
