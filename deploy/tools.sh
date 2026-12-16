#!/bin/sh
# Installs the newest yt-dlp and Deno into /opt/tuber/tools. YouTube changes its
# player often and an old yt-dlp stops reading it. Each download must match the
# checksum its release publishes. Runs as tuber-build, which cannot read the
# agent's secrets. Without --now it looks at most once a day.
set -eu
umask 022
tools=/opt/tuber/tools
stamp="$tools/checked"
if [ "${1:-}" != --now ] && [ -n "$(find "$stamp" -mmin -1440 2>/dev/null)" ]; then
  exit 0
fi

case "$(uname -m)" in
  x86_64) ytdlp=yt-dlp_linux deno=deno-x86_64-unknown-linux-gnu.zip ;;
  aarch64) ytdlp=yt-dlp_linux_aarch64 deno=deno-aarch64-unknown-linux-gnu.zip ;;
  *) echo "tools: unsupported processor: $(uname -m)" >&2; exit 1 ;;
esac

work="$(mktemp -d "$tools/.new.XXXXXX")"
trap 'rm -rf "$work"' EXIT
cd "$work"
get() { curl -fsSL --retry 2 --max-time 600 -o "$2" "$1"; }

# newest <name> <file to download> <url of its checksums> <base url>: fetches the
# file when its published checksum differs from the installed one's.
newest() {
  get "$3" sums
  want="$(awk -v file="$2" '$2 == file { print $1 }' sums)"
  [ -n "$want" ] || { echo "tools: no checksum for $2" >&2; return 1; }
  if [ -x "$tools/$1" ] && [ "$want" = "$(cat "$tools/$1.sum" 2>/dev/null || true)" ]; then
    return 1
  fi
  get "$4/$2" "$2"
  echo "$want  $2" | sha256sum -c --quiet || { echo "tools: $2 does not match its checksum" >&2; exit 1; }
}

install_as() {
  chmod 0755 "$1"
  mv -f "$1" "$tools/$2"
  printf '%s\n' "$want" >"$tools/$2.sum"
  echo "tools: installed $2"
}

base=https://github.com/yt-dlp/yt-dlp/releases/latest/download
if newest yt-dlp "$ytdlp" "$base/SHA2-256SUMS" "$base"; then install_as "$ytdlp" yt-dlp; fi
base=https://github.com/denoland/deno/releases/latest/download
if newest deno "$deno" "$base/$deno.sha256sum" "$base"; then
  unzip -q "$deno" deno
  install_as deno deno
fi

[ -x "$tools/yt-dlp" ] && [ -x "$tools/deno" ] || exit 1
touch "$stamp"
