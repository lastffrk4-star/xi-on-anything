#!/usr/bin/env python3
"""Builds the Android host (libmain.so) and device tests with the NDK, ARM64.

  python3 tools/build_android.py deps                 the third-party libraries
  python3 tools/build_android.py host [--native-tls]  libmain.so and build-config.json, from the
        game prepared by tools/build_posix.py prepare
  python3 tools/build_android.py gfxtest --test <name> [--native-tls]   one offscreen GPU fixture
        (tests/<name>_test.c), without the game
  python3 tools/build_android.py tls-test [--native-tls]   the ELF TLS check (platforms/android/tests/android_tls_test.c)
  python3 tools/build_android.py install --device SERIAL [--keystore file.p12 --key-alias xi]
        everything the app needs, from the dependencies (android_deps.py, once) to the API 29 host and
        its APK (build_android_apk.py, signed with --keystore, its password in
        XI_ANDROID_KEYSTORE_PASS), installed over adb on the device SERIAL (`adb devices`) as an
        update that keeps the app's files. The launcher's phone page runs this.

Run tools/android_deps.py first. FFXiMain.dll is translated into
generated/android-all (tools/android_translation.py). FFXi.dll and the
addons are rebuilt from the same prepared files. Desktop outputs are left
alone. Outputs go to build/android (XI_ANDROID_BUILD_DIR). API 28 uses
emulated TLS. --native-tls targets API 29 and its ELF TLS.
"""

import argparse
import concurrent.futures
import hashlib
import json
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

# tools/ itself: the launcher's Python on Windows (the embeddable one, with a ._pth) does not put the
# script's folder on sys.path
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import android_translation  # noqa: E402
from android_toolchain import CACHE, MAKE, ROOT, SDK, SDL, TC  # noqa: E402
import build  # noqa: E402
import build_posix  # noqa: E402

MIN_API = 28
WINDOWS = sys.platform == 'win32'


def clang(api):
    """The NDK's compiler driver for API `api` (a .cmd wrapper on Windows)."""
    return str(TC / f'aarch64-linux-android{api}-clang') + ('.cmd' if WINDOWS else '')


CC = clang(MIN_API)
CXX = CC.replace('-clang.cmd', '-clang++.cmd') if WINDOWS else CC + '++'
AR = str(TC / 'llvm-ar') + ('.exe' if WINDOWS else '')
STRIP = str(TC / 'llvm-strip') + ('.exe' if WINDOWS else '')
ADB = SDK / 'platform-tools' / ('adb.exe' if WINDOWS else 'adb')
OUT = Path(os.environ.get('XI_ANDROID_BUILD_DIR', str(ROOT / 'build/android'))).resolve()
FLAGS = [
    '-O2',
    '-g',
    '-fPIC',
    '-ffixed-x18',
    '-fno-strict-aliasing',
    '-DRT_GUEST_WINDOW',
    '-DFFXI_ANDROID_VULKAN',
    '-DFFXI_MOBILE',
    '-I' + str(ROOT / 'runtime'),
    '-I' + str(ROOT / 'runtime/portable'),
    '-I' + str(OUT / 'generated'),
    '-I' + str(ROOT / 'generated'),
    '-I' + str(ROOT / 'third_party/stb'),
    '-I' + str(SDL / 'include'),
]
# the desktop builders' source lists; Android has no Windows sampler, and links its frame collector below
PORTABLE = build_posix.PORTABLE
HOST = [build_posix.posix(s) for s in build.HOST_BASE if s != 'runtime\\portable\\sampler_win.c']
ADDONS = build_posix.ADDON_SOURCES
WARN = build_posix.GEN_WARNINGS


