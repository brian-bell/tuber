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
# An ed25519 key is always the same length. Its comment, which ssh-keygen lets a
# person write with spaces, is dropped and never used: only the type and the
# 68-character key are passed on. Anything that could be an option, a second key
# or a command is refused, so is a comment that holds a key type.
pattern='^ssh-ed25519 (AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43})( [A-Za-z0-9@._ -]*)?$'
case "$key" in *$'\n'* | *$'\r'*) refuse ;; esac
[[ $key =~ $pattern ]] || refuse
blob="${BASH_REMATCH[1]}"
comment="${BASH_REMATCH[2]:-}"
case "$comment" in *ssh-* | *ecdsa-* | *sk-*) refuse ;; esac
type=ssh-ed25519
printf 'restrict,from="%s",command="%s" %s %s tuber-sweeps\n' "$FROM" "$READER" "$type" "$blob"
