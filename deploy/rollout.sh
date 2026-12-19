#!/bin/bash
# Prepares, proves and switches on Tuber's /build route on one machine, in steps
# a person runs one at a time, always for one full commit of main:
#
#   sudo deploy/rollout.sh install --commit <40-character commit>
#   sudo deploy/rollout.sh prove   --commit <commit>
#   sudo deploy/rollout.sh confirm --commit <commit>
#   sudo deploy/rollout.sh pilot   --commit <commit>
#   sudo deploy/rollout.sh on      --commit <commit>
#   sudo deploy/rollout.sh off
#   sudo deploy/rollout.sh undo [--yes]
#
# Run from a checkout of that commit, after `deploy/setup.sh` from the same
# checkout has built and started it. install, prove, confirm, pilot and on refuse unless
# the checkout is clean, its HEAD is exactly <commit>, <commit> is on origin/main
# (fetched now) and the running release is <commit>. off and undo only take
# capability away, so they need no checkout and work when everything else is broken.
#
# install makes the accounts tuber-claude, tuber-check (with /dev/kvm) and
# tuber-publish; puts Claude Code 2.1.351 at /opt/tuber-claude/claude only if its
# sha256 is the pinned one; builds the check's guest image at
# /var/lib/tuber-build-vm/base.qcow2 from a checksum-pinned Ubuntu 24.04 cloud
# image, with no root and one network-less guest to check each skill; asks for a
# `claude setup-token` token at a hidden prompt and keeps it root-only in
# /etc/tuber-claude/claude-token; installs the units, and limits tuber-claude's
# network to Claude's own hosts. It leaves TUBER_BUILD and TUBER_PUBLISH unset and
# every socket disabled: nothing can start a call.
# prove spends nothing and calls no model. It starts each of the three installed units
# with a probe in place of its program, which must be refused the others' credentials,
# the bot's files and sockets and the networks it has no use for, all of which root
# reaches outside the unit (deploy/rollout-denials.mjs). It runs a right skill through the
# real offline check, which must pass, and a wrong one, which must not. It writes
# /var/lib/tuber-rollout/proof.json, good for 24 hours and for this commit only.
# confirm needs a proof, and asks you to type that extra paid usage is off in the
# Claude account's own settings. Only then does it write /etc/tuber-claude/no-overage,
# which lets the launcher make calls for 30 days if every reply shows paid use off,
# and for 24 hours if a reply does not say.
# pilot needs the same proof and confirmation as on, and turns nothing on that lasts. It
# makes one small request through the launcher and, only if that is answered, gives the
# running bot a ticket for one /build that you type in the private chat within 30
# minutes: together at most 6 calls and 15 minutes, nothing published. The first
# sign-in, limit or paid-use answer ends it. The ticket is a runtime drop-in of
# tuber.service and the sockets are started, not enabled, so a restart of the machine
# ends it too; tuber.env is not touched. However it ends, everything is switched off and
# /var/lib/tuber-rollout/pilot.json says what came of it: the provider's own fields,
# times, peak memory and no text. Anyone may judge that file again with
# `node /usr/local/lib/tuber/rollout-pilot.mjs verify`.
# on needs a proof that has not expired and a confirmation that has not lapsed. It
# sets TUBER_BUILD=on and TUBER_BUILD_BASE=<commit> and enables the launcher's and
# the check's sockets. The publisher stays off: TUBER_PUBLISH and its socket are
# a separate step.
# The base refresh (deploy/base-refresh.sh, tuber-base-refresh.timer) is installed and not enabled.
# Once publication is on it rebuilds the image and moves TUBER_BUILD_BASE for each new main
# commit, because the publisher refuses a patch made on an older base; with TUBER_PUBLISH
# unset it does nothing, and off disables the timer.
# off removes both settings and a pilot's ticket, and disables all three sockets. undo is
# off, and then removes everything install made, the token and the accounts included.
#
# Every step adds a redacted line to /var/lib/tuber-rollout/log, which anyone may
# read: it holds no token, digest of one or other credential.
set -euo pipefail

# Pinned. The binary is used only if its sha256 is this one; the download address
# and the network protocols are not part of the proof.
CLAUDE_VERSION=2.1.351
CLAUDE_SHA256=cfd667c3c11e5d8678bc2230a69553bd3941332fb163b201dca7187584440850
CLAUDE_URL=https://storage.googleapis.com/claude-code-dist-86c565f3-f756-42ad-8dfa-d59b1c096819/claude-code-releases/2.1.351/linux-x64/claude
FETCH_PROTO='=https'
# The only hosts the launcher's account may reach, besides its name servers.
CLAUDE_HOSTS=(api.anthropic.com)
PROOF_LIFE_S=86400
CONFIRM_LIFE_MS=$((30 * 24 * 60 * 60 * 1000))
CONFIRM_PHRASE='usage credits are off'
PILOT_PHRASE='run one pilot'
PILOT_AGAIN_PHRASE='run another pilot'
# Longer than a pilot can take with both of its restarts of the bot; by then everything is switched off whatever became of it.
PILOT_LIFE_S=4500
PILOT_DROPIN=/run/systemd/system/tuber.service.d/50-tuber-pilot.conf
# Where rollout.sh looks for these, for a rehearsal that is not on this machine.
ETC=/etc/tuber
OPT=/opt/tuber
CLAUDE_DIR=/opt/tuber-claude
CLAUDE_ETC=/etc/tuber-claude
CLAUDE_HOME=/var/lib/tuber-claude
VM_DIR=/var/lib/tuber-build-vm
PUBLISH_ETC=/etc/tuber-publish
PUBLISH_HOME=/var/lib/tuber-publish
RESULTS=/var/lib/tuber-rollout
UNIT_DIR=/etc/systemd/system
LIB=/usr/local/lib/tuber
SOCKETS=(tuber-claude.socket tuber-build-check.socket tuber-publish.socket)
UNITS=(tuber-claude@.service tuber-claude.socket tuber-build-check@.service tuber-build-check.socket tuber-publish@.service tuber-publish.socket)

