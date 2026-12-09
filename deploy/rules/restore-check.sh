#!/bin/sh
. "$(dirname "$0")/common.sh"

[ "$#" = 2 ]
database=$2
case "$1" in ''|.*|*[!a-zA-Z0-9._-]*) echo 'Invalid backup name' >&2; exit 1 ;; esac
if ! $apply; then
  printf 'dry-run check backup %s against %s\n' "$backup/$1.pem" "$live/public.pem"
  exit
fi
publish_lock
scratch=$(mktemp -d "$backup/.restore-check.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
install -m 0400 -- "$backup/$1.pem" "$scratch/key.pem"
node --input-type=module - "$scratch/key.pem" "$live/public.pem" <<'JS'
import { createPrivateKey, createPublicKey, randomBytes, sign, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'

const key = createPrivateKey(readFileSync(process.argv[2]))
const keys = readFileSync(process.argv[3], 'utf8').match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g) ?? []
if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected Ed25519 backup')
const challenge = randomBytes(32)
const signature = sign(null, challenge, key)
if (!keys.some(pem => verify(null, challenge, createPublicKey(pem), signature))) throw new Error('Backup does not match the deployed public keys')
console.log('Restore check OK (Ed25519 sign/verify)')
JS

# Replay the installed unit's ExecStart with each absolute path mapped into the temporary root.
install -D -m 0400 -- "$scratch/key.pem" "$scratch$keydir/private.pem"
install -D -m 0444 -- "$staging/unsigned.json" "$scratch$staging/unsigned.json"
install -d -m 0700 "$scratch$db"
node "$code/scripts/rules.mjs" snapshot --db "$database" --out "$scratch$db/knowledge.db"
install -d -m 0700 "$scratch$staging/output"
install -d "$(dirname "$scratch$code")" "$scratch/usr/bin"
cp -R -- "$code" "$scratch$code"
ln -s "$(command -v node)" "$scratch/usr/bin/node"
command_line=$(sed -n 's/^ExecStart=//p' "$unit")
[ -n "$command_line" ]
set -f
set -- $command_line
count=$#
while [ "$count" -gt 0 ]; do
  arg=$1
  shift
  case "$arg" in /*) arg=$scratch$arg ;; esac
  set -- "$@" "$arg"
  count=$((count - 1))
done
JARVIS_RULES_ENV=$environment "$@"
node "$code/scripts/rules.mjs" verify --env "$environment" --pub "$live/public.pem" \
  --input "$scratch$staging/output/signed.json"
