#!/usr/bin/env bash
# Installs what the RapidRAW Web Studio works with, on the computer where RapidRAW Web runs:
#   PhotoCraft (layers, required), GIMP 3 (filters) and Blender 4.2+ (light, sparks, 3D letters).
#
#   rrweb/studio/setup.sh [--check] [--system] [--upgrade] [--only photocraft|gimp|blender]
#
#   --check     only show what is there
#   --system    install GIMP and Blender with the package manager (pacman, dnf, zypper, apt; asks for your sudo password)
#               instead of Flatpak for your user
#   --upgrade   also replace the PhotoCraft in ~/.local/opt/photocraft with the latest release
#   --only      just this program (repeatable)
#
# Without --system nothing outside your home is changed. RapidRAW Web finds the programs by itself within a minute.
set -euo pipefail

check=0 system=0 upgrade=0 only=()
while [ $# -gt 0 ]; do
  case "$1" in
    --check) check=1; shift ;;
    --system) system=1; shift ;;
    --upgrade) upgrade=1; shift ;;
    --only) [ $# -ge 2 ] || { echo "--only needs a program" >&2; exit 2; }; only+=("$2"); shift 2 ;;
    -h|--help) sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
[ ${#only[@]} -gt 0 ] || only=(photocraft gimp blender)
[ "$(uname -s)" = Linux ] || { echo "This script is for Linux. Install PhotoCraft, GIMP 3 and Blender from their websites; RapidRAW Web finds them." >&2; exit 1; }

say() { printf '\033[1m%s\033[0m\n' "$*"; }
has() { command -v "$1" >/dev/null 2>&1; }
flat() { has flatpak && flatpak info "$1" >/dev/null 2>&1; }
version() { "$@" --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+(\.[0-9]+)?' | head -1 || true; }
# at_least 3.0 3.0.4
at_least() { [ -n "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | head -1)" = "$1" ]; }

photocraft_cli() {
  for f in "$(command -v photocraft-cli || true)" "$HOME/.local/bin/photocraft-cli" "$HOME/.local/opt/photocraft/bin/photocraft-cli"; do
    [ -n "$f" ] && [ -x "$f" ] && { echo "$f"; return; }
  done
  return 0
}
found() { # prints the version when the program is there and new enough
  local v=""
  case "$1" in
    photocraft) local c; c="$(photocraft_cli)"; [ -z "$c" ] || v="$(version "$c")"; at_least 0.23 "$v" && echo "$v" ;;
    gimp)
      for c in gimp-console gimp-console-3 gimp-console-3.0 gimp-console-3.2; do has $c && { v="$(version $c)"; break; }; done
      at_least 3.0 "$v" && { echo "$v"; return; }
      flat org.gimp.GIMP && { v="$(version flatpak run --command=gimp-console org.gimp.GIMP)"; at_least 3.0 "$v" && echo "$v (Flatpak)"; } ;;
    blender)
      has blender && v="$(version blender)"
      at_least 4.2 "$v" && { echo "$v"; return; }
      flat org.blender.Blender && { v="$(version flatpak run org.blender.Blender)"; at_least 4.2 "$v" && echo "$v (Flatpak)"; } ;;
    *) echo "Unknown program: $1" >&2; exit 2 ;;
  esac
  return 0
}

install_photocraft() {
  local arch v url tmp top b
  case "$(uname -m)" in x86_64) arch=x86_64 ;; aarch64|arm64) arch=aarch64 ;; *) echo "No PhotoCraft build for $(uname -m)" >&2; return 1 ;; esac
  # releases/latest redirects to releases/tag/v<version>
  v="$(curl -fsSLI -o /dev/null -w '%{url_effective}' https://github.com/storytold/photocraft/releases/latest | sed -n 's#.*/tag/v\{0,1\}\([0-9][0-9.]*\)$#\1#p')"
  [ -n "$v" ] || { echo "Could not find the latest PhotoCraft release" >&2; return 1; }
  if [ "$(found photocraft)" = "$v" ]; then say "PhotoCraft $v is the latest"; return; fi
  url="https://github.com/storytold/photocraft/releases/download/v$v/photocraft-$v-linux-$arch.tar.gz"
  say "PhotoCraft $v → ~/.local/opt/photocraft"
  tmp="$(mktemp -d)"
  curl -fL --progress-bar -o "$tmp/pc.tar.gz" "$url"
  mkdir "$tmp/x" && tar -xzf "$tmp/pc.tar.gz" -C "$tmp/x"
  top="$(find "$tmp/x" -type f -name photocraft-cli -path '*/bin/*' -print -quit)"
  [ -n "$top" ] || { rm -rf "$tmp"; echo "photocraft-cli not found in $url" >&2; return 1; }
  mkdir -p "$HOME/.local/opt" "$HOME/.local/bin"
  rm -rf "$HOME/.local/opt/photocraft.old"
  [ ! -e "$HOME/.local/opt/photocraft" ] || mv "$HOME/.local/opt/photocraft" "$HOME/.local/opt/photocraft.old"
  mv "$(dirname "$(dirname "$top")")" "$HOME/.local/opt/photocraft"
  rm -rf "$HOME/.local/opt/photocraft.old" "$tmp"
  for b in "$HOME/.local/opt/photocraft/bin/"photocraft*; do ln -sf "$b" "$HOME/.local/bin/$(basename "$b")"; done
}
install_app() { # name, Flatpak id
  if [ "$system" = 1 ]; then
    if has pacman; then sudo pacman -S --needed "$1"
    elif has dnf; then sudo dnf install "$1"
    elif has zypper; then sudo zypper install "$1"
    elif has apt-get; then sudo apt-get install "$1"
    else echo "No known package manager; run again without --system for Flatpak" >&2; return 1; fi
  elif has flatpak; then
    flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
    flatpak install --user -y flathub "$2"
  else
    echo "Flatpak is not installed. Run this script again with --system to use your package manager." >&2; return 1
  fi
}

failed=0
for p in "${only[@]}"; do
  v="$(found "$p")"
  if [ -n "$v" ] && ! { [ "$p" = photocraft ] && [ "$upgrade" = 1 ]; }; then say "✓ $p $v"; continue; fi
  if [ "$check" = 1 ]; then echo "✗ $p is missing or too old"; failed=1; continue; fi
  case "$p" in
    photocraft) install_photocraft || failed=1 ;;
    gimp) install_app gimp org.gimp.GIMP || failed=1 ;;
    blender) install_app blender org.blender.Blender || failed=1 ;;
  esac
  v="$(found "$p")"
  if [ -n "$v" ]; then say "✓ $p $v"; else echo "✗ $p is not ready (the package may be too old: PhotoCraft 0.23, GIMP 3.0 and Blender 4.2 are needed)"; failed=1; fi
done
[ "$failed" = 1 ] || say "Ready. In RapidRAW Web: right-click a photo → Productivity → Studio, or ask your AI client for a studio look."
exit "$failed"