die() { printf 'rollout: %s\n' "$*" >&2; record fail "$*" || true; exit 1; }
say() { printf '\n== %s\n' "$*"; }
now_ms() { date +%s%3N; }

COMMAND="${1:-}"
[ $# -gt 0 ] && shift
COMMIT=""
YES=""
while [ $# -gt 0 ]; do
  case "$1" in
    --commit) COMMIT="${2:?--commit needs a value}"; shift 2 ;;
    --yes) YES=yes; shift ;;
    # Not echoed: a mistyped option may be followed by something private.
    *) printf 'rollout: unknown option; see the top of this script\n' >&2; exit 2 ;;
  esac
done
case "$COMMAND" in
  install | prove | confirm | pilot | on | off | undo) ;;
  *) printf 'usage: rollout.sh install|prove|confirm|pilot|on --commit <40-character commit> | off | undo [--yes]\n' >&2; exit 2 ;;
esac

[ "$(id -u)" = 0 ] || { printf 'rollout: run with sudo\n' >&2; exit 2; }
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OWNER="${SUDO_USER:-}"
SECRET=""

# One line of the results file, with anything that looks like the token removed.
# It is written whatever the step's outcome, and holds no value read from a secret
# file: only the step, its commit and what it concluded.
redact() {
  local text="$1"
  [ -z "$SECRET" ] || text="${text//"$SECRET"/[token]}"
  printf '%s' "$text" | sed -E 's/sk-ant-[A-Za-z0-9_-]+/[token]/g; s/[A-Za-z0-9_-]{48,}/[long value removed]/g' | tr -d '\000-\010\013-\037'
}
json_string() { printf '%s' "$1" | "$NODE" -e 'process.stdout.write(JSON.stringify(require("fs").readFileSync(0, "utf8")))'; }
record() { # <ok|fail|note> <text>
  [ -d "$RESULTS" ] || return 0
  local text
  text="$(redact "$2")"
  printf '{"at":%s,"command":"%s","commit":%s,"result":"%s","text":%s}\n' "$(now_ms)" "$COMMAND" "$(json_string "${COMMIT:-}")" "$1" "$(json_string "$text")" >>"$RESULTS/log"
}
NODE="$OPT/node/bin/node"
[ -x "$NODE" ] || NODE="$(command -v node || true)"
[ -n "$NODE" ] || { printf 'rollout: Node is not installed; run deploy/setup.sh first\n' >&2; exit 1; }

install -d -o root -g root -m 0755 "$RESULTS"
[ -e "$RESULTS/log" ] || install -o root -g root -m 0644 /dev/null "$RESULTS/log"

# ---------------------------------------------------------------- the checkout

# Read as the checkout's owner: root must not run git on a repository it does not own.
owner_git() { sudo -u "$OWNER" git -c "safe.directory=$HERE" -C "$HERE" "$@"; }

pinned_checkout() {
  [[ $COMMIT =~ ^[0-9a-f]{40}$ ]] || die "--commit must be the full 40-character commit"
  [ -n "$OWNER" ] && [ "$OWNER" != root ] || die "run with sudo from your own account, not as root"
  local head
  head="$(owner_git rev-parse HEAD)" || die "$HERE is not a git checkout"
  [ "$head" = "$COMMIT" ] || die "this checkout is at ${head:0:12}, not ${COMMIT:0:12}; check out the commit named"
  [ -z "$(owner_git status --porcelain --untracked-files=all)" ] || die "this checkout has changes that are not committed; use a clean checkout"
  owner_git fetch --quiet origin main || die "origin/main could not be fetched, so ${COMMIT:0:12} cannot be shown to be on it"
  owner_git merge-base --is-ancestor "$COMMIT" refs/remotes/origin/main || die "${COMMIT:0:12} is not on origin/main"
  # The release the bot runs is the one named: its units run this commit's code.
  [ "$(basename "$(readlink "$OPT/live/current" 2>/dev/null || true)")" = "$COMMIT" ] || die "the running release is not ${COMMIT:0:12}; run deploy/setup.sh from this checkout first"
}

# ---------------------------------------------------------------- shared pieces

