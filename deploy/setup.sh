#!/bin/bash
# Installs Tuber on Linux Mint 22 (or Ubuntu 24.04). Run with sudo from a
# checkout; safe to run again, and Enter keeps any value already entered. A chat
# model left without its key is asked about again, where Enter takes one that has
# a key.
#
#   sudo deploy/setup.sh [--source <git url or folder>] [--branch main] [--trial | --end-trial]
#     [--reading-token-file <file>] [--check-settings <shell script>]
#     [--google-client-file <file>]
#     [--status-key '<one ssh-ed25519 public key>' | --status-key-file <file>]
#     [--keep-settings]
#     [--forget <name>:<sha256 of its value>]...
#
# The committed HEAD of this checkout is installed now. --source is where later
# versions come from; without it nothing updates by itself. --trial puts a paid
# trial run's spending limit on model requests. Only --end-trial lifts it, and
# that leaves the bot stopped. Each --trial stores a new TUBER_TRIAL_ID, or the
# one its caller names, so the caller can tell its trial from a later one.
# --reading-token-file takes the reading-lite token from that file, over any kept
# one and its expiry day, and asks for neither. With --trial, --check-settings
# reads that script before anything changes, runs it once the keys are entered and
# starts nothing unless it succeeds. A Google key typed during --trial has its
# sha256 kept as TUBER_TRIAL_GOOGLE_KEY, so the caller can tell it from a later
# one. With --end-trial, each --forget removes that
# setting, and changes nothing at all if it now holds another value.
# --google-client-file takes the Google OAuth client from the JSON file Google's
# console offers for a desktop app, and asks for neither of its values. The
# sign-in itself is asked for here when there is a client; a kept one is replaced
# only on a yes.
# --status-key lets that one key start the read-only status reader, as the account
# tuber-status, from the tailnet only: see deploy/status-line.sh. Without it the
# key already installed is kept. The account and the folder it reads are made
# either way, and the reader is run once at the end to say whether it answers.
# --status-key-file reads that one key from a file, so it passes as data and not
# through a shell. --keep-settings asks no question: every kept value stays, no
# model is chosen and no Google sign-in is offered.
set -euo pipefail

ETC=/etc/tuber
LIB=/usr/local/lib/tuber
OPT=/opt/tuber
BUILD_HOME=/var/lib/tuber-build
STATE=/var/lib/tuber
# Where sweeps leave their records, and the home of the account that reads them.
STATUS=/var/lib/tuber-status
STATUS_HOME=/var/lib/tuber-status-home
NODE_MAJOR=22

say() { printf '\n== %s\n' "$*"; }
die() { printf 'setup: %s\n' "$*" >&2; exit 1; }

SOURCE=""
BRANCH=""
TRIAL=""
TOKEN_FILE=""
GOOGLE_FILE=""
STATUS_KEY=""
STATUS_KEY_FILE=""
KEY_GIVEN=""
STATUS_LINE=""
KEEP=""
CHECK_SETTINGS=""
FORGET=()
while [ $# -gt 0 ]; do
  case "$1" in
    --source) SOURCE="${2:?--source needs a value}"; shift 2 ;;
    --branch) BRANCH="${2:?--branch needs a value}"; shift 2 ;;
    --trial) TRIAL=on; shift ;;
    --end-trial) TRIAL=off; shift ;;
    --reading-token-file) TOKEN_FILE="${2:?--reading-token-file needs a value}"; shift 2 ;;
    --check-settings) CHECK_SETTINGS="${2:?--check-settings needs a value}"; shift 2 ;;
    --google-client-file) GOOGLE_FILE="${2:?--google-client-file needs a value}"; shift 2 ;;
    # One key, given once: a second occurrence never quietly replaces the first.
    --status-key) [ -z "$KEY_GIVEN" ] || die "give one key, once"; KEY_GIVEN=yes; STATUS_KEY="${2:?--status-key needs a value}"; shift 2 ;;
    --status-key-file) [ -z "$KEY_GIVEN" ] || die "give one key, once"; KEY_GIVEN=yes; STATUS_KEY_FILE="${2:?--status-key-file needs a value}"; shift 2 ;;
    --keep-settings) KEEP=yes; shift ;;
    --forget) FORGET+=("${2:?--forget needs a value}"); shift 2 ;;
    # Not echoed: a mistyped option may be followed by an address with a secret.
    *) die "unknown option; see the top of this script" ;;
  esac
done

