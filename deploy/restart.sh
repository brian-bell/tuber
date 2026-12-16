#!/bin/sh
# The one step of an update that needs root.
set -eu
flag=/var/lib/tuber-build/restart
[ -e "$flag" ] || exit 0
rm -f "$flag"
systemctl try-restart tuber.service