current() { sed -n "s/^$1=//p" "$ETC/tuber.env" 2>/dev/null | tail -n 1; }
# The env file changes once, so names given together are never there one without the other.
env_set() { # <NAME> <value|-> ...: "-" removes the setting
  local tmp lines="" drop=()
  tmp="$(mktemp "$ETC/.env.XXXXXX")"
  while [ $# -gt 0 ]; do
    drop+=(-e "^$1=")
    [ "$2" = - ] || lines+="$1=$2"$'\n'
    shift 2
  done
  grep -v "${drop[@]}" "$ETC/tuber.env" >"$tmp" || true
  printf '%s' "$lines" >>"$tmp"
  chown root:tuber "$tmp"
  chmod 0640 "$tmp"
  mv "$tmp" "$ETC/tuber.env"
}
# What the steps run on the installed machine, from this checkout's commit.
install_tools() {
  install -d -o root -g root -m 0755 "$LIB"
  install -o root -g root -m 0755 "$HERE/deploy/rollout-probe.mjs" "$HERE/deploy/rollout-denials.mjs" "$HERE/deploy/rollout-pilot.mjs" "$LIB/"
}
# Stopping a socket unit leaves its AF_UNIX file behind (RemoveOnStop defaults to off).
close_socket() { systemctl stop "$1" 2>/dev/null || true; rm -f "/run/${1%.socket}.sock"; }
# The sockets a proof opened for itself are closed again however it ends.
OPENED=()
open_socket() { systemctl is-active --quiet "$1" || { OPENED+=("$1"); systemctl start "$1"; }; }
close_opened() {
  local socket
  for socket in "${OPENED[@]}"; do close_socket "$socket"; done
  OPENED=()
}
restart_bot() { systemctl is-enabled --quiet tuber.service 2>/dev/null && systemctl restart tuber.service || true; }

kvm_ok() { setpriv --reuid=tuber-check --regid=tuber-check --groups="$(getent group kvm | cut -d: -f3)" --reset-env test -r /dev/kvm -a -w /dev/kvm; }
as_claude() { setpriv --reuid=tuber-claude --regid=tuber-claude --clear-groups --reset-env "$@"; }

token_digest() { printf %s "$1" | sha256sum | cut -d' ' -f1; }
stored_token() { tr -d '[:space:]' <"$CLAUDE_ETC/claude-token"; }

mark_valid() { # does the confirmation file name this version and token and still hold?
  [ -f "$CLAUDE_ETC/claude-token" ] && [ -f "$CLAUDE_ETC/no-overage" ] || return 1
  local token version digest confirmed expires now
  token="$(stored_token)"
  read -r version digest confirmed expires <"$CLAUDE_ETC/no-overage" || return 1
  now="$(now_ms)"
  [ "$version" = "$CLAUDE_VERSION" ] && [ "$digest" = "$(token_digest "$token")" ] || return 1
  [[ $confirmed =~ ^[0-9]+$ && $expires =~ ^[0-9]+$ ]] && [ "$confirmed" -le "$now" ] && [ "$now" -lt "$expires" ]
}

proof_valid() { # a passing proof for this commit that has not expired
  [ -f "$RESULTS/proof.json" ] || return 1
  "$NODE" -e '
    const proof = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    process.exit(proof.ok === true && proof.commit === process.argv[2] && Date.now() < proof.expiresAt ? 0 : 1);' "$RESULTS/proof.json" "$COMMIT"
}

# The drop-in naming Claude's addresses is written by one script, run here and by a
# timer; see deploy/claude-hosts.sh.
write_hosts() { "$LIB/claude-hosts.sh" "${CLAUDE_HOSTS[@]}" || die "Claude's hosts did not resolve to public addresses"; }

# ---------------------------------------------------------------- commands

cmd_install() {
  pinned_checkout
  [ "$(uname -m)" = x86_64 ] || die "the pinned Claude Code and guest image are for x86_64"
  [ -z "$(current TUBER_BUILD)$(current TUBER_PUBLISH)" ] || die "TUBER_BUILD or TUBER_PUBLISH is set; run off first, so install changes nothing that is on"
  getent group tuber >/dev/null && getent group kvm >/dev/null || die "the groups tuber and kvm must exist; run deploy/setup.sh first"

  say "Packages"
  export DEBIAN_FRONTEND=noninteractive
  apt-get -o DPkg::Lock::Timeout=600 update -qq </dev/null
  apt-get -o DPkg::Lock::Timeout=600 install -y -qq qemu-system-x86 qemu-utils genisoimage curl ca-certificates </dev/null >/dev/null

  say "Accounts"
  id tuber-claude >/dev/null 2>&1 || useradd --system --user-group --home-dir "$CLAUDE_HOME" --shell /usr/sbin/nologin tuber-claude
  id tuber-check >/dev/null 2>&1 || useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin tuber-check
  id tuber-publish >/dev/null 2>&1 || useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin tuber-publish
  install -d -o tuber-claude -g tuber-claude -m 0700 "$CLAUDE_HOME"
  install -d -o tuber-publish -g tuber-publish -m 0700 "$PUBLISH_HOME"
  install -d -o root -g root -m 0700 "$PUBLISH_ETC"
  kvm_ok || die "tuber-check cannot open /dev/kvm; this machine needs virtualization turned on"

  say "Claude Code $CLAUDE_VERSION"
  install -d -o root -g root -m 0755 "$CLAUDE_DIR"
  if [ "$(sha256sum "$CLAUDE_DIR/claude" 2>/dev/null | cut -d' ' -f1)" != "$CLAUDE_SHA256" ]; then
    local tmp
    tmp="$(mktemp "$CLAUDE_DIR/.claude.XXXXXX")"
    curl -fsSL --proto "$FETCH_PROTO" --tlsv1.2 --retry 3 -o "$tmp" "$CLAUDE_URL" || { rm -f "$tmp"; die "Claude Code could not be downloaded"; }
    if [ "$(sha256sum "$tmp" | cut -d' ' -f1)" != "$CLAUDE_SHA256" ]; then
      rm -f "$tmp"
      die "the Claude Code download is not the pinned build (sha256 $CLAUDE_SHA256); nothing was installed"
    fi
    chown root:root "$tmp"
    chmod 0755 "$tmp"
    mv "$tmp" "$CLAUDE_DIR/claude"
  fi
  # Run once as its own account, with nothing of the machine's in its environment.
  as_claude env -i HOME="$CLAUDE_HOME" PATH=/usr/bin:/bin "$CLAUDE_DIR/claude" --version 2>/dev/null | grep -q "^$CLAUDE_VERSION " || die "$CLAUDE_DIR/claude does not report $CLAUDE_VERSION"
  echo "Claude Code $CLAUDE_VERSION is in place, and is the pinned build."

  say "Token"
  # Readable by the launcher's account for the mark alone; the token is a systemd credential only root reads.
  install -d -o root -g root -m 0755 "$CLAUDE_ETC"
  local entered=""
  if [ -f "$CLAUDE_ETC/claude-token" ]; then
    read -rsp "A Claude token is kept. Paste a new one from 'claude setup-token', or press Enter to keep it: " entered || true
  else
    read -rsp "Paste the token that 'claude setup-token' printed (hidden): " entered || true
  fi
  echo
  if [ -n "$entered" ]; then
    [[ ${#entered} -ge 20 && $entered != *[[:space:]\"\'\#\\\$\`]* ]] || die "that is not one token: paste only what setup-token printed"
    SECRET="$entered"
    local tmp
    tmp="$(mktemp "$CLAUDE_ETC/.token.XXXXXX")"
    printf '%s\n' "$entered" >"$tmp"
    chown root:root "$tmp"
    chmod 0600 "$tmp"
    mv "$tmp" "$CLAUDE_ETC/claude-token"
    # A confirmation names the token it was made for.
    rm -f "$CLAUDE_ETC/no-overage"
    echo "The token is kept for root only."
  elif [ -f "$CLAUDE_ETC/claude-token" ]; then
    SECRET="$(stored_token)"
    echo "The kept token stays."
  else
    die "no token was given; run install again and paste one"
  fi
  entered=""

  say "Units and network"
  for unit in "${UNITS[@]}"; do install -o root -g root -m 0644 "$HERE/deploy/systemd/$unit" "$UNIT_DIR/$unit"; done
  install_tools
  install -o root -g root -m 0755 "$HERE/deploy/claude-hosts.sh" "$LIB/claude-hosts.sh"
  install -o root -g root -m 0644 "$HERE/deploy/systemd/tuber-claude-hosts.service" "$HERE/deploy/systemd/tuber-claude-hosts.timer" "$UNIT_DIR/"
  # The base refresh is installed and left off: it is a step of turning publication on.
  install -o root -g root -m 0755 "$HERE/deploy/base-refresh.sh" "$LIB/base-refresh.sh"
  install -o root -g root -m 0644 "$HERE/deploy/systemd/tuber-base-refresh.service" "$HERE/deploy/systemd/tuber-base-refresh.timer" "$UNIT_DIR/"
  systemctl daemon-reload
  write_hosts
  systemctl enable --quiet --now tuber-claude-hosts.timer
  # Nothing starts a call, a guest or a publication until `on`, and the publisher is a step of its own.
  for socket in "${SOCKETS[@]}"; do systemctl disable --quiet --now "$socket" 2>/dev/null || true; done

  say "Guest image"
  install -d -o root -g root -m 0755 "$VM_DIR"
  if [ "$(cat "$VM_DIR/base.commit" 2>/dev/null || true)" = "$COMMIT" ] && [ -f "$VM_DIR/base.qcow2" ]; then
    echo "The image for ${COMMIT:0:12} is already built."
  else
    local work
    work="$(mktemp -d "$VM_DIR/.work.XXXXXX")"
    chown tuber-check:tuber-check "$work"
    owner_git archive --format=tar "$COMMIT" >"$work/src.tar"
    # The builder cannot enter the owner's home, so it gets copies of what it runs.
    cp -r "$HERE/deploy/guest" "$work/guest"
    chmod -R a+rX "$work"
    # As tuber-check, which holds KVM and nothing else; the guest it builds has the network, the ones it checks with do not.
    setpriv --reuid=tuber-check --regid=tuber-check --groups="$(getent group kvm | cut -d: -f3)" --reset-env \
      env PATH=/usr/sbin:/usr/bin:/sbin:/bin TMPDIR="$work" bash "$work/guest/build-image.sh" "$work/src.tar" "$COMMIT" "$work/base.qcow2" || { rm -rf "$work"; die "the guest image could not be built"; }
    chown root:root "$work/base.qcow2"
    chmod 0644 "$work/base.qcow2"
    mv -f "$work/base.qcow2" "$VM_DIR/base.qcow2"
    printf '%s\n' "$COMMIT" >"$VM_DIR/base.commit"
    chmod 0644 "$VM_DIR/base.commit"
    rm -rf "$work"
  fi
  record ok "installed ${COMMIT:0:12}; TUBER_BUILD and TUBER_PUBLISH unset, all sockets disabled"
  echo "Installed. Nothing is on. Next: sudo deploy/rollout.sh prove --commit $COMMIT"
}

# One check, kept for the proof: <name> <ok|fail> <detail>.
CHECKS=()
check() {
  local verdict="$2" detail
  detail="$(redact "$3")"
  CHECKS+=("$(printf '{"name":%s,"ok":%s,"detail":%s}' "$(json_string "$1")" "$([ "$verdict" = ok ] && echo true || echo false)" "$(json_string "$detail")")")
  printf '  %-4s %s: %s\n' "$verdict" "$1" "$detail"
}

cmd_prove() {
  pinned_checkout
  SECRET="$([ -f "$CLAUDE_ETC/claude-token" ] && stored_token || true)"
  install_tools
  trap close_opened EXIT
  say "Proving ${COMMIT:0:12} (no Claude call, nothing paid)"
  local all=ok

  for account in tuber-claude tuber-check tuber-publish; do
    if id "$account" >/dev/null 2>&1; then check "account $account" ok "exists"; else check "account $account" fail "missing"; all=fail; fi
  done
  if kvm_ok 2>/dev/null; then check "tuber-check reaches /dev/kvm" ok "yes"; else check "tuber-check reaches /dev/kvm" fail "no"; all=fail; fi

  local sha
  sha="$(sha256sum "$CLAUDE_DIR/claude" 2>/dev/null | cut -d' ' -f1 || true)"
  if [ "$sha" = "$CLAUDE_SHA256" ]; then check "Claude Code build" ok "sha256 is the pinned one"; else check "Claude Code build" fail "not the pinned build"; all=fail; fi
  local version
  version="$(as_claude env -i HOME="$CLAUDE_HOME" PATH=/usr/bin:/bin "$CLAUDE_DIR/claude" --version 2>/dev/null | head -n 1 || true)"
  case "$version" in "$CLAUDE_VERSION "*) check "Claude Code version" ok "$CLAUDE_VERSION" ;; *) check "Claude Code version" fail "reports '${version:-nothing}'"; all=fail ;; esac

  if [ "$([ -f "$CLAUDE_ETC/claude-token" ] && stat -c '%U %a' "$CLAUDE_ETC/claude-token")" = "root 600" ]; then check "token file" ok "root-only, mode 600"; else check "token file" fail "missing, or not root 600"; all=fail; fi
  if [ ! -e "$CLAUDE_ETC/no-overage" ] || [ "$(stat -c '%U %a' "$CLAUDE_ETC/no-overage")" = "root 644" ]; then check "no-overage file" ok "absent, or root-owned and not writable by others"; else check "no-overage file" fail "wrong owner or mode"; all=fail; fi

  local unit
  for unit in "${UNITS[@]}"; do
    if cmp -s "$HERE/deploy/systemd/$unit" "$UNIT_DIR/$unit"; then check "unit $unit" ok "is this commit's file"; else check "unit $unit" fail "differs from this commit's file"; all=fail; fi
  done

  local on=no
  [ "$(current TUBER_BUILD)" = on ] && on=yes
  if [ "$on" = no ]; then
    [ -z "$(current TUBER_BUILD)$(current TUBER_PUBLISH)" ] && check "settings" ok "TUBER_BUILD and TUBER_PUBLISH are unset" || { check "settings" fail "TUBER_BUILD or TUBER_PUBLISH is set but the route is not on"; all=fail; }
    for socket in "${SOCKETS[@]}"; do
      if systemctl is-enabled --quiet "$socket" 2>/dev/null || systemctl is-active --quiet "$socket"; then check "socket $socket" fail "is enabled or running"; all=fail; else check "socket $socket" ok "disabled"; fi
    done
  else
    systemctl is-active --quiet tuber-publish.socket && { check "socket tuber-publish.socket" fail "the publisher is on"; all=fail; } || check "socket tuber-publish.socket" ok "disabled"
  fi

  if [ "$(cat "$VM_DIR/base.commit" 2>/dev/null || true)" = "$COMMIT" ] && [ -f "$VM_DIR/base.qcow2" ]; then check "guest image" ok "built from ${COMMIT:0:12}"; else check "guest image" fail "missing, or built from another commit"; all=fail; fi

  # The network limit: the unit's own list here, and connections from inside it below.
  local allow deny
  allow="$(systemctl show tuber-claude@proof.service -p IPAddressAllow --value | tr -s ' \n' ' ' | sed 's/ $//')"
  deny="$(systemctl show tuber-claude@proof.service -p IPAddressDeny --value | tr -s ' \n' ' ' | sed 's/ $//')"
  # systemd lists the denied ranges in no fixed order.
  case "$(printf '%s\n' $deny | LC_ALL=C sort | tr '\n' ' ')" in
    "0.0.0.0/0 ::/0 ") check "network list" ok "everything denied but ${allow:0:200}" ;;
    *) check "network list" fail "the launcher's unit does not deny everything by default (denies: ${deny:0:120})"; all=fail ;;
  esac
  # Claude's names answer with different addresses from one lookup to the next, so the target
  # comes from the list the unit was installed with, not from a fresh lookup.
  local target
  target="$(sed -n 's/^# Claude: //p' "$UNIT_DIR/tuber-claude@.service.d/10-claude-hosts.conf" 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+(\.[0-9]+){3}$' | head -n 1 || true)"

  # From inside each installed unit. The launcher's and the check's sockets are opened so that there is something to refuse.
  open_socket tuber-claude.socket
  open_socket tuber-build-check.socket
  local denials tried verdict tried_unit detail units_tried=0
  denials="$(mktemp "$RESULTS/.denials.XXXXXX")"
  tried="$("$NODE" "$LIB/rollout-denials.mjs" prove "${target:-none}" "$denials" 2>&1 || true)"
  while read -r verdict tried_unit detail; do
    case "$verdict" in ok | fail) ;; *) continue ;; esac
    check "inside $tried_unit" "$verdict" "$detail"
    [ "$verdict" = ok ] || all=fail
    units_tried=$((units_tried + 1))
  done <<<"$tried"
  [ "$units_tried" = 3 ] || { check "inside the units" fail "the probe did not finish: $(tail -n 1 <<<"$tried")"; all=fail; }

  # The real launcher, with no confirmation yet, must refuse before any call; with one, it would make one, so this is skipped.
  if [ -e "$CLAUDE_ETC/no-overage" ]; then
    check "launcher refuses without a confirmation" ok "skipped: a confirmation exists, and a probe would be a real call"
  else
    local reply
    reply="$(sudo -u tuber "$NODE" "$LIB/rollout-probe.mjs" launcher /run/tuber-claude.sock "$OPT/live/current" 2>&1 | tail -n 1 || true)"
    case "$reply" in *'"stop":"overage"'*'"sent":false'*) check "launcher refuses without a confirmation" ok "answered stop overage, no call made" ;; *) check "launcher refuses without a confirmation" fail "$reply"; all=fail ;; esac
  fi

  # Through the real check unit and guest, on this commit's image: a right skill passes, with the sandbox
  # tests run and not skipped, and the same skill with one wrong example is refused for that example.
  local kind name reply
  for kind in good wrong; do
    [ "$kind" = good ] && name="offline check of a skill" || name="offline check of a wrong skill"
    reply="$(sudo -u tuber "$NODE" "$LIB/rollout-probe.mjs" check "$kind" /run/tuber-build-check.sock "$COMMIT" "$OPT/live/current" 2>&1 | tail -n 1 || true)"
    case "$reply" in "ok "*) check "$name" ok "${reply#ok }" ;; *) check "$name" fail "$reply"; all=fail ;; esac
  done

  local at expires
  at="$(now_ms)"
  expires=$((at + PROOF_LIFE_S * 1000))
  local list
  list="$(IFS=,; printf '%s' "${CHECKS[*]}")"
  printf '{"commit":"%s","at":%s,"expiresAt":%s,"ok":%s,"checks":[%s],"denials":%s}\n' "$COMMIT" "$at" "$expires" "$([ "$all" = ok ] && echo true || echo false)" "$list" "$([ -s "$denials" ] && cat "$denials" || echo '[]')" >"$RESULTS/proof.json.tmp"
  rm -f "$denials"
  chmod 0644 "$RESULTS/proof.json.tmp"
  mv "$RESULTS/proof.json.tmp" "$RESULTS/proof.json"
  if [ "$all" = ok ]; then
    record ok "proved ${COMMIT:0:12}: ${#CHECKS[@]} checks passed; good for 24 hours"
    echo "Proved. Good for 24 hours. Next: sudo deploy/rollout.sh confirm --commit $COMMIT"
  else
    die "the proof failed; /var/lib/tuber-rollout/proof.json says which check"
  fi
}

