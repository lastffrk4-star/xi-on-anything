#!/bin/bash
# Xcode build phase (gen/apple/project.yml): the game for each game build, copied into the app's
# Frameworks from XI_GAMES (tools/prebuilt_game.py's iOS archives, one per build) as
# XIGame-<build>.dylib. The app loads the one for the install (src-tauri/src/ios_game.rs). Without
# XI_GAMES the app carries no game.
set -euo pipefail
[ -n "${XI_GAMES:-}" ] || exit 0
APP="$CODESIGNING_FOLDER_PATH"
# an unsigned build (the .ipa Sideloadly signs): signed ad hoc here, Sideloadly signs them again
: "${EXPANDED_CODE_SIGN_IDENTITY:=-}"
mkdir -p "$APP/Frameworks"
rm -f "$APP"/Frameworks/XIGame-*.dylib
tmp="$(mktemp -d)"
for archive in "$XI_GAMES"/xi-game-*-ios-arm64.tar.gz; do
  [ -e "$archive" ] || { echo "no iOS game archives in $XI_GAMES" >&2; exit 1; }
  rm -rf "$tmp"/*
  tar -xzf "$archive" -C "$tmp" game.json XIGame.dylib
  build="$(/usr/bin/python3 -c 'import json, sys; print(json.load(open(sys.argv[1]))["build"])' "$tmp/game.json")"
  lib="$APP/Frameworks/XIGame-$build.dylib"
  cp "$tmp/XIGame.dylib" "$lib"
  install_name_tool -id "@rpath/XIGame-$build.dylib" "$lib"
  /usr/bin/codesign --force --sign "$EXPANDED_CODE_SIGN_IDENTITY" --timestamp=none "$lib"
  echo "game $build"
done
rm -rf "$tmp"
