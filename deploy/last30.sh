#!/bin/sh
# last30.sh <commit>: puts the 30-day engine, the last30days skill's Python at that one commit, in
# /opt/tuber/last30days, owned by root and not writable by anyone else. Nothing else of the skill is kept. Runs as root
# from setup, which names the commit Tuber's own code pins (src/last30/limits.ts). Safe to run again.
set -eu
commit="${1:?last30.sh needs the commit to install}"
case "$commit" in *[!0-9a-f]* | "") echo "last30: not a commit id" >&2; exit 1 ;; esac
[ "${#commit}" = 40 ] || { echo "last30: a whole commit id is needed" >&2; exit 1; }
repo=https://github.com/mvanhorn/last30days-skill
dest=/opt/tuber/last30days

# The engine is plain Python with no packages, from 3.12.
python3 -c 'import sys; sys.exit(sys.version_info < (3, 12))' 2>/dev/null || { echo "last30: the engine needs Python 3.12 or later, so it is not installed" >&2; exit 2; }

if [ "$(cat "$dest/COMMIT" 2>/dev/null || true)" = "$commit" ] && [ -f "$dest/engine/scripts/last30days.py" ]; then
  echo "The 30-day engine is already at ${commit%"${commit#????????????}"}."
  exit 0
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
git -C "$tmp" init -q
git -C "$tmp" fetch -q --depth 1 "$repo" "$commit"
git -C "$tmp" checkout -q --detach FETCH_HEAD
[ "$(git -C "$tmp" rev-parse HEAD)" = "$commit" ] || { echo "last30: what was fetched is not that commit" >&2; exit 1; }
[ -f "$tmp/skills/last30days/scripts/last30days.py" ] && [ -f "$tmp/LICENSE" ] || { echo "last30: the commit does not hold the engine" >&2; exit 1; }

new="$dest.new"
rm -rf "$new"
install -d -o root -g root -m 0755 "$new"
cp -a --no-dereference "$tmp/skills/last30days" "$new/engine"
cp "$tmp/LICENSE" "$new/LICENSE"
# A link could aim the unit's read at a file outside the engine.
[ -z "$(find "$new" -type l)" ] || { rm -rf "$new"; echo "last30: the engine holds a link, so it is not installed" >&2; exit 1; }
printf '%s\n' "$commit" >"$new/COMMIT"
chown -R root:root "$new"
chmod -R go-w,a+rX "$new"
rm -rf "$dest.old"
[ ! -e "$dest" ] || mv "$dest" "$dest.old"
mv "$new" "$dest"
rm -rf "$dest.old"
echo "Installed the 30-day engine at ${commit%"${commit#????????????}"}."
