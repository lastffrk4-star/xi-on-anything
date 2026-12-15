//! The recompiled client (host64) the launcher runs for an install. The game is translated and
//! compiled in xi-on-anything's CI for each game build and platform (tools/prebuilt_game.py), and
//! the launcher carries every build's client in its resources: games/<build>/ (the macOS app, or
//! host64 and its files). Nothing is built or downloaded here.
//!
//! The sources and the Windows toolchain below serve the phone builds made on this computer
//! (phone.rs, android.rs).

use serde::Serialize;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

pub const REPO: &str = "https://github.com/ff-on-anything/xi-on-anything.git";
pub const BRANCH: &str = "main";
const APP_NAME: &str = "Final Fantasy XI";
/// Windows: the sources as a tarball of BRANCH
const TARBALL_URL: &str = "https://codeload.github.com/ff-on-anything/xi-on-anything/tar.gz/refs/heads/main";
/// Windows: what a launcher-owned source folder holds instead of .git
const SOURCE_MARK: &str = ".xi-source";

/// Where the client's sources are, and whether the launcher may update them.
pub struct Source {
    pub dir: PathBuf,
    /// the launcher cloned it: fetching and resetting it is fine
    pub owned: bool,
}

/// The launcher's data folder, shared with the game and its tools: the sources, toolchains, clients
/// and Android tools go in it.
pub(crate) const DATA_DIR: &str = "xi-on-anything";
/// The data folder's old name, renamed to DATA_DIR once (migrate_data_root).
const OLD_DATA_DIR: &str = "FFXIRecompile";

/// Where the data folder goes: ~/Library/Application Support (macOS), $XDG_DATA_HOME or
/// ~/.local/share (Linux), %LOCALAPPDATA% (Windows).
fn data_base() -> Option<PathBuf> {
    if cfg!(target_os = "macos") {
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join("Library/Application Support"))
    } else if cfg!(target_os = "linux") {
        std::env::var_os("XDG_DATA_HOME")
            .filter(|d| !d.is_empty())
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/share")))
    } else {
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from)
    }
}

/// The data folder: ~/Library/Application Support/xi-on-anything (macOS),
/// $XDG_DATA_HOME/xi-on-anything (Linux), %LOCALAPPDATA%\xi-on-anything (Windows).
pub(crate) fn data_root() -> Option<PathBuf> {
    data_base().map(|b| b.join(DATA_DIR))
}

/// Linux: the data folder, where the clients and the tools go
pub(crate) fn linux_root() -> Option<PathBuf> {
    data_root()
}

/// Renames the old data folder (FFXIRecompile) to the new one once, when only the old one is there.
/// The game does the same with its own FFXI folder in it, so whichever runs first moves it. When both
/// are there, both are left and the new one is used.
pub fn migrate_data_root() {
    if let Some(base) = data_base() {
        if let Some(said) = migrate_in(&base) {
            eprintln!("{said}");
        }
    }
}

/// migrate_data_root in `base`: what it did, or None when there was nothing to do.
fn migrate_in(base: &Path) -> Option<String> {
    let (old, new) = (base.join(OLD_DATA_DIR), base.join(DATA_DIR));
    if !old.is_dir() {
        return None;
    }
    if new.exists() {
        return Some(format!("data folder: {} and {} are both there; using {}", old.display(), new.display(), new.display()));
    }
    Some(match std::fs::rename(&old, &new) {
        Ok(()) => format!("data folder: renamed {} to {}", old.display(), new.display()),
        Err(e) => format!("data folder: could not rename {} to {}: {e}", old.display(), new.display()),
    })
}

pub(crate) fn owned_dir() -> Option<PathBuf> {
    data_root().map(|r| r.join("source"))
}

pub fn source() -> Source {
    let owned = owned_dir().unwrap_or_else(|| PathBuf::from("xi-on-anything-source"));
    // a clone, a tarball of the kit's commit (Linux), or a tarball of main (Windows)
    if owned.join(".git").is_dir() || owned.join(COMMIT_STAMP).is_file() || owned.join(SOURCE_MARK).is_file() {
        return Source { dir: owned, owned: true };
    }
    // development runs only: a release build on a developer's machine installs as a player's does,
    // rather than building in (and over) their checkout
    let dev = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../ffxi-pc/xi-on-anything");
    if cfg!(debug_assertions) && dev.join("tools").join("setup.py").is_file() {
        return Source { dir: dev, owned: false };
    }
    Source { dir: owned, owned: true }
}

