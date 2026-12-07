#!/usr/bin/env bash
set -eu

WEB_DIST=./dist-releases
SRC=$(cd -- "$(dirname -- "$0")/.." && pwd)
BRIDGE_URL=wss://jarvis.example.invalid/bridge
# The rollback script is kept out of the served release (Caddy serves the release dir).
ROLLBACK_DIR=${ROLLBACK_DIR:-/root}
YUG_URL=https://jarvis.example.invalid/yug-transfer/

usage() {
    echo "Usage: $0 --name NAME [--apply]" >&2
    exit 2
}

name=
apply=false
while [ "$#" -gt 0 ]; do
    case "$1" in
        --name) [ "$#" -ge 2 ] || usage; name=$2; shift ;;
        --apply) apply=true ;;
        *) usage ;;
    esac
    shift
done
case "$name" in
    ''|current|[!a-zA-Z0-9]*|*[!a-zA-Z0-9._-]*) usage ;;
esac

release=$WEB_DIST/$name
current=$WEB_DIST/current
if [ "$apply" = false ]; then
    cat <<PLAN
Refuse an existing target at $release and resolve $current for rollback.
Set umask 022 and create a staging directory under $WEB_DIST.
From $SRC, run VITE_BRIDGE_URL=$BRIDGE_URL VITE_YUG_URL=$YUG_URL npx --no-install vite build --mode production --outDir <staging>/build.
Require index.html and verify the bundle contains $BRIDGE_URL.
Copy mediapipe/ from the previous release.
Write $ROLLBACK_DIR/rollback_jarvis_web_$name.sh and make the release readable and traversable by Caddy.
Move the staged build to $release without replacing an existing target.
Stage a symlink to $release and atomically replace $current.
Remove the staging directory.
PLAN
    exit 0
fi

if [ -e "$release" ] || [ -L "$release" ]; then
    echo "Release already exists: $release" >&2
    exit 1
fi
[ -L "$current" ] || { echo "Expected a symlink at $current" >&2; exit 1; }
previous=$(readlink -f -- "$current")
[ -d "$previous/mediapipe" ] || { echo "Missing mediapipe in $previous" >&2; exit 1; }

# Build beside current so the final rename stays on the same filesystem.
umask 022
stage=$(mktemp -d "$WEB_DIST/.release.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
cd -- "$SRC"
VITE_BRIDGE_URL="$BRIDGE_URL" VITE_YUG_URL="$YUG_URL" \
    npx --no-install vite build --mode production --outDir "$stage/build"
build=$stage/build
if [ ! -f "$build/index.html" ] || ! grep -rFq -- "$BRIDGE_URL" "$build"; then
    echo "Build is missing index.html or $BRIDGE_URL" >&2
    exit 1
fi
mkdir -p -- "$build/mediapipe"
cp -R -- "$previous/mediapipe/." "$build/mediapipe/"

# Record the resolved target so rollback does not depend on current.
{
    printf '#!/usr/bin/env bash\nset -eu\nprevious=%q\ncurrent=%q\n' "$previous" "$current"
    cat <<'ROLLBACK'
[ -d "$previous" ] || { echo "Previous release is missing: $previous" >&2; exit 1; }
stage=$(mktemp -d "${current%/*}/.rollback.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
ln -s -- "$previous" "$stage/current"
mv -Tf -- "$stage/current" "$current"
ROLLBACK
} > "$ROLLBACK_DIR/rollback_jarvis_web_$name.sh"
chmod -R a+rX -- "$build"
chmod 700 -- "$ROLLBACK_DIR/rollback_jarvis_web_$name.sh"

ln -s -- "$release" "$stage/current"
mv -Tn -- "$build" "$release"
if [ -e "$build" ]; then
    echo "Release already exists: $release" >&2
    exit 1
fi
mv -Tf -- "$stage/current" "$current"
