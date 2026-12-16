#!/bin/sh
# release.sh <repository or bundle> <commit>: builds that commit beside the
# running one and switches to it only once it has built and starts.
# Runs as tuber-build, which cannot read the agent's secrets.
set -eu
umask 022
repo="$1"
sha="$2"
opt=/opt/tuber
export PATH="$opt/node/bin:$PATH"
export npm_config_update_notifier=false

live="$(readlink "$opt/live/current" 2>/dev/null || true)"
[ "$live" != "$opt/releases/$sha" ] || exit 0

dir="$opt/releases/$sha"
rm -rf "$dir" "$dir.tmp"
# A failed build leaves nothing behind.
trap 'rm -rf "$dir.tmp"' EXIT
git clone --quiet --no-checkout "$repo" "$dir.tmp"
cd "$dir.tmp"
git checkout --quiet --detach "$sha"
rm -rf .git
npm ci --ignore-scripts --no-audit --no-fund --loglevel=error
node_modules/.bin/tsc -p tsconfig.json
npm prune --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error
# With no command the program loads every module and exits 2.
code=0
node dist/src/cli.js >/dev/null 2>&1 || code=$?
[ "$code" = 2 ] || { echo "release: $sha does not start" >&2; exit 1; }
printf '%s\n' "$sha" >COMMIT
cd /
mv "$dir.tmp" "$dir"
ln -sfn "$dir" "$opt/live/next"
mv -T "$opt/live/next" "$opt/live/current"
touch "$HOME/restart"

# The one before stays, to go back to by hand.
for old in "$opt/releases"/*; do
  [ "$old" = "$dir" ] || [ "$old" = "$live" ] || rm -rf "$old"
done
echo "release: installed $sha"