/// The program of the macOS app in `dir`.
fn app_program(dir: &Path) -> PathBuf {
    dir.join(format!("{APP_NAME}.app/Contents/MacOS/{APP_NAME}"))
}
/// The launcher's games: its resources' games/, set at start (lib.rs). XI_GAMES_DIR stands in for
/// it, to try clients a launcher does not carry.
static GAMES: OnceLock<PathBuf> = OnceLock::new();

pub fn set_games_dir(resources: &Path) {
    let _ = GAMES.set(resources.join("games"));
}

fn games_dir() -> PathBuf {
    std::env::var_os("XI_GAMES_DIR")
        .map(PathBuf::from)
        .or_else(|| GAMES.get().cloned())
        .unwrap_or_else(|| PathBuf::from("games"))
}

/// The program in a client's folder.
fn host_in(dir: &Path) -> PathBuf {
    if cfg!(target_os = "macos") {
        app_program(dir)
    } else if cfg!(windows) {
        dir.join("host64.exe")
    } else {
        dir.join("host64")
    }
}

/// The client for a game build, whether the launcher carries it or not.
pub fn host_for(build: &str) -> PathBuf {
    host_in(&games_dir().join(build))
}

/// The client the launcher runs when it does not know the install's game build: none there is
/// one for, so a path that is never there.
pub fn host_path() -> PathBuf {
    host_in(&games_dir().join("unknown"))
}

/// The stamp a build leaves beside the client (xi-on-anything's tools/buildinfo.py stamp()): the
/// app's Contents/Resources/runtime.json, else runtime.json beside host64.
fn stamp(host: &Path) -> Option<serde_json::Value> {
    let dir = host.parent()?;
    let in_app = dir.file_name().is_some_and(|n| n == "MacOS").then(|| dir.parent().map(|c| c.join("Resources")));
    let path = in_app.flatten().unwrap_or_else(|| dir.to_path_buf()).join("runtime.json");
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

/// The version stamped on the client at `host`, if it has one.
pub fn host_version(host: &Path) -> Option<String> {
    stamp(host).and_then(|s| s.get("version")?.as_str().map(str::to_string))
}
#[derive(Serialize, Clone)]
pub struct Status {
    /// the client the launcher would run, and whether it carries it
    pub host: String,
    pub has_host: bool,
    /// the install's game build (a date label, as meta/builds.json)
    pub install_build: Option<String>,
    /// the client version it is (its stamp)
    pub runtime: Option<String>,
}

pub fn status(game: &Path) -> Status {
    let install_build = crate::gamever::host64_build(game).ok().flatten();
    let host = install_build.as_deref().map_or_else(host_path, host_for);
    Status {
        has_host: host.exists(),
        runtime: host_version(&host),
        host: host.to_string_lossy().into_owned(),
        install_build,
    }
}

/// Where an install is, for the window: step n of steps, and how far that step is (None when it
/// cannot say).
#[derive(Serialize, Clone, Default)]
pub struct Progress {
    pub step: u32,
    pub steps: u32,
    pub label: String,
    pub fraction: Option<f32>,
    pub detail: String,
}

pub(crate) fn run_streamed(mut cmd: Command, on_line: &mut dyn FnMut(&str)) -> Result<(), String> {
    let program = format!("{:?}", cmd.get_program());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW: no console for Python, nor for the compilers it starts (they share its
        // hidden one)
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("cannot run {program}: {e}"))?;
    let mut err = child.stderr.take().unwrap();
    let errs = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = err.read_to_string(&mut s);
        s
    });
    // lines end in \n, and progress bars redraw with \r: both end a line here
    let mut out = child.stdout.take().unwrap();
    let mut buf = [0u8; 4096];
    let mut line = Vec::new();
    let mut tail: Vec<String> = Vec::new();
    loop {
        let n = out.read(&mut buf).unwrap_or(0);
        if n == 0 {
            break;
        }
        for &b in &buf[..n] {
            if b == b'\n' || b == b'\r' {
                if !line.is_empty() {
                    let s = String::from_utf8_lossy(&line).into_owned();
                    on_line(&s);
                    tail.push(s);
                    if tail.len() > 12 {
                        tail.remove(0);
                    }
                    line.clear();
                }
            } else {
                line.push(b);
            }
        }
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    let errs = errs.join().unwrap_or_default();
    if status.success() {
        return Ok(());
    }
    let mut lines: Vec<&str> = tail.iter().map(String::as_str).collect();
    lines.extend(errs.lines().rev().take(8).collect::<Vec<_>>().into_iter().rev());
    Err(lines.join("\n").trim().to_string())
}