cmd_confirm() {
  pinned_checkout
  proof_valid || die "there is no passing proof for ${COMMIT:0:12} that is still good; run prove first"
  [ -f "$CLAUDE_ETC/claude-token" ] || die "no token is kept; run install"
  SECRET="$(stored_token)"
  cat <<EOF

This lets Tuber make unattended Claude calls for 30 days, if every reply shows that
paid overage is off. It is true only if you have turned usage credits (extra usage)
OFF in the settings of the Claude account that made this token:
  claude.ai > Settings > Usage > Extra usage / usage credits.
Look at that page now. The rollout cannot read it.
EOF
  local typed=""
  read -rp "Type exactly '$CONFIRM_PHRASE' to confirm, anything else stops: " typed || true
  [ "$typed" = "$CONFIRM_PHRASE" ] || die "not confirmed; nothing was written"
  local at tmp
  at="$(now_ms)"
  tmp="$(mktemp "$CLAUDE_ETC/.mark.XXXXXX")"
  printf '%s %s %s %s\n' "$CLAUDE_VERSION" "$(token_digest "$SECRET")" "$at" "$((at + CONFIRM_LIFE_MS))" >"$tmp"
  chown root:root "$tmp"
  chmod 0644 "$tmp"
  mv "$tmp" "$CLAUDE_ETC/no-overage"
  record ok "confirmed paid overage off for 30 days from the time written in this line's at"
  echo "Confirmed for 30 days. Next: sudo deploy/rollout.sh pilot --commit $COMMIT"
}

