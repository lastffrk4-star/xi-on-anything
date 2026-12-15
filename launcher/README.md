# XI on Anything launcher

The desktop and phone launcher for [xi-on-anything](https://github.com/ff-on-anything/xi-on-anything).
It installs the game and `host64`, keeps accounts for LandSandBoat servers, signs in, and starts
`host64` with what the sign-in produced.

## Account providers

The launcher has no other account system built in. Another kind of account comes from an external
**provider**: a static library with a JSON interface and its own window code. The launcher knows
nothing about what a provider does. See [docs/provider.md](docs/provider.md).

```
XI_PROVIDER=/path/to/provider-dist cargo build
```

Without `XI_PROVIDER` the launcher builds with LandSandBoat accounts only.

## Layout

```
src-tauri/    the Tauri app (Rust): config.rs, game.rs (runs host64), provider.rs (the provider
              interface), gamever.rs (the game's build table)
              gamefiles/: installs FINAL FANTASY XI from Square Enix's installer
              (FFXIFullSetup_US.part1-5, a copy or downloaded): its own RAR5, cabinet and MSI readers
provider/     xi_provider.h, the provider's C header
ui/           the launcher's window (HTML/JS/CSS); provider.js mounts the provider's window code
resources/    ffxi.reg, the base registry handed to host64 (a copy of xi-on-anything's)
docs/         provider.md, the provider contract
```

## Building

The launcher (needs Rust and the Tauri CLI):

```
cd src-tauri
cargo tauri dev
```

In a development run, it looks for `host64` in the `build/` of an `xi-on-anything` checkout next
to this one.

## iPhone and iPad (macOS)

The **iPhone** pill opens the page that puts the game on a phone (`src-tauri/src/phone.rs`): it
checks what a build needs (Xcode and its iOS platform, an Apple ID in Xcode, an app id one of
Xcode's profiles signs, the desktop client's prepared sources, a paired phone with Developer Mode),
then **Build and install** runs xi-on-anything's `tools/build_ios.py install` with the player's
signature. It reads what is on the phone (the app's version and game build, its `patch.ver`) and
says whether anything needs doing. **Update game files** copies from this Mac's install only the
files the provider says changed since the phone's version, then its version files; **Copy game files** does the whole folder once. **Send to phone**
hands an account and its saved passwords to the app, which keeps them in the phone's keychain and
signs in as it by itself.

With an account provider linked (see below), its phone build is used; without one the app signs in
to LandSandBoat servers only. `XI_PHONE_SOURCE` builds from another
xi-on-anything checkout than the desktop client's (a branch not on main yet).

## The iPhone and iPad app (Sideloadly)

The phone app on iOS: this launcher and the game in one app, which a player installs with
[Sideloadly](https://sideloadly.io/). It carries no game code. Play makes the game on the phone
from the player's own install (`src-tauri/src/ios_build.rs`): xi-on-anything's translator in the
app's Python, then its kit compiled and linked by LLVM's clang and lld inside the app (iOS starts
no program of an app's), signed with the player's development certificate (Settings > Game on this
iPhone; iOS loads only code signed by the app's own team), and loaded (`ios_game.rs`). Installs are
the Android app's (Square Enix, a mirror), plus a folder copied in from Files and one put in the
app's Documents with Finder (`gen/apple/Sources/ffxi-launcher/folder_copy.m`).

```
scripts/ios-build.sh ipa                   # build/ios/XI-on-Anything.ipa, unsigned, for Sideloadly
scripts/ios-build.sh sim                   # the simulator's app
scripts/ios-build.sh device <team id>      # a device's app, signed by Xcode
```

`XI_GAMES` names a folder of `tools/prebuilt_game.py` iOS archives (game-libs' `game-apple`
artifact); the Xcode project's "Bundle the game" phase (`scripts/ios-bundle.sh`) puts each in the
app's Frameworks. A test on a device no one is tapping: launch it with `XI_AUTOPLAY_PASSWORD`
(Play at start); errors go to `launcher.log` in the app's data folder.

## Releasing

Bump `version` in `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml`, commit, then:

```
tools/release.sh
```

It tags the commit `v<version>` and pushes the tag. `.github/workflows/launcher-release.yml` then
builds every platform from that commit and publishes them together as one release of this
repository: the Mac zip that `install.sh` installs, the Windows installer, the Linux AppImages, the
Android `.apk`, the iPhone and iPad `.ipa` (unsigned, for Sideloadly), and what Tauri's updater
reads (`latest.json`). Installed desktop launchers update themselves from it. The phone apps are
installed by hand: they do the same work as the desktop (sign in, installs, addons) on the phone.

Secrets: `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (the updater key; its
public half is in `tauri.conf.json`), and `ANDROID_KEYSTORE_B64` and `ANDROID_KEYSTORE_PASS` (the
Android signing key, a PKCS#12 file with alias `xi`). Keep both keys: an installed launcher or
phone app refuses an update signed with another.

A release can link an account provider: set the repository variables `PROVIDER_REPO` (`owner/name`, private) and
`PROVIDER_REF` (a tag or commit; empty means its default branch), and the secret `PROVIDER_TOKEN`
(read access to that repository). Each build runs that repository's `tools/package.py --target <triple> --out <dir>`
and builds with `XI_PROVIDER=<dir>`.

The launcher builds and downloads no game. Each release runs `.github/workflows/game-libs.yml`, which
builds every game build in the private `xi-game-dlls` repository for each platform
(`tools/prebuilt_game.py`), and every launcher carries its platform's set:

- desktops: `games/<build>/` in the bundle's resources (`src-tauri/src/installer.rs`);
  `XI_GAMES_DIR` points a launcher at another folder of them
- Android: `libgame_<build>.so` in the APK (`GameActivity`)
- iOS: `XIGame-<build>.dylib` in the app's Frameworks (`src-tauri/src/ios_game.rs`)
