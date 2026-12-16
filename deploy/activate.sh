#!/bin/sh
# activate.sh [--start]: switches to the release that was just built and restarts
# the bot, going back to the previous release if the new one does not come up.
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

# The bot writes the file once it reads from the chat. systemd removes its folder
# whenever the service stops, so an earlier run's file cannot answer for this one.
restart() {
  systemctl restart tuber.service || true
  for _ in $(seq 60); do
    [ ! -e /run/tuber/ready ] || return 0
    sleep 1
  done
  return 1
}

candidate="$(builder cat "$build/candidate" 2>/dev/null || true)"
builder rm -f "$build/candidate"
case "$candidate" in *[!0-9a-f]*) echo "activate: not a commit id" >&2; exit 1 ;; esac

state="$(systemctl is-active tuber.service || true)"
# Stopped by hand: the switch waits until the bot runs again and can be checked.
if [ "${1:-}" != --start ] && [ "$state" = inactive ] && systemctl is-enabled --quiet tuber.service; then
  exit 0
fi

previous="$(readlink "$opt/live/current" 2>/dev/null || true)"
switched=""
if [ -n "$candidate" ] && [ -d "$opt/releases/$candidate" ] && [ "$opt/releases/$candidate" != "$previous" ]; then
  point "$opt/releases/$candidate"
  switched=yes
fi

# The release before this one stays, to go back to.
prune() {
  [ -n "$switched" ] || return 0
  for old in "$opt/releases"/*; do
    [ "$old" = "$opt/releases/$candidate" ] || [ "$old" = "$previous" ] || builder rm -rf "$old"
  done
}

if [ "${1:-}" != --start ]; then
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
point "$previous"
if restart; then
  printf '%s\n' "$candidate" | builder tee "$build/failed" >/dev/null
  echo "activate: back on the previous version; $candidate is not tried again" >&2
else
  # Neither came up, so the fault may not be in the new one: the next run retries.
  echo "activate: the previous version did not come up either" >&2
fi
exit 1