/// Brings the sources up to date the way this platform got them: a clone is fetched, Windows' tarball
/// of main is downloaded again, and Linux's tarball of the kit's commit is kept (it matches the kit the
/// launcher once built from). Cloning over a tarball's folder fails
/// ("already exists and is not an empty directory"), so only a missing or empty folder is cloned.
pub(crate) fn git(src: &Source, report: &mut dyn FnMut(Progress), step: u32, steps: u32) -> Result<(), String> {
    if !src.owned {
        report(Progress { step, steps, label: "Using the development sources".into(), detail: src.dir.display().to_string(), ..Default::default() });
        return Ok(());
    }
    let has_git = src.dir.join(".git").is_dir();
    if !has_git && (cfg!(windows) || src.dir.join(SOURCE_MARK).is_file()) {
        return fetch_sources(src, report, step, steps);
    }
    if !has_git && src.dir.join(COMMIT_STAMP).is_file() {
        report(Progress { step, steps, label: "Using the installed sources".into(), detail: src.dir.display().to_string(), ..Default::default() });
        return Ok(());
    }
    let mut cmd = Command::new("git");
    if has_git {
        report(Progress { step, steps, label: "Updating the sources".into(), ..Default::default() });
        cmd.arg("-C").arg(&src.dir).args(["fetch", "--depth", "1", "origin", BRANCH]);
        run_streamed(cmd, &mut |_| {})?;
        let mut co = Command::new("git");
        co.arg("-C").arg(&src.dir).args(["checkout", "-q", "-B", BRANCH, "FETCH_HEAD"]);
        run_streamed(co, &mut |_| {})
    } else {
        report(Progress { step, steps, label: "Getting the sources".into(), detail: REPO.into(), ..Default::default() });
        if let Some(parent) = src.dir.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        cmd.args(["clone", "--depth", "1", "--branch", BRANCH, REPO]).arg(&src.dir);
        run_streamed(cmd, &mut |_| {})
    }
}

/// Windows: where the toolchain goes, beside the sources.
pub(crate) fn toolchain_dir() -> Option<PathBuf> {
    owned_dir()?.parent().map(|p| p.join("toolchain"))
}

/// Unpacks a .tar.gz into `into` in-process, leaving out the first `strip` folders of each path (not
/// a system tar: on Windows' PATH there may be Git's GNU tar, which takes C:\ for a host).
pub(crate) fn unpack_tar_gz(archive: &Path, into: &Path, strip: usize) -> Result<(), String> {
    let f = std::fs::File::open(archive).map_err(|e| e.to_string())?;
    let mut t = tar::Archive::new(flate2::read::GzDecoder::new(std::io::BufReader::new(f)));
    for entry in t.entries().map_err(|e| e.to_string())? {
        let mut entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path().map_err(|e| e.to_string())?.into_owned();
        let rel: PathBuf = path.components().skip(strip).collect();
        if rel.as_os_str().is_empty() {
            continue;
        }
        let dst = into.join(&rel);
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        // unpack checks the path stays inside `into`
        entry.unpack(&dst).map_err(|e| format!("{}: {e}", rel.display()))?;
    }
    Ok(())
}