def run(args, **kw):
    print('> ' + ' '.join(map(str, args))[:200], flush=True)
    args = list(map(str, args))
    # the NDK's drivers are .cmd wrappers on Windows, and cmd.exe takes at most 8191 characters: a
    # long command (libmain.so's link) passes its arguments to clang in a response file instead
    if WINDOWS and args[0].endswith('.cmd') and len(subprocess.list2cmdline(args)) > 7000:
        rsp = OUT / (Path(args[0]).stem + '.rsp')
        rsp.parent.mkdir(parents=True, exist_ok=True)
        rsp.write_text('\n'.join('"' + x.replace('\\', '/') + '"' for x in args[1:]) + '\n')
        args = [args[0], '@' + str(rsp)]
    subprocess.run(args, cwd=ROOT, check=True, **kw)


def compile_one(job):
    src, obj, extra = job
    s = Path(src)
    s = s if s.is_absolute() else ROOT / s
    obj.parent.mkdir(parents=True, exist_ok=True)
    flags = FLAGS + list(extra) + (['-std=c++17'] if s.suffix == '.cpp' else ['-std=c11'])
    if str(src).startswith('generated/'):
        flags += WARN
    compiler = CXX if s.suffix == '.cpp' else CC
    # the compiler and flags are in the key: API 28 emutls and API 29 ELF TLS objects never mix
    key = hashlib.sha256(s.read_bytes() + json.dumps([compiler, flags]).encode()).hexdigest()
    stamp = obj.with_suffix('.stamp')
    # a missing or newer dependency rebuilds it too; depfiles escape spaces and may use paths relative to ROOT
    deps = obj.with_suffix('.d')
    stale = not obj.exists() or not stamp.exists() or not deps.exists() or stamp.read_text() != key
    if not stale:
        dependencies = shlex.split(deps.read_text().replace('\\\n', ' ').split(':', 1)[-1])
        for dependency in dependencies:
            path = Path(dependency)
            if not path.is_absolute():
                path = ROOT / path
            if not path.exists() or path.stat().st_mtime_ns > obj.stat().st_mtime_ns:
                stale = True
                break
    if stale:
        cmd = [compiler] + flags + ['-MMD', '-MF', str(deps), '-c', str(s), '-o', str(obj)]
        r = subprocess.run(cmd, cwd=ROOT, text=True, capture_output=True)
        if r.returncode:
            return str(s), r.stdout + r.stderr
        stamp.write_text(key)
    return str(obj), None


def compile_many(srcs, group, extra=()):
    jobs = [(s, OUT / 'obj' / group / (str(s).replace('/', '_').replace('\\', '_') + '.o'), extra) for s in srcs]
    print(f'{group}: compiling {len(jobs)} files (the ones changed since the last build)', flush=True)
    errors = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
        for name, err in ex.map(compile_one, jobs):
            if err:
                errors.append((name, err))
    if errors:
        for name, err in errors:
            print(name + '\n' + err[-6500:], file=sys.stderr)
        raise SystemExit(1)
    return [j[1] for j in jobs]


def luajit_make(work, tc, cc):
    """LuaJIT's own makefile, cross-compiling with the NDK's compilers in tc (cc: the API's clang)."""
    run(
        [
            MAKE if MAKE.exists() else 'make',
            '-C',
            work / 'src',
            '-j6',
            'BUILDMODE=static',
            'TARGET_SYS=Linux',
            'HOST_CC=' + os.environ.get('XI_HOST_CC', 'clang'),
            'CROSS=' + str(tc) + '/',
            'CC=' + cc,
            'STATIC_CC=' + cc,
            'DYNAMIC_CC=' + cc + ' -fPIC',
            'TARGET_LD=' + cc,
            'TARGET_AR=' + str(tc / Path(AR).name) + ' rcus',
            'TARGET_STRIP=' + str(tc / Path(STRIP).name),
            'XCFLAGS=-DLUAJIT_ENABLE_LUA52COMPAT -fPIC',
            'libluajit.a',
        ]
    )


