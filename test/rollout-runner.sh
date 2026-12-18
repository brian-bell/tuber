#!/bin/bash
# rollout-runner.sh <folder>: makes a GitHub-hosted runner stand in for the disposable VM that
# `npm run check:rollout` and `npm run check:publish-unit` run on, and writes <folder>/env to be
# sourced. A hosted runner is a throwaway machine of its own with KVM, so the offline check's guest
# is the first level inside it; a VM made by rollout-vm.sh on a runner would make it the second,
# which the cloud does not offer. It refuses to run anywhere else, because it renames the machine,
# adds an account with passwordless sudo and rewrites the Docker daemon's settings.
set -euo pipefail
die() { printf 'rollout-runner: %s\n' "$*" >&2; exit 1; }
[ "${GITHUB_ACTIONS:-}" = true ] && [ "${RUNNER_ENVIRONMENT:-}" = github-hosted ] || die "this runs only on a GitHub-hosted runner"
[ $# = 1 ] || die "usage: rollout-runner.sh <folder>"
DIR="$(realpath -m "$1")"
[ ! -e "$DIR" ] || die "$DIR exists"
mkdir -m 0700 "$DIR"

sudo chmod 0666 /dev/kvm
sudo hostnamectl set-hostname rollout-vm
id ubuntu >/dev/null 2>&1 || sudo useradd -m -s /bin/bash ubuntu
echo 'ubuntu ALL=(ALL) NOPASSWD:ALL' | sudo tee /etc/sudoers.d/ubuntu >/dev/null
sudo usermod -aG docker ubuntu
sudo apt-get update -qq
sudo apt-get install -y -qq openssh-server xz-utils genisoimage qemu-system-x86 qemu-utils >/dev/null

ssh-keygen -q -t ed25519 -N '' -C rollout-runner -f "$DIR/key"
ssh-keygen -q -t ed25519 -N '' -C rollout-runner-host -f "$DIR/hostkey"
sudo install -d -m 0700 -o ubuntu -g ubuntu /home/ubuntu/.ssh
sudo install -m 0600 -o ubuntu -g ubuntu "$DIR/key.pub" /home/ubuntu/.ssh/authorized_keys
sudo install -m 0600 -o root -g root "$DIR/hostkey" /etc/ssh/ssh_host_ed25519_key
sudo install -m 0644 -o root -g root "$DIR/hostkey.pub" /etc/ssh/ssh_host_ed25519_key.pub
printf '127.0.0.1 %s\n' "$(cut -d' ' -f1,2 "$DIR/hostkey.pub")" >"$DIR/known_hosts"
sudo systemctl restart ssh

echo '{"labels": ["tuber-unit-check=disposable-vm"]}' | sudo tee /etc/docker/daemon.json >/dev/null
sudo systemctl restart docker
sudo touch /var/lib/rollout-vm-ready

mkdir "$DIR/bin"
cat >"$DIR/bin/ssh" <<WRAP
#!/bin/sh
exec /usr/bin/ssh -i "$DIR/key" -o IdentitiesOnly=yes -o IdentityAgent=none -o UserKnownHostsFile="$DIR/known_hosts" -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=10 "\$@"
WRAP
chmod 0755 "$DIR/bin/ssh"
cat >"$DIR/env" <<ENV
export TUBER_ROLLOUT_VM="$DIR"
export TUBER_UNIT_CHECK_DOCKER_HOST="ssh://ubuntu@127.0.0.1"
export TUBER_UNIT_CHECK_DISPOSABLE=yes
export PATH="$DIR/bin:\$PATH"
ENV
"$DIR/bin/ssh" ubuntu@127.0.0.1 'test -e /var/lib/rollout-vm-ready && test "$(hostname)" = rollout-vm && docker info >/dev/null' || die "the stand-in VM did not answer"
echo "rollout-runner: ready; source $DIR/env"