# Takes the ticket from the bot and closes what the pilot opened. The sockets go first, so no new call or check starts meanwhile.
pilot_off() {
  local socket
  for socket in "${SOCKETS[@]}"; do close_socket "$socket"; done
  if [ -e "$PILOT_DROPIN" ]; then
    rm -f "$PILOT_DROPIN"
    systemctl daemon-reload
    restart_bot
  fi
  systemctl stop 'tuber-claude@*.service' 'tuber-build-check@*.service' 2>/dev/null || true
}

pilot_end() {
  # From here a second Ctrl-C or a lost terminal must not leave anything on.
  trap '' INT TERM HUP PIPE
  set +e
  pilot_off >/dev/null 2>&1
  systemctl stop tuber-pilot-end.timer >/dev/null 2>&1
  if "$NODE" "$LIB/rollout-pilot.mjs" finish; then
    record ok "the pilot for ${COMMIT:0:12} passed; pilot.json holds its result, and everything is off again"
    printf '\nThe pilot passed and everything is off again. To turn the route on: sudo deploy/rollout.sh on --commit %s\n' "$COMMIT"
    exit 0
  fi
  record fail "the pilot for ${COMMIT:0:12} did not pass; pilot.json says why"
  printf '\nThe pilot did not pass; %s/pilot.json holds what is listed above.\n' "$RESULTS"
  exit 1
}

