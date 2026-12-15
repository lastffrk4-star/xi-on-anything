"""Builds the game for players, so their machines never translate it.

  python3 tools/prebuilt_game.py build --dlls <folder> --platform <name>

It translates and compiles every game build in --dlls, a folder with
one <build label>/FFXiMain.dll and FFXi.dll per build (the labels of
recomp/meta/builds.json), as in the xi-game-dlls repository. Each becomes
dist/xi-game-<label>-<platform>.tar.gz, with a game.json naming the build,
platform and client version.

The phones get the game library alone, which their apps carry one per build
(tools/build_android_apk.py --games, launcher/scripts/ios-bundle.sh).
android-arm64's libgame.so runs on the libmain.so of an APK built from the
same commit. ios-arm64's XIGame.dylib is unsigned: Sideloadly signs it with
the rest of the app.

The desktop launchers carry every build's archive unpacked in their
resources as games/<label>/ (launcher-release.yml, installer.rs).
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tarfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import buildinfo  # noqa: E402  pylint: disable=wrong-import-position

ROOT = buildinfo.ROOT
PLATFORMS = ('windows-x64', 'macos-arm64', 'linux-x86_64', 'linux-aarch64',
             'android-arm64', 'ios-arm64')
APP = 'Final Fantasy XI.app'


def run(args):
    print('>', ' '.join(args), flush=True)
    subprocess.check_call(args, cwd=ROOT)


def tool(name, *args):
    run([sys.executable, os.path.join('tools', name)] + list(args))


def android_symbols(lib, which):
    """The dynamic symbols lib defines (which='defined') or needs."""
    from android_toolchain import TC  # pylint: disable=import-outside-toplevel
    out = subprocess.run([str(TC / 'llvm-nm'), '-D', '--' + which + '-only',
                          '--format=just-symbols', lib], check=True,
                         capture_output=True, text=True).stdout
    return set(out.split())


def android_shipped():
    """The APK's libmain.so, built without the game as the release does.

    Returns where a copy of it is.
    """
    tool('build_android.py', 'host', '--native-tls', '--no-game')
    keep = os.path.join(ROOT, 'build', 'libmain-shipped.so')
    shutil.copyfile(os.path.join(ROOT, 'build', 'android', 'libmain.so'), keep)
    return keep


def build_one(a, game):
    """Builds a.platform's client for the game in folder game.

    Returns {name in the archive: path}.
    """
    platform = a.platform
    tool('prepare.py', '--game', game)
    out = os.path.join(ROOT, 'build')
    if platform == 'android-arm64':
        android = os.path.join(out, 'android')
        tool('build_android.py', 'host', '--native-tls', '--split-game')
        game_lib = os.path.join(android, 'libgame.so')
        # libgame.so finds the host in the APK's libmain.so, which is built
        # without the game: it must define all the host's symbols this needs
        host = android_symbols(os.path.join(android, 'libmain.so'), 'defined')
        missing = (android_symbols(game_lib, 'undefined') & host) - \
            android_symbols(a.shipped, 'defined')
        if missing:
            raise SystemExit('libgame.so needs what the shipped libmain.so '
                             'lacks: ' + ', '.join(sorted(missing)[:20]))
        return {'libgame.so': game_lib}
    if platform == 'ios-arm64':
        # unsigned: Sideloadly signs it with the app
        tool('build_ios.py', 'kit', '--sdk', 'iphoneos')
        lib = os.path.join(out, 'ios-iphoneos', 'XIGame.dylib')
        return {'XIGame.dylib': lib}
    if platform == 'windows-x64':
        win = os.path.join(out, 'mingw')
        shutil.rmtree(win, ignore_errors=True)
        tool('build_mingw.py', 'host64', '--out', win)
        # obj/ and the like stay behind: only the files beside host64.exe
        files = {n: os.path.join(win, n) for n in os.listdir(win)
                 if os.path.isfile(os.path.join(win, n))}
    elif platform == 'macos-arm64':
        # the app carries its textures in Resources
        tool('build_posix.py', 'app', '--game', game)
        return {APP: os.path.join(out, APP)}
    else:
        tool('build_posix.py', 'host64', '--game', game, '--kit', a.kit)
        files = {n: os.path.join(out, n) for n in ('host64', 'runtime.json')}
    # the bundled texture packs, which host64 looks for beside itself
    files['textures'] = os.path.join(ROOT, 'assets', 'textures')
    return files


def build(a):
    known = buildinfo.known()
    labels = sorted(d for d in os.listdir(a.dlls) if not d.startswith('.')
                    and os.path.isdir(os.path.join(a.dlls, d)))
    if not labels:
        raise SystemExit('no game builds in ' + a.dlls)
    unknown = [d for d in labels if d not in known]
    if unknown:
        raise SystemExit('not in recomp/meta/builds.json: ' +
                         ', '.join(unknown))
    if a.platform.startswith('linux') and not a.kit:
        raise SystemExit('linux needs --kit (platforms/linux/kit.sh)')
    os.makedirs(a.out, exist_ok=True)
    version = buildinfo.runtime()['version']
    a.shipped = android_shipped() if a.platform == 'android-arm64' else None
    for label in labels:
        files = build_one(a, os.path.abspath(os.path.join(a.dlls, label)))
        info = os.path.join(ROOT, 'build', 'game.json')
        with open(info, 'w', encoding='utf-8') as f:
            json.dump({'build': label, 'platform': a.platform,
                       'runtime': buildinfo.runtime()}, f, indent=1)
        files['game.json'] = info
        name = f'xi-game-{label}-{a.platform}.tar.gz'
        with tarfile.open(os.path.join(a.out, name), 'w:gz') as t:
            for arcname, path in sorted(files.items()):
                t.add(path, arcname)
        print(f'packed {name} (client {version})', flush=True)


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest='cmd', required=True)
    b = sub.add_parser('build')
    b.add_argument('--dlls', required=True)
    b.add_argument('--platform', required=True, choices=PLATFORMS)
    b.add_argument('--kit', help='linux: the kit folder (build_posix.py kit)')
    b.add_argument('--out', default=os.path.join(ROOT, 'dist'))
    a = ap.parse_args()
    if getattr(a, 'kit', None):
        a.kit = os.path.abspath(a.kit)
    build(a)


if __name__ == '__main__':
    main()