/// Puts `new` in `dir`'s place, the old one removed once the new one is there.
pub(crate) fn replace_dir(new: &Path, dir: &Path) -> Result<(), String> {
    let old = dir.with_extension("old");
    let _ = std::fs::remove_dir_all(&old);
    if dir.exists() {
        std::fs::rename(dir, &old).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    std::fs::rename(new, dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let _ = std::fs::remove_dir_all(&old);
    Ok(())
}

/// Windows: the newest sources as a tarball (no git). What earlier builds left in generated\ and
/// build\ moves into the new tree, so only what changed is translated and compiled again.
fn fetch_sources(src: &Source, report: &mut dyn FnMut(Progress), step: u32, steps: u32) -> Result<(), String> {
    if !src.owned {
        report(Progress { step, steps, label: "Using the development sources".into(), detail: src.dir.display().to_string(), ..Default::default() });
        return Ok(());
    }
    let label = "Getting the sources";
    // XI_SOURCE_TARBALL: another branch's tarball, for trying it before it is on main
    let url = std::env::var("XI_SOURCE_TARBALL").unwrap_or_else(|_| TARBALL_URL.to_string());
    report(Progress { step, steps, label: label.into(), detail: url.clone(), ..Default::default() });
    let parent = src.dir.parent().ok_or("no source parent")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let archive = parent.join("source.tar.gz");
    download(&url, &archive, None, &mut |_, detail| report(Progress { step, steps, label: label.into(), detail, ..Default::default() }))?;
    let new = parent.join("source.new");
    let _ = std::fs::remove_dir_all(&new);
    unpack_tar_gz(&archive, &new, 1)?; // codeload's archive has one top folder, <repo>-<branch>
    let _ = std::fs::remove_file(&archive);
    for keep in ["generated", "build"] {
        let from = src.dir.join(keep);
        if from.is_dir() {
            let to = new.join(keep);
            let _ = std::fs::remove_dir_all(&to);
            std::fs::rename(&from, &to).map_err(|e| format!("{}: {e}", from.display()))?;
        }
    }
    std::fs::write(new.join(SOURCE_MARK), &url).map_err(|e| e.to_string())?;
    replace_dir(&new, &src.dir)
}

/// the file in a tarball's sources that names the commit they are
const COMMIT_STAMP: &str = ".xi-commit";

/// url into dest, reporting how much has come; checked against sha256 when given
pub(crate) fn download(url: &str, dest: &Path, sha256: Option<&str>, on: &mut dyn FnMut(Option<f32>, String)) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    use std::io::Write;
    let agent: ureq::Agent = ureq::Agent::config_builder().timeout_connect(Some(Duration::from_secs(20))).build().into();
    let mut r = agent.get(url).call().map_err(|e| format!("{url}: {e}"))?;
    let total: Option<u64> = r.headers().get("content-length").and_then(|v| v.to_str().ok()?.parse().ok());
    let tmp = dest.with_extension("part");
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut f = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
    let mut body = r.body_mut().as_reader();
    let mut hash = Sha256::new();
    let mut buf = vec![0u8; 1 << 16];
    let (mut got, mut last) = (0u64, Instant::now());
    loop {
        let n = body.read(&mut buf).map_err(|e| format!("{url}: {e}"))?;
        if n == 0 {
            break;
        }
        f.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        hash.update(&buf[..n]);
        got += n as u64;
        if last.elapsed() > Duration::from_millis(200) {
            last = Instant::now();
            on(total.map(|t| got as f32 / t as f32), format!("{:.0} of {} MB", got as f64 / 1e6, total.map_or("?".into(), |t| format!("{:.0}", t as f64 / 1e6))));
        }
    }
    drop(f);
    if let Some(want) = sha256 {
        let have = hash.finalize().iter().map(|b| format!("{b:02x}")).collect::<String>();
        if have != want {
            let _ = std::fs::remove_file(&tmp);
            return Err(format!("{url}: the download is not what it should be (SHA-256 {have})"));
        }
    }
    std::fs::rename(&tmp, dest).map_err(|e| e.to_string())
}

/// A program of the system's (python3, the game, steam), without what the AppImage's AppRun set
/// for the launcher alone: PYTHONHOME and PYTHONPATH inside the AppImage (the system's python3 cannot
/// start with them), and the AppImage's folders in LD_LIBRARY_PATH and PATH (its own libraries: the
/// system's xz, say, cannot load the AppImage's older liblzma). What else is there, Steam's Game Mode
/// runtime and overlay among it, stays.
pub fn system(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let mut cmd = Command::new(program);
    let roots = appimage_roots();
    if roots.is_empty() {
        return cmd;
    }
    for var in ["PYTHONHOME", "PYTHONPATH", "PYTHONDONTWRITEBYTECODE"] {
        cmd.env_remove(var);
    }
    for var in ["LD_LIBRARY_PATH", "PATH"] {
        if let Some(value) = std::env::var_os(var) {
            let kept: Vec<PathBuf> = std::env::split_paths(&value)
                .filter(|p| !p.as_os_str().is_empty() && !roots.iter().any(|r| p.starts_with(r)))
                .collect();
            match std::env::join_paths(kept) {
                Ok(v) if !v.is_empty() => cmd.env(var, v),
                _ => cmd.env_remove(var),
            };
        }
    }
    cmd
}

/// Where the running AppImage is mounted (or unpacked): none when the launcher is not one. APPDIR
/// alone is not enough: a launcher restarted after updating itself inherits the old one's APPDIR
/// (AppRun keeps one that is set), while its AppRun adds the new mount to LD_LIBRARY_PATH; the
/// folder this program runs from (<mount>/usr/bin) says which mount it is.
fn appimage_roots() -> Vec<PathBuf> {
    if std::env::var_os("APPIMAGE").is_none() && std::env::var_os("APPDIR").is_none() {
        return Vec::new();
    }
    let mut roots: Vec<PathBuf> = std::env::var_os("APPDIR").filter(|d| !d.is_empty()).map(PathBuf::from).into_iter().collect();
    let mount = std::env::current_exe().ok().and_then(|exe| Some(exe.parent()?.parent()?.parent()?.to_path_buf()));
    if let Some(mount) = mount.filter(|m| m.parent().is_some()) {
        roots.push(mount);
    }
    roots.retain(|r| r.parent().is_some()); // never "/": that would be every folder
    roots
}

/// a python3 that can run the translation (3.9 or later); when there is none, what each one said
pub(crate) fn python3() -> Result<PathBuf, String> {
    let mut tried = Vec::new();
    for p in ["/usr/bin/python3", "/usr/local/bin/python3", "python3"] {
        match system(p).args(["-c", "import sys; print(sys.version.split()[0]); sys.exit(0 if sys.version_info >= (3, 9) else 1)"]).output() {
            Ok(o) if o.status.success() => return Ok(PathBuf::from(p)),
            Ok(o) => {
                let said = [o.stdout, o.stderr].concat();
                let said = String::from_utf8_lossy(&said);
                tried.push(format!("{p}: {}", said.trim().lines().last().unwrap_or("exited with an error")));
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => tried.push(format!("{p}: {e}")),
        }
    }
    let why = if tried.is_empty() { "none found".to_string() } else { tried.join("; ") };
    Err(format!("No Python 3.9 or later on this system ({why}). SteamOS has one; elsewhere install python3."))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_is_found() {
        // a development machine has the checkout beside this repository; anywhere else, the
        // launcher's own folder
        let s = source();
        assert!(!s.dir.as_os_str().is_empty());
    }

    #[test]
    fn stamp_is_in_the_apps_resources_or_beside_host64() {
        let dir = std::env::temp_dir().join(format!("xi-stamp-{}", std::process::id()));
        let app = dir.join("Final Fantasy XI.app/Contents");
        std::fs::create_dir_all(app.join("MacOS")).unwrap();
        std::fs::create_dir_all(app.join("Resources")).unwrap();
        std::fs::write(app.join("Resources/runtime.json"), r#"{"version":"0.2.0","build":"2026-09-03"}"#).unwrap();
        std::fs::write(dir.join("runtime.json"), r#"{"version":"0.1.0"}"#).unwrap();
        let v = |s: Option<serde_json::Value>| s.and_then(|s| s["version"].as_str().map(str::to_string));
        assert_eq!(v(stamp(&app.join("MacOS/Final Fantasy XI"))).as_deref(), Some("0.2.0"));
        assert_eq!(v(stamp(&dir.join("host64"))).as_deref(), Some("0.1.0"));
        assert!(stamp(&dir.join("nowhere/host64")).is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A phone build over Linux's tarball sources keeps them, rather than cloning into the folder
    /// (git refuses: "already exists and is not an empty directory").
    #[test]
    #[cfg(not(windows))]
    fn git_keeps_kit_tarball_sources() {
        let dir = std::env::temp_dir().join(format!("xi-kit-src-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(COMMIT_STAMP), "abc").unwrap();
        std::fs::write(dir.join("README.md"), "").unwrap();
        let src = Source { dir: dir.clone(), owned: true };
        let mut labels = vec![];
        git(&src, &mut |p| labels.push(p.label), 1, 1).unwrap();
        assert_eq!(labels, ["Using the installed sources"]);
        assert!(!dir.join(".git").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }


    #[test]
    fn migrates_old_data_folder() {
        let base = std::env::temp_dir().join(format!("xi-migrate-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        assert_eq!(migrate_in(&base), None);
        std::fs::create_dir_all(base.join(OLD_DATA_DIR).join("FFXI")).unwrap();
        assert!(migrate_in(&base).unwrap().contains("renamed"));
        assert!(base.join(DATA_DIR).join("FFXI").is_dir() && !base.join(OLD_DATA_DIR).exists());
        // both there: neither is touched
        std::fs::create_dir_all(base.join(OLD_DATA_DIR)).unwrap();
        assert!(migrate_in(&base).unwrap().contains("both"));
        assert!(base.join(OLD_DATA_DIR).is_dir() && base.join(DATA_DIR).join("FFXI").is_dir());
        std::fs::remove_dir_all(&base).unwrap();
    }

    /// A client in the launcher's games/<build> is the one for that build's installs.
    #[test]
    fn carried_client_is_found() {
        let dir = std::env::temp_dir().join(format!("xi-games-{}", std::process::id()));
        let host = host_in(&dir.join("2026-12-03"));
        std::fs::create_dir_all(host.parent().unwrap()).unwrap();
        std::fs::write(&host, "").unwrap();
        std::env::set_var("XI_GAMES_DIR", &dir);
        assert_eq!(host_for("2026-12-03"), host);
        assert!(host_for("2026-12-03").exists() && !host_for("2009-07-09").exists());
        std::env::remove_var("XI_GAMES_DIR");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
