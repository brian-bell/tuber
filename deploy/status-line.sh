#!/bin/bash
# Prints the authorized_keys line that lets one key start the status reader and
# nothing else, from the tailnet only. Run by setup.sh; the key is checked here.
#   status-line.sh '<one ssh-ed25519 public key>'
set -euo pipefail

# restrict turns off every forwarding, terminal and agent feature at once.
# The ranges are Tailscale's: 100.64.0.0/10 and its fd7a:115c:a1e0::/48.
FROM="100.64.0.0/10,fd7a:115c:a1e0::/48"
READER=/usr/local/bin/tuber-sweeps

refuse() {
  # Never echoes the value: a mistyped one may carry options or a secret.
  echo "--status-key takes one ssh-ed25519 public key and nothing else" >&2
  exit 1
}

[ $# = 1 ] || refuse
key="$1"
# An ed25519 key is always the same length. Its comment is dropped, and so is
# anything that could be an option: a value that is not exactly a key is refused.
pattern='^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}( [A-Za-z0-9@._-]+)?$'
case "$key" in *$'\n'* | *$'\r'*) refuse ;; esac
[[ $key =~ $pattern ]] || refuse
read -r type blob _ <<<"$key"
printf 'restrict,from="%s",command="%s" %s %s tuber-sweeps\n' "$FROM" "$READER" "$type" "$blob"
