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

trial() { grep -qx 'TUBER_TRIAL=on' /etc/tuber/tuber.env 2>/dev/null; }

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

# A trial keeps the release it started with: another one, from before the limit
# or counting cost differently, could spend past it. So the timer does nothing,
# and setup links its build only where it has unlinked the old one first.
if [ -z "$commit" ] && trial; then
  exit 0
fi

state="$(systemctl is-active tuber.service || true)"
# Stopped by hand: the switch waits until the bot runs again and can be checked.
if [ -z "$commit" ] && [ "$state" = inactive ] && systemctl is-enabled --quiet tuber.service; then
  exit 0
fi

[ -z "$commit" ] || [ -d "$opt/releases/$commit" ] || { echo "activate: $commit is not built" >&2; exit 1; }

previous="$(readlink "$opt/live/current" 2>/dev/null || true)"
switched=""
if [ -n "$candidate" ] && [ -d "$opt/releases/$candidate" ] && [ "$opt/releases/$candidate" != "$previous" ]; then
  if [ -n "$previous" ] && trial; then
    echo "activate: a trial is on, so the version stays; setup with --trial changes it" >&2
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

# What the status reader tells of a failed install. Root writes it into the
# account's own home, which only root can change, never into a folder the sweeps
# write to. It is best effort: a fault here must not change an activation.
failed_dir=/var/lib/tuber-status-home
failed_file=$failed_dir/updater-failed.json
# Root writes there only when the folder is a real one that only root can change,
# as setup leaves it; a link or a folder another account owns is left alone.
home_trusted() { [ -d "$failed_dir" ] && [ ! -L "$failed_dir" ] && [ "$(stat -c '%u:%a' -- "$failed_dir")" = 0:755 ]; }
if restart; then
  [ -z "$switched" ] || ! home_trusted || rm -f "$failed_file" 2>/dev/null || true
  prune
  exit 0
fi
echo "activate: the bot did not come up; see journalctl -u tuber" >&2
[ -n "$switched" ] && [ -n "$previous" ] || exit 1
point "$previous"
if restart; then
  printf '%s\n' "$candidate" | builder tee "$build/failed" >/dev/null
  if home_trusted; then
    { rm -f "$failed_file.tmp" && printf '{"commit":"%s","at":"%s"}\n' "$candidate" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$failed_file.tmp" &&
      chmod 0644 "$failed_file.tmp" && mv "$failed_file.tmp" "$failed_file"; } 2>/dev/null || true
  fi
  echo "activate: back on the previous version; $candidate is not tried again" >&2
else
  # Neither came up, so the fault may not be in the new one: the next run retries.
  echo "activate: the previous version did not come up either" >&2
fi
exit 1