cmd_pilot() {
  # Held to the end, so that the updater cannot change the release or restart the bot meanwhile.
  [ -e "$OPT/activate.lock" ] || die "$OPT/activate.lock is missing; run deploy/setup.sh first"
  exec 9<"$OPT/activate.lock"
  flock -w 60 9 || die "a new version is being installed; try again when that is done"
  pinned_checkout
  proof_valid || die "the proof for ${COMMIT:0:12} is missing, failed or has expired; run prove again"
  mark_valid || die "paid overage is not confirmed off for the kept token (missing, another token, or lapsed); run confirm"
  [ "$(cat "$VM_DIR/base.commit" 2>/dev/null || true)" = "$COMMIT" ] || die "the guest image was not built from ${COMMIT:0:12}"
  [ -z "$(current TUBER_BUILD)$(current TUBER_PUBLISH)" ] || die "TUBER_BUILD or TUBER_PUBLISH is set; a pilot is for before the route is on, so run off first"
  [ ! -e "$PILOT_DROPIN" ] || die "an earlier pilot's ticket is still there; run off first"
  local socket
  for socket in "${SOCKETS[@]}"; do
    if systemctl is-active --quiet "$socket" || systemctl is-enabled --quiet "$socket" 2>/dev/null; then die "$socket is on; run off first"; fi
  done
  systemctl is-active --quiet tuber.service || die "the bot is not running, so nobody could ask it for a build"
  local ledger
  ledger="$(sudo -u tuber "$NODE" "$LIB/rollout-probe.mjs" ledger /var/lib/tuber "$OPT/live/current" 2>/dev/null || true)"
  case "$ledger" in
    '{"startsLeft":'[1-9]*'"held":false}') ;;
    '{"startsLeft":'*'"held":true}') die "a build service lost earlier may still be running; wait twenty minutes and try again" ;;
    '{"startsLeft":'*) die "the bot's two builds in 24 hours are used; try again tomorrow" ;;
    *) die "the bot's ledger could not be read" ;;
  esac

  cat <<EOF

