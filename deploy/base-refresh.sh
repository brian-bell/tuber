#!/bin/bash
# Rebuilds the offline check's guest image and moves TUBER_BUILD_BASE to the commit of
# main the bot is running, whenever main has moved. Run as root by
# tuber-base-refresh.timer. The publisher refuses a patch whose base is not the head of
# main, and the check refuses an image made from another commit, so after every merge
# the route can publish nothing until the image and the base follow.
#
# It does nothing at all unless the build route is on and publication is confirm-diff:
# it is part of turning publication on, never of the build route alone, and rollout.sh
# off removes both settings and with them its work. The timer is installed by
# rollout.sh install and never enabled by it.
set -euo pipefail

# Overridable only so a test can read the settings from a folder of its own.
ETC="${TUBER_ETC:-/etc/tuber}"
OPT=/opt/tuber
VM_DIR=/var/lib/tuber-build-vm
MIRROR=/var/lib/tuber-build/source.git

say() { printf 'base-refresh: %s\n' "$*"; }
setting() { sed -n "s/^$1=//p" "$ETC/tuber.env" 2>/dev/null | tail -n 1; }

[ "$(setting TUBER_BUILD)" = on ] && [ "$(setting TUBER_PUBLISH)" = confirm-diff ] || { say "the build route or publication is off; nothing to do"; exit 0; }
[ "$(id -u)" = 0 ] || { say "run as root" >&2; exit 2; }

# The release the bot runs is the one the base must name: its units run that commit's code.
live="$(basename "$(readlink "$OPT/live/current" 2>/dev/null || true)")"
[[ $live =~ ^[0-9a-f]{40}$ ]] || { say "no running release" >&2; exit 1; }
head="$(git -c safe.directory="$MIRROR" --git-dir="$MIRROR" rev-parse --verify refs/heads/deploy 2>/dev/null || true)"
[[ $head =~ ^[0-9a-f]{40}$ ]] || { say "the update mirror has no main to follow" >&2; exit 1; }
if [ "$live" != "$head" ]; then say "the running release ${live:0:12} is not main's head ${head:0:12} yet; waiting for the update"; exit 0; fi
if [ "$(cat "$VM_DIR/base.commit" 2>/dev/null || true)" = "$head" ] && [ "$(setting TUBER_BUILD_BASE)" = "$head" ] && [ -f "$VM_DIR/base.qcow2" ]; then
  say "image and base are already ${head:0:12}"
  exit 0
fi

work="$(mktemp -d "$VM_DIR/.work.XXXXXX")"
trap 'rm -rf "$work"' EXIT
chown tuber-check:tuber-check "$work"
git -c safe.directory="$MIRROR" --git-dir="$MIRROR" archive --format=tar "$head" >"$work/src.tar"
# The builder cannot read the release folder's owner's home, so it gets copies of what it runs.
mkdir "$work/guest"
tar -xf "$work/src.tar" -C "$work/guest" --strip-components=2 deploy/guest
chmod -R a+rX "$work"
setpriv --reuid=tuber-check --regid=tuber-check --groups="$(getent group kvm | cut -d: -f3)" --reset-env \
  env PATH=/usr/sbin:/usr/bin:/sbin:/bin TMPDIR="$work" bash "$work/guest/build-image.sh" "$work/src.tar" "$head" "$work/base.qcow2" || { say "the guest image for ${head:0:12} could not be built; the old base stays" >&2; exit 1; }
chown root:root "$work/base.qcow2"
chmod 0644 "$work/base.qcow2"
# The image first, then its name, then the setting: a base is never named before its image exists.
mv -f "$work/base.qcow2" "$VM_DIR/base.qcow2"
printf '%s\n' "$head" >"$VM_DIR/base.commit"
chmod 0644 "$VM_DIR/base.commit"

tmp="$(mktemp "$ETC/.env.XXXXXX")"
{ grep -v '^TUBER_BUILD_BASE=' "$ETC/tuber.env" || true; printf 'TUBER_BUILD_BASE=%s\n' "$head"; } >"$tmp"
chown root:tuber "$tmp"
chmod 0640 "$tmp"
mv "$tmp" "$ETC/tuber.env"
systemctl is-enabled --quiet tuber.service 2>/dev/null && systemctl restart tuber.service || true
say "image and TUBER_BUILD_BASE are now ${head:0:12}"