def library(name):
    lib = ROOT / 'third_party' / name
    m = json.loads((lib / 'manifest.json').read_text())
    archive = OUT / 'lib' / ('lib' + name + '.a')
    archive.parent.mkdir(parents=True, exist_ok=True)
    if name == 'luajit':
        # LuaJIT's makefiles do not track compiler changes, so API 29 builds, whose TLS and unwind
        # objects differ, get a source and build tree of their own
        work = OUT / ('luajit-src' if MIN_API == 28 else f'luajit-src-api{MIN_API}')
        if not work.exists():
            shutil.copytree(lib, work)
        # make splits its variables at spaces: an NDK under one (the launcher's, in macOS's
        # "Application Support") is reached through a link without any, for this build
        tc, link = TC, None
        if ' ' in str(TC) and not WINDOWS:
            link = Path(tempfile.mkdtemp(prefix='xi-ndk-'))
            (link / 'bin').symlink_to(TC, target_is_directory=True)
            tc = link / 'bin'
        cc = str(tc / Path(CC).name)
        try:
            luajit_make(work, tc, cc)
        finally:
            if link:
                shutil.rmtree(link)
        shutil.copyfile(work / 'src/libluajit.a', archive)
    else:
        objs = []
        for i, g in enumerate(m['groups']):
            extra = (
                g['flags']
                + ['-I' + str(lib / d) for d in g['include']]
                + sum((['-idirafter', str(lib / d)] for d in g['idirafter']), [])
            )
            objs += compile_many([str(lib / s) for s in g['sources']], name + str(i), extra)
        run([AR, 'rcs', archive] + objs)
    return archive, ['-I' + str(lib / d) for d in m['public']]


def keep_for(device_objs):
    """--split-game: libmain.so link flags (-u) for the phone's build.h sources.

    They keep every library function those sources call. libmain.so links
    the libraries' archives, which give it only what its own objects call.
    libgame.so finds the rest of its symbols in libmain.so.
    """
    if not device_objs:
        return []
    nm = str(TC / 'llvm-nm') + ('.exe' if WINDOWS else '')
    out = subprocess.run([nm, '-u', '--just-symbol-name'] + [str(o) for o in device_objs], capture_output=True, text=True,
                         check=True).stdout
    defined = subprocess.run([nm, '--defined-only', '--just-symbol-name'] + [str(o) for o in device_objs],
                             capture_output=True, text=True, check=True).stdout
    names = {n.strip() for n in out.splitlines() if n.strip() and not n.endswith(':')}
    names -= {n.strip() for n in defined.splitlines()}
    return ['-Wl,-u,' + n for n in sorted(names)]


def link_game(game_objs, libmain, device_objs, sdl_lib):
    """--split-game: libgame.so, the game for one build, beside libmain.so.

    It holds the translation and the host sources that name the build's
    addresses (build.h). It loads libmain.so as its dependency, so it runs
    only on the libmain.so of the same commit. The APK carries one per game
    build (tools/prebuilt_game.py).
    """
    all_objs = [o for objs in game_objs.values() for o in objs] + list(device_objs)
    run(
        [CC, '-shared', '-Wl,--no-undefined', '-Wl,-soname,libgame.so',
         '-Wl,-z,max-page-size=16384', '-o', OUT / 'libgame.so']
        + all_objs
        + [libmain, sdl_lib, '-lvulkan', '-landroid', '-llog', '-ldl', '-lm']
    )


