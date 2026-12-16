#!/bin/sh
# release.sh <repository or bundle> <commit> [--pin]: builds that commit beside
# the running one and leaves it for activate.sh to switch to. Setup pins its
# build, which it switches to itself once it has asked its questions.
# Runs as tuber-build, which cannot read the agent's secrets.
set -eu
umask 022
repo="$1"
sha="$2"
opt=/opt/tuber
export PATH="$opt/node/bin:$PATH"
export npm_config_update_notifier=false

# One build or switch at a time: setup and the update timer share these folders.
exec 9<"$opt/activate.lock"
flock 9
if [ "${3:-}" = --pin ]; then
  # No switch removes a pinned release, and the timer's candidate is left alone.
  printf '%s\n' "$sha" >"$HOME/pinned"
else
  rm -f "$HOME/candidate"
  [ "$(readlink "$opt/live/current" 2>/dev/null || true)" != "$opt/releases/$sha" ] || exit 0
  # A commit that did not come up is not tried again until the branch moves.
  [ "$sha" != "$(cat "$HOME/failed" 2>/dev/null || true)" ] || exit 0
fi

dir="$opt/releases/$sha"
# Only a finished build takes this name.
if [ ! -d "$dir" ]; then
  rm -rf "$dir.tmp"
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
fi
[ "${3:-}" = --pin ] || printf '%s\n' "$sha" >"$HOME/candidate"
echo "release: built $sha"
