# Sourced by setup.sh, which sets STATUS_HOME, HERE and die; the tests set them too.
# Every file here must belong to whoever runs this: root, under setup's root gate. A
# test runs it as an ordinary user, with stand-ins for id, getent and passwd first on PATH.
# Everything an earlier run or another hand could have left for the status reader
# is judged here, before anything is installed or changed, and a run that finds
# something it did not make stops and names it. Nothing is moved or deleted: what
# is not this script's is the owner's to look at.
# A plain file of root's that no other account can write and the reader can read.
plain_root_file() {
  local mode
  # Judged on what the path leads to, which is what sshd and the reader open; a link
  # is refused whatever it leads to.
  [ -f "$1" ] && [ ! -L "$1" ] && [ "$(stat -L -c %u -- "$1")" = "$EUID" ] || return 1
  mode="$(stat -L -c %a -- "$1")"
  [ $((8#$mode & 022)) = 0 ] && [ $((8#$mode & 004)) = 4 ]
}

status_preflight() {
  local entry path
  if id tuber-status >/dev/null 2>&1; then
    # An account of that name that was not made here could have another home, which
    # sshd would read keys from, a usable password, or other groups.
    [ "$(getent passwd tuber-status | cut -d: -f6,7)" = "$STATUS_HOME:/bin/sh" ] || die "an account named tuber-status exists with another home or shell; remove or fix it"
    [ "$(passwd -S tuber-status | cut -d' ' -f2)" = L ] || die "the account tuber-status has a usable password; lock it"
    [ "$(id -nG tuber-status)" = tuber-status ] || die "tuber-status belongs to other groups, which could open what it must not; remove it from them"
  fi
  # Folders root writes into: real folders that only root can change, as setup makes them.
  for path in "$STATUS_HOME" "$STATUS_HOME/.ssh"; do
    [ -e "$path" ] || [ -L "$path" ] || continue
    [ -d "$path" ] && [ ! -L "$path" ] && [ "$(stat -c '%u:%a' -- "$path")" = "$EUID:755" ] ||
      die "$path is not a folder that only root can change; remove it"
  done
  if [ -d "$STATUS_HOME" ]; then
    for entry in "$STATUS_HOME"/.[!.]* "$STATUS_HOME"/..?* "$STATUS_HOME"/*; do
      [ -e "$entry" ] || [ -L "$entry" ] || continue
      case "$entry" in "$STATUS_HOME/.ssh" | "$STATUS_HOME/updater-failed.json") ;; *) die "$entry is in the status home and is not this script's; remove it" ;; esac
    done
    path="$STATUS_HOME/updater-failed.json"
    if [ -e "$path" ] || [ -L "$path" ]; then
      plain_root_file "$path" || die "$path is not a file of root's that only root can write and the reader can read; remove it"
    fi
  fi
  if [ -d "$STATUS_HOME/.ssh" ]; then
    for entry in "$STATUS_HOME/.ssh"/.[!.]* "$STATUS_HOME/.ssh"/..?* "$STATUS_HOME/.ssh"/*; do
      [ -e "$entry" ] || [ -L "$entry" ] || continue
      [ "$entry" = "$STATUS_HOME/.ssh/authorized_keys" ] || die "$entry is in the status home and is not this script's; remove it"
    done
  fi
  # The key file, whether a new key will replace it or not: absent, or exactly the
  # one line this script writes for one key, in a plain file of root's.
  path="$STATUS_HOME/.ssh/authorized_keys"
  if [ -e "$path" ] || [ -L "$path" ]; then
    local line
    plain_root_file "$path" && [ "$(wc -c <"$path")" -le 1000 ] ||
      die "$path is not a key file of root's that only root can write and the reader can read; remove it"
    # The shell's text of the file would drop a null byte; the bytes themselves are
    # compared with the line the script would write for the key in it.
    line="$(head -n 1 -- "$path" | tr -d '\0')"
    [[ $line =~ \ (ssh-ed25519\ AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43})\ tuber-sweeps$ ]] &&
      cmp -s -- "$path" <("$HERE/deploy/status-line.sh" "${BASH_REMATCH[1]}" 2>/dev/null) ||
      die "$path is not the key line this script writes; remove it"
  fi
}