This makes real calls to Claude on the subscription whose token is kept: one small request
now, then one /build that you type yourself in your private chat with Tuber. Together they
are at most 6 calls and 15 minutes, from the plan's included allowance only. The first
sign-in, limit or paid-use answer ends it. Nothing is published, and everything is switched
off again when it ends, when you press Ctrl-C and when this machine restarts.
EOF
  local typed="" phrase="$PILOT_PHRASE"
  if [ -e "$RESULTS/pilot.json" ]; then
    "$NODE" "$LIB/rollout-pilot.mjs" verify || true
    printf '\nThat pilot was already run. Another one makes new calls, up to the same limits again.\n'
    phrase="$PILOT_AGAIN_PHRASE"
  fi
  read -rp "Type exactly '$phrase' to go on, anything else stops: " typed || true
  [ "$typed" = "$phrase" ] || die "no pilot was run; no call was made"
  write_hosts
  # The copy the timer runs, should this script be killed: the checkout may be gone by then.
  install -o root -g root -m 0755 "$HERE/deploy/rollout.sh" "$LIB/rollout.sh"
  "$NODE" "$LIB/rollout-pilot.mjs" begin "$COMMIT" || die "the pilot could not be started; no call was made"
  trap pilot_end EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP
  systemctl stop tuber-pilot-end.timer 2>/dev/null || true
  systemd-run --quiet --collect --unit=tuber-pilot-end --on-active="${PILOT_LIFE_S}s" "$LIB/rollout.sh" off || die "the timer that ends a lost pilot could not be set, so no call was made"
  record note "the pilot for ${COMMIT:0:12} started"
  "$NODE" "$LIB/rollout-pilot.mjs" run || true
}

