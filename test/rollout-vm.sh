#!/bin/bash
# rollout-vm.sh up <folder> | down <folder>: makes, or removes, the disposable VM
# that `npm run check:rollout` and `npm run check:publish-unit` run on. It holds no
# credential of anyone's: an Ubuntu 24.04 minimal cloud image (the pinned one the guest
# builder uses), Docker, git and a user reached only through an ssh identity and host
# key made here for this one VM, over a port forwarded on 127.0.0.1. Needs qemu with
# KVM (nested virtualization is on for the VM's own guests), genisoimage and
# curl, and no root. `down` stops the VM and deletes everything `up` made.
#
# `up` writes <folder>/env, to be sourced: TUBER_ROLLOUT_VM (the folder),
# TUBER_UNIT_CHECK_DOCKER_HOST, TUBER_UNIT_CHECK_DISPOSABLE=yes and a PATH whose first
# `ssh` passes the identity and the pinned host key.
set -euo pipefail

IMAGE_URL=https://cloud-images.ubuntu.com/minimal/releases/noble/release-20261211/ubuntu-24.04-minimal-cloudimg-amd64.img
IMAGE_SHA256=998917f30f02a11770923b651ee0b8526b54096b375981b4b3d1fbf232e59b60
die() { printf 'rollout-vm: %s\n' "$*" >&2; exit 1; }

[ $# = 2 ] || die "usage: rollout-vm.sh up|down <folder>"
ACTION="$1"
DIR="$(realpath -m "$2")"

down() {
  if [ -f "$DIR/pid" ]; then
    kill "$(cat "$DIR/pid")" 2>/dev/null || true
    for _ in $(seq 30); do kill -0 "$(cat "$DIR/pid")" 2>/dev/null || break; sleep 1; done
    kill -9 "$(cat "$DIR/pid")" 2>/dev/null || true
  fi
  rm -rf "$DIR"
}

case "$ACTION" in
  down) down; exit 0 ;;
  up) ;;
  *) die "usage: rollout-vm.sh up|down <folder>" ;;
esac

[ ! -e "$DIR" ] || die "$DIR exists"
for tool in qemu-system-x86_64 qemu-img genisoimage curl ssh-keygen; do command -v "$tool" >/dev/null || die "$tool is needed"; done
[ -w /dev/kvm ] || die "this account cannot use /dev/kvm"
nested="$(cat /sys/module/kvm_intel/parameters/nested /sys/module/kvm_amd/parameters/nested 2>/dev/null | head -n 1 || true)"
case "$nested" in Y | 1) ;; *) die "nested virtualization is off, so the VM's own guests could not use KVM" ;; esac
mkdir -m 0700 "$DIR"
trap 'status=$?; [ $status = 0 ] || down' EXIT

curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "$DIR/base.img" "$IMAGE_URL"
[ "$(sha256sum "$DIR/base.img" | cut -d' ' -f1)" = "$IMAGE_SHA256" ] || die "the cloud image does not match its pinned checksum"
qemu-img convert -O qcow2 "$DIR/base.img" "$DIR/disk.qcow2" && rm "$DIR/base.img"
qemu-img resize -q "$DIR/disk.qcow2" 24G

ssh-keygen -q -t ed25519 -N '' -C rollout-vm -f "$DIR/key"
ssh-keygen -q -t ed25519 -N '' -C rollout-vm-host -f "$DIR/hostkey"
PORT="$(shuf -i 20000-60000 -n 1)"
printf '[127.0.0.1]:%s %s\n' "$PORT" "$(cut -d' ' -f1,2 "$DIR/hostkey.pub")" >"$DIR/known_hosts"

mkdir "$DIR/seed"
indent() { sed 's/^/      /'; }
{
  echo '#cloud-config'
  echo 'ssh_keys:'
  echo '  ed25519_private: |'; indent <"$DIR/hostkey"
  echo "  ed25519_public: $(cat "$DIR/hostkey.pub")"
  echo 'users:'
  echo '  - name: ubuntu'
  echo '    sudo: ALL=(ALL) NOPASSWD:ALL'
  echo '    shell: /bin/bash'
  echo '    ssh_authorized_keys:'
  echo "      - $(cat "$DIR/key.pub")"
  echo 'package_update: true'
  echo 'packages: [openssh-server, docker.io, git, curl, ca-certificates, sudo, xz-utils]'
  echo 'write_files:'
  echo '  - path: /etc/docker/daemon.json'
  echo '    content: |'
  echo '      {"labels": ["tuber-unit-check=disposable-vm"]}'
  echo 'runcmd:'
  echo '  - [usermod, -aG, docker, ubuntu]'
  echo '  - [systemctl, restart, docker]'
  echo '  - [systemctl, enable, --now, ssh]'
  echo '  - [touch, /var/lib/rollout-vm-ready]'
} >"$DIR/seed/user-data"
printf 'instance-id: rollout-vm\nlocal-hostname: rollout-vm\n' >"$DIR/seed/meta-data"
genisoimage -quiet -output "$DIR/seed.iso" -volid cidata -joliet -rock "$DIR/seed/user-data" "$DIR/seed/meta-data"

qemu-system-x86_64 -enable-kvm -machine q35 -cpu host -m "${TUBER_VM_MEMORY_MIB:-4096}" -smp 3 \
  -display none -monitor none -serial "file:$DIR/serial.log" -daemonize -pidfile "$DIR/pid" \
  -nic "user,model=virtio-net-pci,hostfwd=tcp:127.0.0.1:$PORT-:22" \
  -drive "file=$DIR/disk.qcow2,if=virtio,format=qcow2" -drive "file=$DIR/seed.iso,if=virtio,format=raw,readonly=on"

# A wrapper first on PATH: the identity and host key made here, and nothing of the caller's agent or known hosts.
mkdir "$DIR/bin"
cat >"$DIR/bin/ssh" <<WRAP
#!/bin/sh
exec /usr/bin/ssh -i "$DIR/key" -o IdentitiesOnly=yes -o IdentityAgent=none -o UserKnownHostsFile="$DIR/known_hosts" -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=10 -p $PORT "\$@"
WRAP
chmod 0755 "$DIR/bin/ssh"
cat >"$DIR/env" <<ENV
export TUBER_ROLLOUT_VM="$DIR"
export TUBER_ROLLOUT_VM_PORT=$PORT
export TUBER_UNIT_CHECK_DOCKER_HOST="ssh://ubuntu@127.0.0.1"
export TUBER_UNIT_CHECK_DISPOSABLE=yes
export PATH="$DIR/bin:\$PATH"
ENV
# ssh://user@host with a custom port: docker reads the port from the URL, so it is part of it.
sed -i "s|ssh://ubuntu@127.0.0.1\"|ssh://ubuntu@127.0.0.1:$PORT\"|" "$DIR/env"

for _ in $(seq 120); do
  if "$DIR/bin/ssh" ubuntu@127.0.0.1 'test -e /var/lib/rollout-vm-ready && docker info >/dev/null 2>&1' 2>/dev/null; then
    echo "rollout-vm: ready; source $DIR/env"
    exit 0
  fi
  sleep 5
done
tail -n 30 "$DIR/serial.log" >&2 || true
die "the VM did not come up in ten minutes"
