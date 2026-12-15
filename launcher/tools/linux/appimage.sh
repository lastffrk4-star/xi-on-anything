#!/bin/sh
# The launcher as XI-on-Anything-linux-<arch>.AppImage (in the Docker box beside this script):
# what install.sh puts in ~/Applications and selfupdate.rs replaces. It is for the machine it is
# built on, x86_64 or aarch64.
set -e
arch=$(uname -m)
cd "$(dirname "$0")/../.."
# linuxdeploy (Tauri's AppImage step) and its appimage plugin are AppImages themselves, and with no
# FUSE in a container the plugin will not start: both unpacked here, with a wrapper where Tauri
# looks for each (~/.cache/tauri), so it runs them as they are
export APPIMAGE_EXTRACT_AND_RUN=1 NO_STRIP=1
cache="$HOME/.cache/tauri"
mkdir -p "$cache"
unpacked() { # name url
    if [ ! -d "$cache/$1.d" ]; then
    curl -fsSL -o "$cache/$1.dl" "$2"
    # its squashfs, without running it (an emulator may not run an AppImage's runtime)
    # it starts where the runtime's ELF ends: the section headers' offset, plus their count times size
    f="$cache/$1.dl"
    shoff=$(od -An -t u8 -j 40 -N 8 "$f" | tr -d ' ')
    shentsize=$(od -An -t u2 -j 58 -N 2 "$f" | tr -d ' ')
    shnum=$(od -An -t u2 -j 60 -N 2 "$f" | tr -d ' ')
    off=$((shoff + shentsize * shnum))
    unsquashfs -q -o "$off" -d "$cache/$1.d" "$cache/$1.dl" >/dev/null
    rm -f "$cache/$1.dl"
    fi
    printf '#!/bin/sh\n[ "$1" = --appimage-extract-and-run ] && shift\nexec "%s/%s.d/AppRun" "$@"\n' "$cache" "$1" > "$cache/$1"
    chmod +x "$cache/$1"
}
tools() {
    unpacked "linuxdeploy-07333c6-$arch.AppImage" "https://github.com/tauri-apps/binary-releases/releases/download/linuxdeploy-07333c6/linuxdeploy-$arch.AppImage"
    unpacked linuxdeploy-plugin-appimage.AppImage "https://github.com/linuxdeploy/linuxdeploy-plugin-appimage/releases/download/continuous/linuxdeploy-plugin-appimage-$arch.AppImage"
}
tools
cd src-tauri
target="${CARGO_TARGET_DIR:-$PWD/target}"
bundle="$target/release/bundle/appimage"
rm -f "$bundle"/*.AppImage
# Tauri makes the AppDir; the packing is done here, always the same way (under emulation Tauri's own
# linuxdeploy run fails where the same run by hand does not), with what linuxdeploy leaves to the
# system but a minimal one may lack (fribidi: no SteamOS promise) carried along
# XI_TAURI_CONFIG: a config to merge, relative to src-tauri (the release adds the game with one)
cargo tauri build --bundles appimage ${XI_VERBOSE:+-v} ${XI_TAURI_CONFIG:+--config "$XI_TAURI_CONFIG"} || true
appdir=$(ls -d "$bundle"/*.AppDir | head -1)
[ -d "$appdir" ] || { echo "no AppDir: the build itself failed" >&2; exit 1; }
tools # Tauri deletes a linuxdeploy that failed
[ -x "$cache/linuxdeploy-plugin-gtk.sh" ] || {
    curl -fsSL -o "$cache/linuxdeploy-plugin-gtk.sh" https://raw.githubusercontent.com/tauri-apps/linuxdeploy-plugin-gtk/master/linuxdeploy-plugin-gtk.sh
    chmod +x "$cache/linuxdeploy-plugin-gtk.sh"
}
out="$bundle/XI-on-Anything.AppImage"
rm -f "$out"
(cd "$cache" && LDAI_OUTPUT="$out" "./linuxdeploy-07333c6-$arch.AppImage" --appdir "$appdir" --plugin gtk \
    --library "/usr/lib/$(uname -m)-linux-gnu/libfribidi.so.0" --output appimage)
mkdir -p ../build
cp "$out" "../build/XI-on-Anything-linux-$arch.AppImage"
echo "built build/XI-on-Anything-linux-$arch.AppImage"
