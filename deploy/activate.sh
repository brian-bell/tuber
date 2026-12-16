#!/bin/sh
# activate.sh [<commit> [--start]]: switches to a built release and restarts the
# bot, going back to the previous release if the new one does not come up. With
# no commit it takes the update timer's candidate; setup names the one it built.
# With --start the bot is started even if it was not running.
# Runs as root. The folders it changes belong to tuber-build, so it changes them
# as tuber-build: a link there must not aim root's write elsewhere.
set -eu
opt=/opt/tuber
build=/var/lib/tuber-build

exec 9<"$opt/activate.lock"
flock 9

builder() { runuser -u tuber-build -- "$@"; }

point() {
  builder ln -sfn "$1" "$opt/live/next"
  builder mv -T "$opt/live/next" "$opt/live/current"
}

# The bot writes its commit to the file once it reads from the chat. Removing the
# file first and matching the commit keeps a process that was not restarted, or
# runs another release, from answering for this one.
restart() {
  rm -f /run/tuber/ready
  systemctl restart tuber.service || return 1
  want="$(basename "$(readlink "$opt/live/current")" | cut -c1-12)"
  for _ in $(seq 60); do
    if [ -f /run/tuber/ready ] && [ "$(cat /run/tuber/ready)" = "$want" ]; then
      return 0
    fi
    sleep 1
  done
  return 1
}

# Under a trial's spending limit, a release from before the limit would spend
# without one, so it is never switched to.
uncapped() {
  grep -qx 'TUBER_TRIAL=on' /etc/tuber/tuber.env 2>/dev/null && ! grep -qs TUBER_TRIAL "$1/dist/src/config.js"
}

commit="${1:-}"
start="${2:-}"
if [ -n "$commit" ]; then
  candidate="$commit"
  trap 'builder rm -f "$build/pinned"' EXIT
else
  candidate="$(builder cat "$build/candidate" 2>/dev/null || true)"
  builder rm -f "$build/candidate"
fi
case "$candidate" in *[!0-9a-f]*) echo "activate: not a commit id" >&2; exit 1 ;; esac

state="$(systemctl is-active tuber.service || true)"
# Stopped by hand: the switch waits until the bot runs again and can be checked.
if [ -z "$commit" ] && [ "$state" = inactive ] && systemctl is-enabled --quiet tuber.service; then
  exit 0
fi

[ -z "$commit" ] || [ -d "$opt/releases/$commit" ] || { echo "activate: $commit is not built" >&2; exit 1; }

previous="$(readlink "$opt/live/current" 2>/dev/null || true)"
switched=""
if [ -n "$candidate" ] && [ -d "$opt/releases/$candidate" ] && [ "$opt/releases/$candidate" != "$previous" ]; then
  if uncapped "$opt/releases/$candidate"; then
    echo "activate: $candidate has no spending limit, so a trial does not switch to it" >&2
  else
    point "$opt/releases/$candidate"
    switched=yes
  fi
fi

# The release before this one stays, to go back to.
prune() {
  [ -n "$switched" ] || return 0
  # A build setup is still asking its questions about stays.
  pinned="$(builder cat "$build/pinned" 2>/dev/null || true)"
  for old in "$opt/releases"/*; do
    [ "$old" = "$opt/releases/$candidate" ] || [ "$old" = "$previous" ] ||
      [ "$old" = "$opt/releases/$pinned" ] || builder rm -rf "$old"
  done
}

if [ "$start" != --start ]; then
  [ -n "$switched" ] || exit 0
  # Never set up: there is no bot to check.
  if [ "$state" = inactive ]; then
    prune
    exit 0
  fi
fi

if restart; then
  prune
  exit 0
fi
echo "activate: the bot did not come up; see journalctl -u tuber" >&2
[ -n "$switched" ] && [ -n "$previous" ] || exit 1
if uncapped "$previous"; then
  systemctl stop tuber.service
  echo "activate: the previous version has no spending limit, so the bot is stopped" >&2
  exit 1
fi
point "$previous"
if restart; then
  printf '%s\n' "$candidate" | builder tee "$build/failed" >/dev/null
  echo "activate: back on the previous version; $candidate is not tried again" >&2
else
  # Neither came up, so the fault may not be in the new one: the next run retries.
  echo "activate: the previous version did not come up either" >&2
fi
exit 1