def main():
    global CC, CXX, MIN_API
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('target', choices=['deps', 'gfxtest', 'host', 'tls-test', 'install'])
    ap.add_argument(
        '--test',
        choices=[
            'gfx',
            'gfx_format',
            'gfx_state',
            'gfx_async',
            'gfx_area',
            'gfx_pass_plan_gpu',
            'gfx_visibility_storage',
        ],
        default='gfx',
        help='Offscreen GPU fixture for gfxtest target',
    )
    ap.add_argument('--native-tls', action='store_true', help='API 29 ELF TLS (default: API 28, emulated TLS)')
    ap.add_argument('--device', help='install: the adb serial of the device')
    ap.add_argument('--keystore', help='install: the key to sign with (build_android_apk.py --keystore)')
    ap.add_argument('--key-alias', default='xi', help="install: the key's alias")
    ap.add_argument(
        '--split-game',
        action='store_true',
        help='host: libmain.so without the game, and libgame.so with it',
    )
    ap.add_argument(
        '--no-game',
        action='store_true',
        help='host, with --split-game: no game files here (CI): '
        'a stub translation, and no libgame.so',
    )
    a = ap.parse_args()
    if a.no_game:
        a.split_game = True
    if a.target == 'install':
        if not a.device:
            ap.error('install needs --device (a serial from adb devices)')
        a.native_tls = True  # API 29 (Android 10) and its ELF TLS, as the docs build
        # the dependencies once (SDL3, glslang): android_deps.py's outputs are what the host links
        if not (CACHE / 'sdl-build/libSDL3.so').exists() or not (CACHE / 'spirv-build.json').exists():
            run([sys.executable, ROOT / 'tools/android_deps.py'])
    if a.native_tls:
        MIN_API = 29
        CC = clang(MIN_API)
        CXX = CC.replace('-clang.cmd', '-clang++.cmd') if WINDOWS else CC + '++'
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / 'generated').mkdir(exist_ok=True)
    if a.target == 'tls-test':
        source = ['platforms/android/tests/android_tls_test.c']
        module = compile_many(source, 'tls-module', ['-DXI_TLS_TEST_MODULE'])
        runner = compile_many(source, 'tls-runner', ['-DXI_TLS_TEST_DRIVER'])
        run([CC, '-shared', '-Wl,-z,max-page-size=16384', '-o', OUT / 'libtls-test.so'] + module)
        run([CC, '-Wl,-z,max-page-size=16384', '-o', OUT / 'tls-test'] + runner + ['-ldl'])
        return
    libs = []
    extra = ['-I' + str(ROOT / 'host/addons'), '-DIMGUI_USER_CONFIG="imconfig_xi.h"']
    if a.target in ('deps', 'host', 'install'):
        for n in ['mbedtls', 'luajit', 'imgui', 'luasocket', 'lfs', 'sqlite']:
            lib, inc = library(n)
            libs.append(lib)
            extra += inc
    if a.target == 'deps':
        return
    spv = json.loads((CACHE / 'spirv-build.json').read_text())
    extra += spv['cflags']
    gfx = [
        'runtime/portable/gfx/gfx_hlsl.c',
        'runtime/portable/gfx/gfx_hlsl_shaders.c',
        'runtime/portable/gfx/gfx_spirv.c',
        'runtime/portable/gfx/gfx_vulkan.cpp',
        'runtime/portable/gfx/gfx_worker.cpp',
    ]
    extra += ['-DFFXI_RENDER_WORKER_BUILD']
    sdl_lib = CACHE / 'sdl-build/libSDL3.so'
    link = (
        ['-Wl,--start-group']
        + libs
        + spv['libs']
        + ['-Wl,--end-group', str(sdl_lib), '-lvulkan', '-llog', '-landroid', '-lm', '-ldl']
    )
    if a.target == 'gfxtest':
        objs = compile_many(
            gfx + ['tests/gfx/' + a.test + '_test.' + ('cpp' if a.test == 'gfx_visibility_storage' else 'c')],
            'gfxtest',
            extra,
        )
        run([CXX, '-Wl,-z,max-page-size=16384', '-static-libstdc++', '-o', OUT / (a.test + '_test')] + objs + link)
        return
    if a.no_game:
        configuration = android_translation.stub_build()
        android_translation.stub_generate()
    else:
        configuration = android_translation.android_build(build.BUILD)
        android_translation.generate(configuration)
    build.BUILD = configuration
    build.BUILD_H = str(OUT / 'generated/build.h')
    build.write_build_h()
    run([sys.executable, ROOT / 'tools/embed_lua.py'])
    objs, game_objs = [], {}
    for part in ['android-all', 'ffxi']:
        sources = sorted(str(x.relative_to(ROOT)) for x in (ROOT / 'generated' / part).glob('*.c'))
        if not sources:
            raise RuntimeError('missing translation: generated/' + part)
        game_objs[part] = compile_many(sources, part, ['-I' + str(ROOT / 'generated' / part)])
        if not a.split_game:
            objs += game_objs[part]
    # the PlayOnline client, when XI_POL names it (build_posix.pol); the sign-in screen offers it
    pol_sources, pol_flags, pol_libs = build_posix.pol('aarch64-linux-android', str(OUT))
    if pol_sources:
        objs += compile_many(pol_sources, 'pol', pol_flags + build_posix.POL_CFLAGS)
    if pol_libs:  # the client's symbols stay out of libmain.so's exports, built here or prebuilt
        link = pol_libs + ['-Wl,--exclude-libs,' + os.path.basename(a) for a in pol_libs] + link
    host_sources = (
        PORTABLE
        + HOST
        + ADDONS
        + gfx
        + ['platforms/android/android_main.c', 'platforms/android/android_overlay.c', 'host/touch.c', 'host/display_fit.c', 'host/benchmark.c']
    )
    host_flags = extra + pol_flags + ['-Dmain=xi_host_main']
    # split: the sources that name a game build's addresses (build.h) go
    # to libgame.so
    device = [s for s in host_sources if a.split_game and build_posix.names_build(s)]
    objs += compile_many([s for s in host_sources if s not in device], 'host', host_flags)
    device_objs = compile_many(device, 'host', host_flags) if device else []
    for source, entry in [
        ('gfx_test.c', 'xi_gfx_test_main'),
        ('gfx_format_test.c', 'xi_format_test_main'),
        ('gfx_state_test.c', 'xi_state_test_main'),
        ('gfx_async_test.c', 'xi_async_test_main'),
        ('gfx_area_test.c', 'xi_area_test_main'),
        ('gfx_pass_plan_gpu_test.c', 'xi_pass_plan_test_main'),
        ('gfx_visibility_storage_test.cpp', 'xi_visibility_storage_test_main'),
    ]:
        objs += compile_many(['tests/gfx/' + source], 'host-' + entry, extra + ['-Dmain=' + entry])
    library_path = OUT / 'libmain.so'
    run(
        [
            CXX,
            '-shared',
        ]
        # split: the game's symbols come from libgame.so, which loads this library as its dependency
        + ([] if a.split_game else ['-Wl,--no-undefined'])
        + [
            '-Wl,-soname,libmain.so',
            '-Wl,-z,max-page-size=16384',
            '-static-libstdc++',
            '-Wl,--export-dynamic',
            '-o',
            library_path,
        ]
        + objs
        + keep_for(device_objs)
        + link
    )
    if pol_libs:  # the shipped library names none of the PlayOnline client's functions (build_posix.POL_CFLAGS)
        shutil.copyfile(library_path, OUT / 'libmain.debug.so')
        run([STRIP, '--strip-all', library_path])
    metadata = {
        'schema': 1,
        'minimum_api': MIN_API,
        'native_tls': MIN_API >= 29,
        'shared_geometry': True,
        'compiler': CC,
        'libmain_sha256': hashlib.sha256(library_path.read_bytes()).hexdigest(),
    }
    (OUT / 'libgame.so').unlink(missing_ok=True)
    if a.split_game:
        metadata['split_game'] = True
        # the stub has none of the functions the host sources call
        if not a.no_game:
            link_game(game_objs, library_path, device_objs, sdl_lib)
    (OUT / 'build-config.json').write_text(json.dumps(metadata, indent=2) + '\n')
    print('built', library_path)
    if a.target == 'install':
        package = [sys.executable, ROOT / 'tools/build_android_apk.py', '--build-dir', OUT]
        if a.keystore:
            package += ['--keystore', a.keystore, '--key-alias', a.key_alias]
        run(package)
        # -r: an update, the app's files kept; -d: an older game build too (the app is debuggable)
        run([ADB, '-s', a.device, 'install', '-r', '-d', OUT / 'xi-native-test.apk'])


if __name__ == '__main__':
    try:
        main()
    except subprocess.CalledProcessError as e:
        # the step's own error is just above; a traceback here would push it out of the launcher's view
        print('failed: ' + ' '.join(map(str, e.cmd))[:300], file=sys.stderr)
        raise SystemExit(1)
