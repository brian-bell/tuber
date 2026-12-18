#!/bin/bash
# build-image.sh <source.tar> <commit> <image>: builds the offline check's guest
# image at <image>, with no root: it needs only qemu with KVM, genisoimage and the
# network, and runs as the account that will own the image.
#
# <source.tar> is `git archive` of <commit>, the 40-character commit of main the
# image is made from. The guest starts from Ubuntu 24.04's minimal cloud image and
# a Node 22 release, each fetched from its own address and used only if its sha256
# is the one below; it then installs linux-modules-extra and git from Ubuntu's
# archive, takes a clean checkout and its dependencies, and holds the runner that
# prints TUBER-RESULT (deploy/guest/). The image is written only when the build
# says BUILD-OK, and replaces <image> in one step.
set -euo pipefail

UBUNTU_URL=https://cloud-images.ubuntu.com/minimal/releases/noble/release-20261211/ubuntu-24.04-minimal-cloudimg-amd64.img
UBUNTU_SHA256=998917f30f02a11770923b651ee0b8526b54096b375981b4b3d1fbf232e59b60
NODE_URL=https://nodejs.org/dist/v22.24.0/node-v22.24.0-linux-x64.tar.xz
NODE_SHA256=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2
DISK_SIZE=8G
BUILD_SECONDS=1500

die() { printf 'build-image: %s\n' "$*" >&2; exit 1; }

[ $# = 3 ] || die "usage: build-image.sh <source.tar> <commit> <image>"
SOURCE="$1" COMMIT="$2" IMAGE="$3"
[[ $COMMIT =~ ^[0-9a-f]{40}$ ]] || die "the commit must be 40 hex characters"
[ -f "$SOURCE" ] || die "$SOURCE is not a file"
[ "$(uname -m)" = x86_64 ] || die "this image is built for x86_64"
[ "$(id -u)" != 0 ] || die "run as the account that will own the image, not root"
for tool in qemu-system-x86_64 qemu-img genisoimage curl sha256sum; do command -v "$tool" >/dev/null || die "$tool is needed"; done
[ -r /dev/kvm ] && [ -w /dev/kvm ] || die "this account cannot use /dev/kvm"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/tuber-guest.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

fetch() { # <url> <sha256> <file>
  curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "$3" "$1" || die "could not download $1"
  [ "$(sha256sum "$3" | cut -d' ' -f1)" = "$2" ] || die "the download of $1 does not match its pinned checksum"
}

fetch "$UBUNTU_URL" "$UBUNTU_SHA256" "$WORK/ubuntu.img"
fetch "$NODE_URL" "$NODE_SHA256" "$WORK/node.tar.xz"

mkdir "$WORK/seed"
cp "$HERE/user-data" "$HERE/build-in-guest.sh" "$HERE/tuber-check-guest.mjs" "$WORK/seed/"
printf 'instance-id: tuber-guest-%s\nlocal-hostname: tuber-guest\n' "${COMMIT:0:12}" >"$WORK/seed/meta-data"
printf '%s\n' "$COMMIT" >"$WORK/seed/commit"
cp "$SOURCE" "$WORK/seed/src.tar"
cp "$WORK/node.tar.xz" "$WORK/seed/node.tar.xz"
genisoimage -quiet -output "$WORK/seed.iso" -volid cidata -joliet -rock "$WORK/seed"

qemu-img convert -O qcow2 "$WORK/ubuntu.img" "$WORK/disk.qcow2"
qemu-img resize -q "$WORK/disk.qcow2" "$DISK_SIZE"

# The build guest has the network (for Ubuntu's archive and the npm registry);
# the guest that checks a skill never does.
timeout "$BUILD_SECONDS" qemu-system-x86_64 -enable-kvm -machine q35 -cpu host -m 2048 -smp 2 \
  -display none -monitor none -serial "file:$WORK/serial.log" -no-reboot \
  -nic user,model=virtio-net-pci \
  -drive "file=$WORK/disk.qcow2,if=virtio,format=qcow2" \
  -drive "file=$WORK/seed.iso,if=virtio,format=raw,readonly=on" || {
  tail -n 40 "$WORK/serial.log" >&2 || true
  die "the build guest did not finish"
}
# The guest's own trace is the evidence of what failed, so it is kept where it can be read.
# cloud-init prints the script's last line after its own prefix; the trace line that
# echoes it ends differently.
if ! tr -d '\r' <"$WORK/serial.log" | grep -aq 'cloud-init\[[0-9]*\]: BUILD-OK$'; then
  [ -z "${TUBER_GUEST_LOG:-}" ] || cp "$WORK/serial.log" "$TUBER_GUEST_LOG"
  grep -a '^+ \|^E:\|rror' "$WORK/serial.log" | tail -n 30 >&2 || true
  die "the build guest did not report BUILD-OK"
fi

# Compressed, and moved into place whole: a build that stops half way leaves no image.
qemu-img convert -c -O qcow2 "$WORK/disk.qcow2" "$IMAGE.tmp"
mv -f "$IMAGE.tmp" "$IMAGE"
printf 'build-image: %s from %s, sha256 %s\n' "$IMAGE" "$COMMIT" "$(sha256sum "$IMAGE" | cut -d' ' -f1)"
