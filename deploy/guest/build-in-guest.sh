#!/bin/bash
# Runs once inside the image-building guest, as root, started by cloud-init from
# the seed disk mounted at /mnt/seed. It makes the offline check's guest: git, the
# kernel module that exposes the edits, Node, a clean checkout of one commit with
# its dependencies, and the runner that prints TUBER-RESULT.
set -euxo pipefail
exec 2>&1
seed=/mnt/seed
base="$(cat "$seed/commit")"

# uid 1500 runs the tests, with a systemd of its own kept running by linger.
useradd -u 1500 -U -m -s /bin/bash check
tar -C /opt -xJf "$seed/node.tar.xz"
mv /opt/node-v* /opt/node
chown -R root:root /opt/node
mkdir /home/check/tuber
tar -C /home/check/tuber -xf "$seed/src.tar"
chown -R check:check /home/check
su check -c 'export PATH=/opt/node/bin:$PATH; cd /home/check/tuber && npm ci --no-audit --no-fund --loglevel=error'

# qemu_fw_cfg is in linux-modules-extra, which the minimal image lacks; git is
# used by tests of the repository's own checks.
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends "linux-modules-extra-$(uname -r)" git
apt-get clean
modprobe qemu_fw_cfg
test -d /sys/firmware/qemu_fw_cfg
echo qemu_fw_cfg >/etc/modules-load.d/tuber.conf

# Ubuntu keeps unprivileged programs from making user namespaces unless an
# AppArmor profile allows it, and a per-user systemd needs one to build the skill
# unit's mount namespace. This guest runs nothing else, has no network and is
# thrown away after each check.
echo 'kernel.apparmor_restrict_unprivileged_userns=0' >/etc/sysctl.d/99-tuber-guest.conf

echo "$base" >/etc/tuber-guest-base
install -m 0644 "$seed/tuber-check-guest.mjs" /opt/tuber-check-guest.mjs
mkdir -p /var/lib/systemd/linger
touch /var/lib/systemd/linger/check
cat >/etc/systemd/system/tuber-guest.service <<'UNIT'
[Unit]
Description=Offline check of one skill
After=systemd-logind.service user@1500.service systemd-sysctl.service
Wants=user@1500.service
ConditionPathExists=/etc/tuber-guest-base

[Service]
Type=oneshot
StandardError=journal+console
ExecStart=/opt/node/bin/node /opt/tuber-check-guest.mjs
ExecStopPost=/usr/bin/systemctl --no-block poweroff

[Install]
WantedBy=multi-user.target
UNIT
systemctl enable tuber-guest.service
# Nothing waits for a network the guest does not have, and nobody logs in.
systemctl disable --now systemd-networkd-wait-online.service snapd.service snapd.seeded.service 2>/dev/null || true
systemctl mask systemd-networkd-wait-online.service serial-getty@ttyS0.service
touch /etc/cloud/cloud-init.disabled
echo BUILD-OK