cmd_on() {
  pinned_checkout
  proof_valid || die "the proof for ${COMMIT:0:12} is missing, failed or has expired; run prove again"
  mark_valid || die "paid overage is not confirmed off for the kept token (missing, another token, or lapsed); run confirm"
  [ "$(cat "$VM_DIR/base.commit" 2>/dev/null || true)" = "$COMMIT" ] || die "the guest image was not built from ${COMMIT:0:12}"
  write_hosts
  env_set TUBER_BUILD on TUBER_BUILD_BASE "$COMMIT"
  systemctl enable --quiet --now tuber-claude.socket tuber-build-check.socket
  restart_bot
  record ok "on: TUBER_BUILD=on, base ${COMMIT:0:12}; publisher left off"
  echo "The build route is on. Publication is still off."
}

cmd_off() {
  if [ -f "$ETC/tuber.env" ]; then env_set TUBER_BUILD - TUBER_BUILD_BASE - TUBER_PUBLISH -; fi
  local socket
  for socket in "${SOCKETS[@]}"; do
    systemctl disable --quiet "$socket" 2>/dev/null || true
    close_socket "$socket"
  done
  if [ -e "$PILOT_DROPIN" ]; then
    rm -f "$PILOT_DROPIN"
    systemctl daemon-reload
  fi
  systemctl stop tuber-pilot-end.timer 2>/dev/null || true
  systemctl disable --quiet --now tuber-base-refresh.timer 2>/dev/null || true
  restart_bot
  record ok "off: settings and any pilot's ticket removed, sockets disabled"
  echo "Off: TUBER_BUILD and TUBER_PUBLISH are removed and the three sockets are disabled."
}

cmd_undo() {
  if [ -z "$YES" ]; then
    local typed=""
    read -rp "This removes the token, the guest image and the three accounts. Type 'undo' to go on: " typed || true
    [ "$typed" = undo ] || die "not undone"
  fi
  cmd_off
  systemctl disable --quiet --now tuber-claude-hosts.timer 2>/dev/null || true
  systemctl stop tuber-base-refresh.service 2>/dev/null || true
  systemctl stop 'tuber-claude@*.service' 'tuber-build-check@*.service' 'tuber-publish@*.service' 2>/dev/null || true
  rm -f "$UNIT_DIR/tuber-claude-hosts.service" "$UNIT_DIR/tuber-claude-hosts.timer" "$UNIT_DIR/tuber-base-refresh.service" "$UNIT_DIR/tuber-base-refresh.timer"
  rm -rf "$UNIT_DIR/tuber-claude@.service.d"
  for unit in "${UNITS[@]}"; do rm -f "$UNIT_DIR/$unit"; done
  rm -f "$LIB/claude-hosts.sh" "$LIB/base-refresh.sh" "$LIB/rollout-probe.mjs" "$LIB/rollout-denials.mjs" "$LIB/rollout-pilot.mjs" "$LIB/rollout.sh"
  systemctl daemon-reload
  rm -rf "$CLAUDE_DIR" "$CLAUDE_ETC" "$CLAUDE_HOME" "$VM_DIR" "$RESULTS/proof.json"
  rm -rf "$PUBLISH_HOME"
  # The App's key, if one was ever put here, is not this script's to remove.
  rmdir "$PUBLISH_ETC" 2>/dev/null || echo "$PUBLISH_ETC holds files and stays."
  local account
  for account in tuber-claude tuber-check tuber-publish; do
    ! id "$account" >/dev/null 2>&1 || userdel "$account" 2>/dev/null || echo "$account could not be removed (is a process still running as it?)"
  done
  record ok "undone: units, token, image and accounts removed"
  echo "Undone. $RESULTS keeps the log and any pilot's result."
}

# One step at a time; off and undo wait for nothing.
case "$COMMAND" in
  install | prove | confirm | pilot | on)
    exec 8>/run/tuber-rollout.lock
    flock -n 8 || die "another step of the rollout is running"
    ;;
esac
case "$COMMAND" in
  install) cmd_install ;;
  prove) cmd_prove ;;
  confirm) cmd_confirm ;;
  pilot) cmd_pilot ;;
  on) cmd_on ;;
  off) cmd_off ;;
  undo) cmd_undo ;;
esac