# Refused before anything is written, and the value never printed.
if [ -n "$STATUS_KEY_FILE" ]; then
  # One line, with at most its own final line break, in at most 1000 bytes. The
  # trailing x keeps command substitution from stripping any further line breaks,
  # so a second line, even an empty one, is seen and refused by the key check.
  [ -f "$STATUS_KEY_FILE" ] || die "--status-key-file must be a file holding one key"
  # One read, of at most one byte more than the limit, into a file of ours: a
  # failed read is a failure here, and what is checked is what was read. Sizes
  # are bytes, so a null byte, which the shell would drop, makes them disagree.
  key_copy="$(mktemp)"
  head -c 1001 -- "$STATUS_KEY_FILE" >"$key_copy" || { rm -f "$key_copy"; die "--status-key-file cannot be read"; }
  size="$(wc -c <"$key_copy")"
  content="$(LC_ALL=C cat -- "$key_copy"; printf x)" || { rm -f "$key_copy"; die "--status-key-file cannot be read"; }
  rm -f "$key_copy"
  [ "$size" -le 1000 ] && [ "$(LC_ALL=C; echo "${#content}")" = "$((size + 1))" ] || die "--status-key-file must be a file holding one key"
  content="${content%x}"
  STATUS_KEY="${content%$'\n'}"
fi
if [ -n "$KEY_GIVEN" ]; then
  STATUS_LINE="$("$(dirname "${BASH_SOURCE[0]}")/status-line.sh" "$STATUS_KEY")" || exit 1
fi

# Refused before anything is written or printed: the address is kept readable.
authority="${SOURCE#*://}"
authority="${authority%%/*}"
case "$SOURCE" in
  *[[:space:]\"\'\$\`\\\?\#]*) die "--source takes no spaces, quotes, query or fragment" ;;
  http://* | https://*) case "$authority" in *@*) die "--source must not carry a user name or password; use an SSH address" ;; esac ;;
  *://*) case "$authority" in *:*@*) die "--source must not carry a password" ;; esac ;;
  [!/]*:*@*) die "--source must not carry a password" ;;
esac
case "$BRANCH" in *[[:space:]\"\'\$\`\\]*) die "--branch takes no spaces or quotes" ;; esac
# A name git refuses, such as main~ from a stray character, would be kept, and
# every update after it would fail where nobody looks. The ref is checked whole:
# --branch would read @{-1} as a branch from the current folder's repository.
[ -z "$BRANCH" ] || git check-ref-format "refs/heads/$BRANCH" || die "--branch $BRANCH is not a branch name"
[ -z "$KEEP" ] || [ -z "$TRIAL" ] || die "--keep-settings asks nothing, so it does not go with --trial or --end-trial"
[ -z "$CHECK_SETTINGS" ] || [ "$TRIAL" = on ] || die "--check-settings goes with --trial"
[ ${#FORGET[@]} = 0 ] || [ "$TRIAL" = off ] || die "--forget goes with --end-trial"
for entry in ${FORGET[@]+"${FORGET[@]}"}; do
  [[ $entry =~ ^[A-Z_]+:[0-9a-f]{64}$ ]] || die "--forget takes <name>:<sha256 of its value>"
done
# Read before anything changes: a run given a token must not go on to start the
# bot with a kept one.
given_token=""
if [ -n "$TOKEN_FILE" ]; then
  given_token="$(cat -- "$TOKEN_FILE" 2>/dev/null)" || die "--reading-token-file cannot be read"
  case "$given_token" in "" | *[[:space:]\"\'\#\\]*) die "--reading-token-file must hold one token and nothing else" ;; esac
fi

google_client=""
if [ -n "$GOOGLE_FILE" ]; then
  google_client="$(cat -- "$GOOGLE_FILE" 2>/dev/null)" && [ -n "$google_client" ] || die "--google-client-file cannot be read"
fi

# Read now too: a path that turns out unusable must not do so after the keys are
# stored, and an edit while the questions wait must not change what runs as root.
check=""
if [ -n "$CHECK_SETTINGS" ]; then
  check="$(cat -- "$CHECK_SETTINGS" 2>/dev/null)" && [ -n "$check" ] || die "--check-settings cannot be read"
fi

[ "$(id -u)" = 0 ] || die "run with sudo"
OWNER="${SUDO_USER:-}"
[ -n "$OWNER" ] && [ "$OWNER" != root ] || die "run with sudo from your own account, not as root"
. /etc/os-release
[ "${UBUNTU_CODENAME:-}" = noble ] || die "this script is for Linux Mint 22 or Ubuntu 24.04"

# One run at a time: a run waiting at its questions would otherwise start the bot
# after another had ended the trial, and so without its limit. Only root can open
# the file, so no other account can hold a run off. A caller that must keep other
# runs out around this one holds the lock already and hands it down as fd 8.
if ! [ /proc/self/fd/8 -ef /run/tuber-setup.lock ]; then
  mask="$(umask)"
  umask 077
  exec 8>>/run/tuber-setup.lock
  umask "$mask"
fi
flock -n 8 || die "another run of this script is still open; finish or stop it first"

# Around a change of the trial switch. An activation in flight is waited out and
# held off until release_activation: it could start the bot again. A command
# already running as tuber keeps the settings it started with, so it is ended.
hold_activation() {
  exec 9<"$OPT/activate.lock"
  flock 9
}
end_commands() { pkill -KILL -u tuber || [ $? = 1 ]; }
release_activation() { exec 9<&-; }

ENV_FILE="$ETC/tuber.env"
current() { sed -n "s/^$1=//p" "$ENV_FILE" | tail -n 1; }

# Ending a trial only tidies up: it starts nothing, so after a failed run it
# cannot pay for anything more. status clears the trial's count.
if [ "$TRIAL" = off ]; then
  hold_activation
  # Before the bot is touched: a value the caller does not know may be an install
  # that is not theirs to end.
  for entry in ${FORGET[@]+"${FORGET[@]}"}; do
    name="${entry%:*}"
    grep -q "^$name=" "$ENV_FILE" || continue
    [ "$(printf %s "$(current "$name")" | sha256sum | cut -d' ' -f1)" = "${entry#*:}" ] ||
      die "$name holds another value; nothing was changed"
  done
  systemctl disable --quiet --now tuber.service
  # A sweep asks the model too.
  systemctl disable --quiet --now tuber-sweep.timer 2>/dev/null || true
  systemctl stop tuber-sweep.service 2>/dev/null || true
  systemctl disable --quiet --now tuber-brief.timer 2>/dev/null || true
  systemctl stop tuber-brief.service 2>/dev/null || true
  # A bot left as failed would read to an activation as one to restart.
  systemctl reset-failed tuber.service 2>/dev/null || true
  end_commands
  # Removed while the limit is still set, so a run cut short leaves it on.
  for entry in ${FORGET[@]+"${FORGET[@]}"}; do sed -i "/^${entry%:*}=/d" "$ENV_FILE"; done
  sed -i -e '/^TUBER_TRIAL=/d' -e '/^TUBER_TRIAL_ID=/d' -e '/^TUBER_TRIAL_GOOGLE_KEY=/d' "$ENV_FILE"
  release_activation
  sudo -u tuber /usr/local/bin/tuber-run status || true
  echo "The trial limit is off and the bot is stopped. Run setup again without options to start it."
  exit 0
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Read as the checkout's owner: root must not run git on a repository it does not
# own. safe.directory lets that account read a copy that only root can change.
owner_git() { sudo -u "$OWNER" git -c safe.directory="$HERE" -C "$HERE" "$@"; }
HEAD_SHA="$(owner_git rev-parse HEAD)" || die "$HERE is not a git checkout"
# The other accounts cannot enter a home folder, and git stats where it starts.
cd /

. "$HERE/deploy/status-preflight.sh"
status_preflight

say "Packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq </dev/null
apt-get install -y -qq git curl ca-certificates xz-utils unzip ffmpeg openssh-client sudo procps python3 </dev/null >/dev/null
# repair opens blocked pages in the system's own browser, which the system keeps
# updated. Ubuntu ships Chromium only as a snap, which the service cannot run.
# Read whole first: grep -q would close the pipe early, which pipefail counts as a
# failure.
if grep -q 'Candidate: [0-9]' <<<"$(apt-cache policy chromium)"; then
  apt-get install -y -qq chromium </dev/null >/dev/null
else
  echo "No chromium package here, so repair cannot use a browser."
fi

say "Accounts"
id tuber >/dev/null 2>&1 || useradd --system --user-group --home-dir "$STATE" --shell /usr/sbin/nologin tuber
id tuber-build >/dev/null 2>&1 || useradd --system --user-group --home-dir "$BUILD_HOME" --shell /usr/sbin/nologin tuber-build
id tuber-skill >/dev/null 2>&1 || useradd --system --user-group --home-dir /nonexistent --shell /usr/sbin/nologin tuber-skill
id tuber-browser >/dev/null 2>&1 || useradd --system --user-group --home-dir /nonexistent --shell /usr/sbin/nologin tuber-browser
# The 30-day engine and its proxy, each an account that owns nothing and shares nothing with the others.
id tuber-last30 >/dev/null 2>&1 || useradd --system --user-group --home-dir /nonexistent --shell /usr/sbin/nologin tuber-last30
id tuber-last30-net >/dev/null 2>&1 || useradd --system --user-group --home-dir /nonexistent --shell /usr/sbin/nologin tuber-last30-net
# The reader runs a command of its own, which sshd starts through the account's
# shell, so the shell must exist; the forced command is all that key can run.
if id tuber-status >/dev/null 2>&1; then
  : # checked before anything changed, above
else
  useradd --system --user-group --home-dir "$STATUS_HOME" --shell /bin/sh tuber-status
fi
install -d -o tuber -g tuber -m 0700 "$STATE"
# Written by tuber and read by the group alone; setgid gives each new file that group.
install -d -o tuber -g tuber-status -m 2750 "$STATUS"
install -d -o tuber-build -g tuber-build -m 0700 "$BUILD_HOME"
# Searchable and not listable or readable: an account that is not told a file's
# name, and not in its group, cannot find or read it. tuber.env belongs to
# tuber, and the update source to tuber-build.
install -d -o root -g root -m 0711 "$ETC"
install -d -o root -g root -m 0755 "$LIB" "$OPT"
[ ! -e "$ETC/update.env" ] || { chown root:tuber-build "$ETC/update.env"; chmod 0640 "$ETC/update.env"; }
install -d -o tuber-build -g tuber-build -m 0755 "$OPT/releases" "$OPT/live" "$OPT/tools"
# Never replaced: a build or switch may be holding it.
[ -e "$OPT/activate.lock" ] || install -o root -g root -m 0644 /dev/null "$OPT/activate.lock"

say "Node $NODE_MAJOR"
case "$(uname -m)" in
  x86_64) arch=x64 ;;
  aarch64) arch=arm64 ;;
  *) die "unsupported processor: $(uname -m)" ;;
esac
if [ "$("$OPT/node/bin/node" -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)" != "$NODE_MAJOR" ]; then
  tmp="$(mktemp -d)"
  base="https://nodejs.org/dist/latest-v$NODE_MAJOR.x"
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/sums"
  file="$(awk -v s="linux-$arch.tar.xz" 'index($2, s) { print $2; exit }' "$tmp/sums")"
  [ -n "$file" ] || die "no Node download for linux-$arch"
  curl -fsSL "$base/$file" -o "$tmp/$file"
  (cd "$tmp" && grep -F " $file" sums | sha256sum -c --quiet) || die "the Node download does not match its checksum"
  rm -rf "$OPT/node"
  install -d -m 0755 "$OPT/node"
  tar -xJf "$tmp/$file" -C "$OPT/node" --strip-components=1 --no-same-owner
  rm -rf "$tmp"
fi

say "Scripts and services"
install -o root -g root -m 0755 "$HERE/deploy/release.sh" "$HERE/deploy/update.sh" "$HERE/deploy/activate.sh" "$HERE/deploy/tools.sh" "$LIB/"
install -o root -g root -m 0755 "$HERE/deploy/last30.sh" "$LIB/"
install -o root -g root -m 0755 "$HERE/deploy/tuber-run" /usr/local/bin/tuber-run
install -o root -g root -m 0755 "$HERE/deploy/tuber-sweeps" /usr/local/bin/tuber-sweeps
install -o root -g root -m 0644 "$HERE"/deploy/systemd/* /etc/systemd/system/

rule="$(mktemp)"
printf '%s ALL=(tuber) NOPASSWD: /usr/local/bin/tuber-run\n' "$OWNER" >"$rule"
visudo -cqf "$rule" || die "the sudo rule did not pass visudo"
install -o root -g root -m 0440 "$rule" /etc/sudoers.d/tuber
rm -f "$rule"

# The reader may hold no secret and no state, however the account came to be.
status_isolated() {
  [ "$(id -nG tuber-status)" = tuber-status ] || die "tuber-status belongs to other groups, which could open what it must not"
  for path in "$ETC" "$ETC/tuber.env" "$ETC/update.env" "$STATE"; do
    [ ! -e "$path" ] || ! sudo -u tuber-status test -r "$path" || die "tuber-status can read $path"
  done
  ! sudo -u tuber-status ls "$ETC" >/dev/null 2>&1 || die "tuber-status can list $ETC"
}

say "Status reader"
# Before any key can reach this account, so a reused account is checked too.
status_isolated
# Owned by root, so the account cannot change the command its key starts. Whatever
# was there has passed the checks made before anything changed.
install -d -o root -g root -m 0755 "$STATUS_HOME" "$STATUS_HOME/.ssh"
keys_file="$STATUS_HOME/.ssh/authorized_keys"
if [ -n "$STATUS_LINE" ]; then
  keys="$(mktemp "$STATUS_HOME/.ssh/.keys.XXXXXX")"
  printf '%s\n' "$STATUS_LINE" >"$keys"
  ssh-keygen -lf "$keys" >/dev/null 2>&1 || { rm -f "$keys"; die "--status-key is not a usable public key"; }
  chmod 0644 "$keys"
  mv "$keys" "$keys_file"
  echo "One key may now start the status reader, from tailnet addresses only."
elif [ -e "$keys_file" ]; then
  echo "The status key already installed is kept."
else
  echo "No status key yet. Run again with --status-key to let one read the sweeps."
fi

say "yt-dlp and Deno"
# Only YouTube needs them, so a download that fails does not stop the install.
sudo -u tuber-build -H "$LIB/tools.sh" --now </dev/null ||
  echo "They could not be installed; the update timer tries again within a day."

say "Build this checkout (${HEAD_SHA:0:12})"
# Running this script again is asking for a version that did not come up once more.
sudo -u tuber-build rm -f "$BUILD_HOME/failed"
# In a folder only root writes: in the builder's own, a link could aim root's
# write at any file.
seeds="$(mktemp -d)"
chmod 0755 "$seeds"
owner_git bundle create - HEAD 2>/dev/null >"$seeds/head.bundle"
chmod 0644 "$seeds/head.bundle"
sudo -u tuber-build -H "$LIB/release.sh" "$seeds/head.bundle" "$HEAD_SHA" --pin </dev/null
rm -rf "$seeds"

say "Secrets"
[ -e "$ENV_FILE" ] || install -o root -g tuber -m 0640 /dev/null "$ENV_FILE"

# store NAME VALUE [NAME VALUE]...: the file changes once, so names given together
# are never there one without the other.
store() {
  local tmp drop=() lines=""
  while [ $# -gt 0 ]; do
    drop+=(-e "^$1=")
    lines+="$1=$2"$'\n'
    shift 2
  done
  tmp="$(mktemp "$ETC/.env.XXXXXX")"
  grep -v "${drop[@]}" "$ENV_FILE" >"$tmp" || true
  printf '%s' "$lines" >>"$tmp"
  chown root:tuber "$tmp"
  chmod 0640 "$tmp"
  mv "$tmp" "$ENV_FILE"
}

# Entering a trial leaves nothing that could spend outside it: the bot stops, and
# the release is unlinked so only the one built above can take its place, and
# tuber-run has none until it does. An interrupted run leaves the bot off.
if [ "$TRIAL" = on ]; then
  hold_activation
  systemctl stop tuber.service
  sudo -u tuber-build rm -f "$OPT/live/current"
  end_commands
  # An earlier trial's note of its Google key does not carry into this one.
  store TUBER_TRIAL_ID "${TUBER_TRIAL_ID:-$(cat /proc/sys/kernel/random/uuid)}" TUBER_TRIAL on TUBER_TRIAL_GOOGLE_KEY ""
  release_activation
fi

# ask NAME "label" secret|plain
ask() {
  local name="$1" label="$2" kind="$3" value="" hint=""
  [ -z "$KEEP" ] || return 0
  [ -n "$(current "$name")" ] && hint=" [Enter keeps the current one]"
  while true; do
    if [ "$kind" = secret ]; then
      read -rsp "$label$hint: " value || true
      echo
    else
      read -rp "$label$hint: " value || true
    fi
    [ -z "$value" ] && return 0
    case "$value" in
      *[[:space:]\"\'\#\\]*) echo "That has a space or a quote in it; paste only the value." ;;
      *)
        # One write: a run cut short at a later question must not leave a trial's
        # key that nothing can tell was typed for it.
        if [ "$TRIAL:$name" = on:GEMINI_API_KEY ]; then
          store "$name" "$value" TUBER_TRIAL_GOOGLE_KEY "$(printf %s "$value" | sha256sum | cut -d' ' -f1)"
        else
          store "$name" "$value"
        fi
        return 0
        ;;
    esac
  done
}

echo "Tokens and keys are hidden as you type; other answers are shown. Each is kept on this"
echo "computer and sent only to its own service: reading-lite, Telegram or Cloudflare, which carries every model request."
echo "Enter skips what you do not have."
if [ -n "$given_token" ]; then
  store TUBER_READINGLITE_TOKEN "$given_token"
  # A kept expiry day belongs to the token this one replaces.
  store TUBER_READINGLITE_TOKEN_EXPIRES ""
else
  ask TUBER_READINGLITE_TOKEN "reading-lite API token (read, write, import and delete)" secret
  ask TUBER_READINGLITE_TOKEN_EXPIRES "The day that token expires, as YYYY-MM-DD" plain
fi
ask TUBER_TELEGRAM_TOKEN "Telegram bot token from @BotFather" secret
if [ -n "$google_client" ]; then
  # The file goes to node on stdin, so its secret is on no command line.
  client="$(printf %s "$google_client" | "$OPT/node/bin/node" -e '
    const file = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const { client_id, client_secret } = file.installed ?? file;
    if (![client_id, client_secret].every((v) => typeof v === "string" && /^[^\s"\x27#\\]+$/.test(v))) process.exit(1);
    console.log(client_id + "\n" + client_secret);' 2>/dev/null)" || die "--google-client-file does not hold a Google OAuth client"
  # A kept sign-in belongs to the client it was made with.
  [ "$(current TUBER_GOOGLE_CLIENT_ID)" = "${client%$'\n'*}" ] || store TUBER_GOOGLE_REFRESH_TOKEN ""
  store TUBER_GOOGLE_CLIENT_ID "${client%$'\n'*}" TUBER_GOOGLE_CLIENT_SECRET "${client#*$'\n'}"
else
  google_id="$(current TUBER_GOOGLE_CLIENT_ID)"
  ask TUBER_GOOGLE_CLIENT_ID "Google OAuth client ID, for Gmail (optional)" plain
  [ "$(current TUBER_GOOGLE_CLIENT_ID)" = "$google_id" ] || store TUBER_GOOGLE_REFRESH_TOKEN ""
  [ -z "$(current TUBER_GOOGLE_CLIENT_ID)" ] || ask TUBER_GOOGLE_CLIENT_SECRET "Google OAuth client secret" secret
fi
# Cloudflare carries every model request: the account's ID, and a token scoped to the AI Gateway (named tuber
# unless TUBER_CLOUDFLARE_GATEWAY says otherwise). No key of Anthropic, OpenAI, Google or xAI is asked for, and
# one an earlier setup kept is removed, since nothing reads it.
ask CLOUDFLARE_ACCOUNT_ID "Cloudflare account ID" plain
ask TUBER_CLOUDFLARE_AI_TOKEN "Cloudflare AI Gateway token (scoped to the tuber gateway)" secret
ask TUBER_CLOUDFLARE_GATEWAY "Cloudflare AI Gateway name (Enter keeps tuber)" plain
[ ! -f "$ENV_FILE" ] || sed -i -E '/^(ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|GOOGLE_GENERATIVE_AI_API_KEY|XAI_API_KEY|TUBER_COMPATIBLE_API_KEY|TUBER_COMPATIBLE_BASE_URL)=/d' "$ENV_FILE"

# The owner's xAI key for X posts is a different key from the chat provider's and is kept apart from it: in a file only
# root reads, which tuber-last30@.service loads as a credential for the 30-day engine's X search and nothing else. The
# unit needs the file to start, so it is always there, empty when no key was entered.
LAST30_ETC=/etc/tuber-last30
X_KEY_FILE="$LAST30_ETC/xai-key"
install -d -o root -g root -m 0755 "$LAST30_ETC"
[ -e "$X_KEY_FILE" ] || install -o root -g root -m 0600 /dev/null "$X_KEY_FILE"
ask_x_key() {
  local value="" hint="" tmp
  [ -z "$KEEP" ] || return 0
  [ -s "$X_KEY_FILE" ] && hint=" [Enter keeps the current one; none removes it]"
  while true; do
    read -rsp "xAI key for X posts (optional)$hint: " value || true
    echo
    [ -z "$value" ] && return 0
    if [ "$value" = none ]; then
      : >"$X_KEY_FILE"
      return 0
    fi
    case "$value" in
      *[[:space:]\"\'\#\\]*) echo "That has a space or a quote in it; paste only the value." ;;
      *)
        tmp="$(mktemp "$LAST30_ETC/.key.XXXXXX")"
        printf '%s' "$value" >"$tmp"
        chown root:root "$tmp"
        chmod 0600 "$tmp"
        mv "$tmp" "$X_KEY_FILE"
        return 0
        ;;
    esac
  done
}
ask_x_key
# The caller's check of what was just entered, made while no other run can change
# it and before anything can use it: a trial has stopped the bot and unlinked the
# release.
if [ -n "$CHECK_SETTINGS" ]; then
  bash -c "$check" || die "the settings were not accepted; nothing is started"
fi

# Runs the installed program's own settings check, so the token goes only to an
# address the agent would send it to. As tuber, never as root.
telegram_owner() {
  sudo -u tuber "$OPT/node/bin/node" --env-file="$ENV_FILE" --input-type=module -e '
    const { loadConfig } = await import(process.argv[1]);
    let body;
    try {
      const { telegramUrl, telegramToken } = loadConfig(process.env);
      body = await (await fetch(`${telegramUrl}/bot${telegramToken}/getUpdates`)).json();
    } catch {
      process.exit(1);
    }
    const last = body.result?.filter((u) => u.message?.chat.type === "private").at(-1);
    if (last) console.log(`${last.message.from.id} ${last.message.from.username ?? last.message.from.first_name}`);' "$OPT/releases/$HEAD_SHA/dist/src/config.js"
}

if [ -z "$KEEP" ] && [ -n "$(current TUBER_TELEGRAM_TOKEN)" ] && [ -z "$(current TUBER_TELEGRAM_OWNER_ID)" ]; then
  say "Your Telegram account"
  systemctl stop tuber.service 2>/dev/null || true
  # Asked again rather than given up: a message that has not arrived yet, or
  # another person's, would otherwise cost a whole new run.
  ask_message="Send your bot any message from your phone, then press Enter"
  while read -rp "$ask_message (s skips): " answer && [ "$answer" != s ]; do
    found="$(telegram_owner || true)"
    if [ -z "$found" ]; then
      ask_message="No message was found. Send the bot one, then press Enter"
      continue
    fi
    read -rp "Answer only the account ${found#* } (${found%% *})? [y/N] " yes || break
    case "$yes" in
      [yY] | [yY][eE][sS])
        store TUBER_TELEGRAM_OWNER_ID "${found%% *}"
        break
        ;;
    esac
    ask_message="Send the bot a message from your own account, then press Enter"
  done
fi

# As tuber, never as root, like telegram_owner. check exits 3 when the chosen
# model is no catalog id or has no gateway token, which is put to the owner: the bot never switches by itself.
model_step() {
  sudo -u tuber "$OPT/node/bin/node" --disable-warning=ExperimentalWarning --env-file="$ENV_FILE" \
    "$OPT/releases/$HEAD_SHA/dist/src/setup-model.js" "$1"
}
code=0
model_step check || code=$?
if [ "$code" = 3 ] && [ -z "$KEEP" ]; then
  say "Chat model"
  # Stopped before the choice changes, so the bot is not reading while its model is set.
  # A changed model keeps the conversation (chat memory spans companies). Start below brings it back.
  systemctl stop tuber.service 2>/dev/null || true
  model_step ask || echo "The chat model was not changed."
elif [ "$code" != 0 ] && [ "$code" != 3 ]; then
  echo "The chat model could not be read; status at the end shows it."
fi

if [ -z "$KEEP" ] && [ -n "$(current TUBER_GOOGLE_CLIENT_ID)" ] && [ -n "$(current TUBER_GOOGLE_CLIENT_SECRET)" ]; then
  say "Your Google sign-in"
  # A kept sign-in may have been revoked or have lapsed, which only a new one mends.
  if [ -z "$(current TUBER_GOOGLE_REFRESH_TOKEN)" ]; then
    question="Sign in to Google now? [Y/n]" default=y
  else
    question="A sign-in is kept. Sign in to Google again? [y/N]" default=n
  fi
  read -rp "$question " answer || answer=n
  case "${answer:-$default}" in
    [yY] | [yY][eE][sS])
      # As tuber, which holds the client; only the token comes back, on stdout.
      if token="$(sudo -u tuber "$OPT/node/bin/node" --disable-warning=ExperimentalWarning --env-file="$ENV_FILE" \
        "$OPT/releases/$HEAD_SHA/dist/src/cli.js" google sign-in)" && [ -n "$token" ]; then
        store TUBER_GOOGLE_REFRESH_TOKEN "$token"
        echo "Signed in."
      else
        echo "Not signed in. Run this script again to try once more."
      fi
      ;;
  esac
fi

say "Updates"
UPDATE_ENV="$ETC/update.env"
if [ -n "$SOURCE" ]; then
  printf "TUBER_SOURCE='%s'\nTUBER_BRANCH='%s'\n" "$SOURCE" "${BRANCH:-main}" >"$UPDATE_ENV"
  chown root:tuber-build "$UPDATE_ENV"
  chmod 0640 "$UPDATE_ENV"
  case "$SOURCE" in
    ssh://* | *@*:*)
      key="$BUILD_HOME/.ssh/id_ed25519"
      if [ ! -e "$key" ]; then
        sudo -u tuber-build install -d -m 0700 "$BUILD_HOME/.ssh"
        sudo -u tuber-build ssh-keygen -q -t ed25519 -N "" -C "tuber-updates" -f "$key"
      fi
      echo "Give this key read access to the source, then press Enter:"
      sudo -u tuber-build cat "$key.pub"
      [ -n "$KEEP" ] || read -r _ || true
      ;;
    /*)
      # The folder belongs to another account; git reads it only when told to.
      for dir in "$SOURCE" "$SOURCE/.git"; do
        sudo -u tuber-build -H git config --global --replace-all safe.directory "$dir" "^$dir\$"
      done
      ;;
  esac
fi
if [ -e "$UPDATE_ENV" ]; then
  echo "New versions are installed from the source named in $UPDATE_ENV."
else
  echo "No update source yet. Run again with --source to have new versions installed."
fi

say "Never sleep"
systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target >/dev/null 2>&1

say "Start"
systemctl daemon-reload
failed=""
if [ -n "$(current TUBER_TELEGRAM_OWNER_ID)" ]; then
  # The service checks its model itself as it starts, once; status shows the result.
  systemctl enable --quiet tuber.service
  "$LIB/activate.sh" "$HEAD_SHA" --start || failed=yes
else
  "$LIB/activate.sh" "$HEAD_SHA"
  echo "The chat bot starts once the Telegram token and account are set."
fi
systemctl enable --quiet --now tuber-update.timer
systemctl enable --quiet --now tuber-browser.socket tuber-browser-public.socket
# Skills with a transform run only here, kept from the network and the agent's files.
systemctl enable --quiet --now tuber-skill.socket
# The 30-day engine is fetched at the one commit this release pins, and its own socket and proxy are started only once it is
# there; without it /last30days says the engine is not installed yet.
say "30-day engine"
engine_commit="$("$OPT/node/bin/node" --input-type=module -e 'const { ENGINE_COMMIT } = await import(process.argv[1]); console.log(ENGINE_COMMIT);' "$OPT/releases/$HEAD_SHA/dist/src/last30/limits.js")"
if "$LIB/last30.sh" "$engine_commit"; then
  systemctl enable --quiet --now tuber-last30-net.socket tuber-last30.socket
  # One real question, as the agent would put it.
  sudo -u tuber "$OPT/node/bin/node" "$OPT/releases/$HEAD_SHA/dist/src/last30/engine-check.js" /run/tuber-last30.sock || true
else
  systemctl disable --quiet --now tuber-last30.socket tuber-last30-net.socket 2>/dev/null || true
  echo "30-day answers stay off until the engine is installed; run this script again to try once more."
fi
# Said by setup itself, so no command after it has to name the unit. A public
# page, because the service is kept from local addresses.
sudo -u tuber "$OPT/node/bin/node" "$OPT/releases/$HEAD_SHA/dist/src/repair/browser-check.js" \
  /run/tuber-browser.sock https://example.com/ || true
# The public lookups' own service: a public page opens, this machine's own addresses do not, the first service keeps its
# own isolation, and a client that goes away leaves nothing running.
sudo -u tuber "$OPT/node/bin/node" "$OPT/releases/$HEAD_SHA/dist/src/research/public-check.js" \
  /run/tuber-browser.sock /run/tuber-browser-public.sock https://example.com/ || true
# A sweep reports to the chat, so it needs the account the bot answers.
if [ -n "$(current TUBER_GOOGLE_REFRESH_TOKEN)" ] && [ -n "$(current TUBER_TELEGRAM_OWNER_ID)" ]; then
  systemctl enable --quiet tuber-sweep.timer tuber-videos.timer
  systemctl restart tuber-sweep.timer tuber-videos.timer
else
  systemctl disable --quiet --now tuber-sweep.timer tuber-videos.timer 2>/dev/null || true
  echo "Newsletter and saved-video sweeps start once Google is signed in and the chat account is set."
fi
# The repair sweep reports to the chat and reaches reading-lite, so it needs the same account.
if [ -n "$(current TUBER_TELEGRAM_TOKEN)" ] && [ -n "$(current TUBER_TELEGRAM_OWNER_ID)" ] && [ -n "$(current TUBER_READINGLITE_TOKEN)" ]; then
  systemctl enable --quiet tuber-repairs.timer
  systemctl restart tuber-repairs.timer
else
  systemctl disable --quiet --now tuber-repairs.timer 2>/dev/null || true
  echo "The failed-reading repair sweep starts once the Telegram account and reading-lite token are set."
fi
# A briefing goes to the chat, so it needs the account the bot answers.
if [ -n "$(current TUBER_TELEGRAM_TOKEN)" ] && [ -n "$(current TUBER_TELEGRAM_OWNER_ID)" ]; then
  systemctl enable --quiet tuber-brief.timer
  systemctl restart tuber-brief.timer
else
  systemctl disable --quiet --now tuber-brief.timer 2>/dev/null || true
  echo "Briefings start once the Telegram token and account are set."
fi

say "Status reader check"
status_isolated
# One question and the answer, as a client would put them. The answer must be a
# whole one: the status folder read, every timer found, the release known.
verdict="$(
  {
    printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"setup","version":"1"}}}'
    printf '%s\n' '{"jsonrpc":"2.0","method":"notifications/initialized"}'
    printf '%s\n' '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"sweeps","arguments":{}}}'
    sleep 3
  } | timeout 20 sudo -u tuber-status /usr/local/bin/tuber-sweeps 2>/dev/null |
    "$OPT/node/bin/node" "$HERE/deploy/status-answer-check.cjs" 2>/dev/null || true
)"
if [ "$verdict" = ok ]; then
  echo "The status reader answered."
else
  echo "The status reader did not answer: ${verdict:-no reply}."
fi

sudo -u tuber /usr/local/bin/tuber-run status || true
[ -z "$failed" ] || die "the bot did not start; see journalctl -u tuber"
# After everything else is done and shown, so a broken reader is a failed setup
# the caller sees in the exit status, not only a line above the rest.
[ "$verdict" = ok ] || die "the status reader did not answer"
