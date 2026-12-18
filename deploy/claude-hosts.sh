#!/bin/bash
# claude-hosts.sh <host>...: writes the addresses of the named hosts, and of this
# machine's name servers, into a systemd drop-in that limits tuber-claude@.service to
# them. Run as root by rollout.sh and hourly by tuber-claude-hosts.timer, because a
# host's addresses change and systemd can name only addresses.
# A host that resolves to nothing public leaves the earlier list alone, and fails
# when there is none: a call that cannot reach Claude fails closed.
set -euo pipefail
DROPIN_DIR=/etc/systemd/system/tuber-claude@.service.d
DROPIN="$DROPIN_DIR/10-claude-hosts.conf"

[ $# -gt 0 ] || { echo "usage: claude-hosts.sh <host>..." >&2; exit 2; }

addresses() {
  local host ip
  for host in "$@"; do
    getent ahosts "$host" | awk '{print $1}' | sort -u | while read -r ip; do
      case "$ip" in
        10.* | 127.* | 169.254.* | 192.168.* | 172.1[6-9].* | 172.2?.* | 172.3[01].* | 100.6[4-9].* | 100.[7-9]?.* | 100.1[01]?.* | 100.12[0-7].* | 0.* | ::1 | fe80:* | fc* | fd* | "") ;;
        *) printf '%s\n' "$ip" ;;
      esac
    done
  done
}

hosts="$(addresses "$@")"
if [ -z "$hosts" ]; then
  [ -f "$DROPIN" ] && { echo "claude-hosts: nothing public resolved; the earlier list stays" >&2; exit 0; }
  echo "claude-hosts: nothing public resolved" >&2
  exit 3
fi
# Only the name servers themselves: the rest of the loopback range is this machine's own services.
# With none named, the C library asks 127.0.0.1.
servers="$(awk '$1 == "nameserver" { print $2; named = 1 } END { if (!named) print "127.0.0.1" }' /etc/resolv.conf | sort -u | tr '\n' ' ')"
install -d -m 0755 "$DROPIN_DIR"
tmp="$(mktemp "$DROPIN_DIR/.hosts.XXXXXX")"
trap 'rm -f "$tmp"' EXIT
# The first line is for rollout.sh prove, which tries one of Claude's own addresses. The reset line drops the unit's own private-range list, which "any" includes.
printf '# Claude: %s\n[Service]\nIPAddressDeny=\nIPAddressDeny=any\nIPAddressAllow=%s%s\n' "$(printf '%s' "$hosts" | tr '\n' ' ')" "$servers" "$(printf '%s' "$hosts" | tr '\n' ' ')" >"$tmp"
chmod 0644 "$tmp"
if [ -f "$DROPIN" ] && cmp -s "$tmp" "$DROPIN"; then exit 0; fi
mv "$tmp" "$DROPIN"
systemctl daemon-reload
