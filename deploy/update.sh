#!/bin/sh
# Installs the source's branch when it has moved. Run by tuber-update.timer.
set -eu
[ -r /etc/tuber/update.env ] || exit 0
. /etc/tuber/update.env
mirror="$HOME/source.git"
[ -d "$mirror" ] || git init --quiet --bare "$mirror"
export GIT_SSH_COMMAND="ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new"
git -C "$mirror" fetch --quiet --no-tags "$TUBER_SOURCE" "+refs/heads/$TUBER_BRANCH:refs/heads/deploy"
exec /usr/local/lib/tuber/release.sh "$mirror" "$(git -C "$mirror" rev-parse refs/heads/deploy)"
