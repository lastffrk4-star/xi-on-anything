//! Running the game: sign in and bring the install up to date (an account provider's accounts do
//! it in their hooks, docs/provider.md), start host64 with the right arguments, and stream its
//! output to the window and a log file.

use crate::config::{Account, LauncherConfig};
use crate::{addons, discord, gamever, installer, lsb, provider};
use serde::Serialize;
use serde_json::json;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

#[derive(Serialize, Clone)]
pub struct GameState {
    /// "idle", "updating", "signing-in", "running", "exited" or "error"
    pub state: &'static str,
    pub message: String,
}

/// The game while it runs, so the window can stop it.
#[derive(Default)]
pub struct Running {
    child: Mutex<Option<Arc<Mutex<Child>>>>,
    busy: Mutex<bool>,
}

/// Where the launcher keeps what it writes: the generated settings, the game's saves, the log.
pub struct Paths {
    pub config_dir: PathBuf,
    pub log_dir: PathBuf,
    pub host: PathBuf,
    pub base_registry: PathBuf,
}

pub struct LaunchRequest {
    pub account: Account,
    pub password: String,
    /// The provider's second password, when its account has one.
    pub second_password: String,
    /// The one-time password: Lsb's two-factor code, or the provider's.
    pub otp: String,
}

fn state(app: &AppHandle, state: &'static str, message: impl Into<String>) {
    discord::game_state(state);
    let _ = app.emit("game-state", GameState { state, message: message.into() });
}

/// The launcher steps aside while the game runs, and comes back when it exits.
/// On macOS it also leaves the Dock while hidden, so the game's is the only icon there.
#[cfg_attr(mobile, allow(unused_variables))]
fn show_window(app: &AppHandle, show: bool) {
    #[cfg(target_os = "macos")]
    {
        let policy = if show { tauri::ActivationPolicy::Regular } else { tauri::ActivationPolicy::Accessory };
        let _ = app.set_activation_policy(policy);
    }
    // a phone has the one window, which the game's activity covers
    #[cfg(desktop)]
    if let Some(w) = app.get_webview_window("main") {
        if show {
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
        } else {
            let _ = w.hide();
        }
    }
}

fn log_line(app: &AppHandle, log: &Mutex<Option<File>>, line: &str) {
    if let Some(f) = log.lock().unwrap().as_mut() {
        let _ = writeln!(f, "{line}");
    }
    let _ = app.emit("game-log", line.to_string());
}

/// One overlay in a folder of overlays, for the Game files sheet.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Overlay {
    pub name: String,
    pub path: String,
}

/// A ROM, ROM2.., sound, sound2.. folder: what makes a folder an overlay (host64's vfs dat_root).
fn is_dat_root(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let rest = lower.strip_prefix("rom").or_else(|| lower.strip_prefix("sound"));
    rest.is_some_and(|r| r.bytes().all(|b| b.is_ascii_digit()))
}

fn is_overlay(dir: &Path) -> bool {
    fs::read_dir(dir).is_ok_and(|entries| {
        entries.flatten().any(|e| e.path().is_dir() && is_dat_root(&e.file_name().to_string_lossy()))
    })
}

/// The overlays in a folder of them (XIPivot's DATs folder: DATs/<mod>/ROM...), in name order as
/// host64 takes them; empty when the folder is an overlay itself, or holds none.
pub fn overlays(folder: &Path) -> Vec<Overlay> {
    if is_overlay(folder) {
        return Vec::new();
    }
    let mut found: Vec<Overlay> = fs::read_dir(folder)
        .map(|entries| {
            entries
                .flatten()
                .filter(|e| !e.file_name().to_string_lossy().starts_with('.') && is_overlay(&e.path()))
                .map(|e| Overlay { name: e.file_name().to_string_lossy().into_owned(), path: e.path().to_string_lossy().into_owned() })
                .collect()
        })
        .unwrap_or_default();
    found.sort_by(|a, b| a.name.cmp(&b.name));
    found
}

/// The folders host64 gets as --dats: each overlay folder as it is, and each folder of overlays as
/// its overlays without the ones turned off. host64 takes 8.
fn dat_folders(account: &Account) -> Vec<String> {
    let mut out = Vec::new();
    for d in account.dats.iter().filter(|d| !d.is_empty()) {
        let inside = overlays(Path::new(d));
        if inside.is_empty() {
            out.push(d.clone());
        } else {
            out.extend(inside.into_iter().map(|o| o.path).filter(|p| !account.overlays_off.contains(p)));
        }
    }
    out.truncate(8);
    out
}

/// A Windows path in its plain form: "\\?\C:\..." (what canonicalize and Tauri's resource folder
/// give) as "C:\...", and "\\?\UNC\server\share" as "\\server\share". host64 hands its paths to the
/// game as the game's own, and neither knows the verbatim form: a --game of "\\?\C:\..." left the
/// game looking in "C:\?\C:\...", and it quit before it opened a window. Others pass unchanged.
pub fn plain_path(p: &str) -> String {
    if let Some(rest) = p.strip_prefix(r"\\?\") {
        if rest.get(..4).is_some_and(|u| u.eq_ignore_ascii_case(r"UNC\")) {
            return format!(r"\\{}", &rest[4..]);
        }
        let b = rest.as_bytes();
        if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
            return rest.to_string();
        }
    }
    p.to_string()
}

fn path_arg(p: &Path) -> String {
    plain_path(&p.to_string_lossy())
}

/// host64's command line (without the password, which goes in FFXI_PASSWORD). A provider's
/// accounts add their own arguments (`play.prepare`).
fn host_args(paths: &Paths, account: &Account, otp: &str) -> Vec<String> {
    let mut a: Vec<String> = vec!["--game".into(), plain_path(&account.game_path)];
    a.extend(["--reg".into(), path_arg(&paths.base_registry)]);
    a.extend(["--reg-overlay".into(), path_arg(&paths.config_dir.join("saved.reg"))]);
    a.extend(["--reg-final".into(), path_arg(&paths.config_dir.join("settings.reg"))]);
    a.extend(["--data-dir".into(), path_arg(&paths.config_dir)]);
    for d in dat_folders(account) {
        a.extend(["--dats".into(), plain_path(&d)]);
    }
    // the frame rate is modern.cfg's (Settings > Display and the game's Config > Advanced both
    // write it there), which host64 reads when no --fps-divisor is given
    if account.profile.cexi_client() {
        // its custom items and gear, spells and abilities (full falls back to items when the
        // overlay lacks the enlarged menu DAT)
        a.extend(["--cexi".into(), "full".into()]);
    }
    if account.is_lsb() {
        a.extend(["--server".into(), account.server.clone()]);
        a.extend(["--user".into(), account.login.clone()]);
        // the version the server asked the launcher's sign-in for, should host64 sign in itself
        let v = lsb::loader_version(&account.server);
        if v != lsb::LOADER_VERSION {
            a.extend(["--loader-version".into(), format!("{}.{}.{}", v[0], v[1], v[2])]);
        }
        if !otp.is_empty() {
            a.extend(["--otp".into(), otp.to_string()]);
        }
        for (flag, port) in [("--authport", account.auth_port), ("--dataport", account.data_port), ("--viewport", account.view_port)] {
            if port != 0 {
                a.extend([flag.into(), port.to_string()]);
            }
        }
    }
    a
}

/// What a provider's `play.prepare` asks of host64: more arguments, environment, and a stdin pipe.
#[derive(Default)]
struct Extra {
    args: Vec<String>,
    env: Vec<(String, String)>,
    stdin: bool,
}

fn prepare(account: &Account, host_version: Option<&str>, mobile: bool) -> Result<Extra, String> {
    let v = provider::call("play.prepare", json!({ "account": account, "host_version": host_version, "mobile": mobile }))?;
    let strings = |k: &str| -> Vec<String> { v[k].as_array().into_iter().flatten().filter_map(|a| a.as_str().map(str::to_string)).collect() };
    Ok(Extra {
        args: strings("args"),
        env: v["env"].as_object().into_iter().flatten().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect(),
        stdin: v["stdin"].as_bool().unwrap_or(false),
    })
}

fn check(paths: &Paths, account: &Account, host_given: bool) -> Result<(), String> {
    if account.game_path.is_empty() || !Path::new(&account.game_path).join("FFXiMain.dll").exists() {
        return Err("Set the account's FINAL FANTASY XI folder (the one with FFXiMain.dll).".into());
    }
    // with no host64 of the player's own, the launcher's own for the install (ensure_client)
    if !host_given && !paths.host.exists() && installer::status(Path::new(&account.game_path)).install_build.is_none() {
        return Err("This version of the game can't be played with the launcher yet.".into());
    }
    if host_given && !paths.host.exists() {
        return Err(format!("host64 is not at {}. Build it, or change it in Game files.", paths.host.display()));
    }
    if account.is_lsb() {
        if account.login.is_empty() {
            return Err("The account has no account name.".into());
        }
        if account.server.is_empty() {
            return Err("The account has no server.".into());
        }
    } else if let Some(msg) = provider::call("account.check", json!({ "account": account }))?.as_str() {
        return Err(msg.to_string());
    }
    if account.profile.cexi_client() {
        let name = account.profile.name();
        match account.dats.iter().find(|d| !d.is_empty()) {
            None => return Err(format!("{name} needs its DAT (pivot) folder: set it in the account, or in Game files › DAT overlays.")),
            Some(d) if !Path::new(d).is_dir() => return Err(format!("{name}'s DAT (pivot) folder is not there: {d}")),
            Some(_) => {}
        }
    }
    Ok(())
}

pub fn launch(app: AppHandle, running: Arc<Running>, cfg: LauncherConfig, paths: Paths, req: LaunchRequest) -> Result<(), String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = running;
        return launch_mobile(&app, &cfg, &paths, &req);
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    launch_desktop(app, running, cfg, paths, req)
}

/// Android: the game is an activity of this app (android_game.rs), which makes its own code from
/// the install and finds the game, data folder and base registry in the app's storage. It gets the
/// account's sign-in and the launcher's settings; a provider's account signs in on the game's own
/// screen for now (the game carries the provider's client there).
#[cfg(any(target_os = "android", target_os = "ios"))]
fn launch_mobile(app: &AppHandle, cfg: &LauncherConfig, paths: &Paths, req: &LaunchRequest) -> Result<(), String> {
    let account = &req.account;
    fs::create_dir_all(&paths.config_dir).map_err(|e| e.to_string())?;
    let settings = paths.config_dir.join("settings.reg");
    fs::write(&settings, cfg.game.to_reg()).map_err(|e| e.to_string())?;
    // after the game activity's own defaults, which these replace (host64 keeps the last of each):
    // the account's install, and the launcher's data folder, where its addons are (as on a PC)
    let mut args: Vec<String> = vec!["--reg-final".into(), settings.to_string_lossy().into_owned()];
    if !account.game_path.is_empty() {
        args.extend(["--game".into(), account.game_path.clone()]);
    }
    args.extend(["--data-dir".into(), paths.config_dir.to_string_lossy().into_owned()]);
    addons::for_launch(&paths.config_dir, &account.id)?;
    // the phone's game starts with its addon host off (android_main.c): on when the account has any
    // addon enabled, which it then runs from the same data folder, as host64 does on a PC
    if cfg!(target_os = "android") && addons::for_phone(&paths.config_dir, Some(&account.id)).is_ok_and(|s| !s.names.is_empty()) {
        args.extend(["--android-addons".into(), "1".into()]);
    }
    // the frame rate is modern.cfg's (Settings > Display, and the game's Config > Advanced), as on a
    // PC: no --fps-divisor, which would override it. One from before it moved there goes there once.
    let modern = crate::advanced::modern_file(&paths.config_dir);
    if !crate::advanced::read_kv(&modern).contains_key("fps_divisor") && cfg.game.fps_divisor != 1 {
        crate::advanced::write_kv(&modern, "fps_divisor", Some(&cfg.game.fps_divisor.clamp(1, 4).to_string()))?;
    }
    // as host_args does on a PC: the account's DAT overlays (those not turned off), CatsEyeXI's
    // content for its own and Phoenix's servers, and what a provider's account adds
    for d in dat_folders(account) {
        args.extend(["--dats".into(), d]);
    }
    if account.profile.cexi_client() {
        args.extend(["--cexi".into(), "full".into()]);
    }
    let mut env: Vec<(String, String)> = Vec::new();
    if !account.is_lsb() {
        let extra = prepare(account, None, true)?;
        args.extend(extra.args);
        env.extend(extra.env);
    }
    if account.is_lsb() {
        args.extend(["--server".into(), account.server.clone(), "--user".into(), account.login.clone()]);
        let v = lsb::loader_version(&account.server);
        if v != lsb::LOADER_VERSION {
            args.extend(["--loader-version".into(), format!("{}.{}.{}", v[0], v[1], v[2])]);
        }
        if !req.otp.is_empty() {
            args.extend(["--otp".into(), req.otp.clone()]);
        }
        for (flag, port) in [("--authport", account.auth_port), ("--dataport", account.data_port), ("--viewport", account.view_port)] {
            if port != 0 {
                args.extend([flag.into(), port.to_string()]);
            }
        }
        env.push(("FFXI_PASSWORD".into(), req.password.clone()));
    }
    #[cfg(target_os = "android")]
    crate::android_game::start(&account.game_path, &args, &env)?;
    #[cfg(target_os = "ios")]
    crate::ios_game::start(app, &account.game_path, &args, &env)?;
    state(app, "exited", format!("{} opened in the game.", account.login));
    Ok(())
}

#[cfg(not(target_os = "android"))]
fn launch_desktop(app: AppHandle, running: Arc<Running>, cfg: LauncherConfig, paths: Paths, req: LaunchRequest) -> Result<(), String> {
    check(&paths, &req.account, !cfg.host_program.is_empty())?;
    fs::create_dir_all(&paths.config_dir).map_err(|e| e.to_string())?;
    fs::write(paths.config_dir.join("settings.reg"), cfg.game.to_reg()).map_err(|e| e.to_string())?;
    // a frame rate from before it moved to modern.cfg (GameSettings.fps_divisor), once
    let modern = crate::advanced::modern_file(&paths.config_dir);
    if !crate::advanced::read_kv(&modern).contains_key("fps_divisor") && cfg.game.fps_divisor != 1 {
        crate::advanced::write_kv(&modern, "fps_divisor", Some(&cfg.game.fps_divisor.clamp(1, 4).to_string()))?;
    }
    {
        let mut busy = running.busy.lock().unwrap();
        if *busy {
            return Err("The game is already running.".into());
        }
        *busy = true;
    }

    thread::spawn(move || {
        discord::begin_play(&req.account);
        let result = run(&app, &running, &cfg, &paths, req);
        discord::end_play();
        *running.child.lock().unwrap() = None;
        *running.busy.lock().unwrap() = false;
        show_window(&app, true);
        match result {
            Ok(msg) => state(&app, "exited", msg),
            Err(msg) => state(&app, "error", msg),
        }
    });
    Ok(())
}

fn run(app: &AppHandle, running: &Running, cfg: &LauncherConfig, paths: &Paths, req: LaunchRequest) -> Result<String, String> {
    let account = &req.account;
    if !account.is_lsb() {
        // the provider signs in and brings the install up to date first, and says how it goes
        provider::call("play.begin", json!({ "account": account, "secrets": secrets(&req) }))?;
        if !gamever::host64_version(Path::new(&account.game_path))?.is_some() {
            return Err(format!(
                "host64 cannot run this build of the game yet: FFXiMain.dll {} needs an xi-on-anything build update.",
                &gamever::ffximain_sha256(Path::new(&account.game_path))?[..12]
            ));
        }
    }
    // the recompiled client, built for this install's game build
    let host = ensure_client(cfg, account)?.unwrap_or_else(|| paths.host.clone());
    let extra = if account.is_lsb() { Extra::default() } else { prepare(account, installer::host_version(&host).as_deref(), false)? };

    let mut lsb_session = None;
    if account.is_lsb() {
        // The session Login left open, or a new sign-in: host64 signs in with it rather than
        // signing in again, which would replace it and end the profile server's access with the old one.
        state(app, "signing-in", format!("Signing in to {} as {}…", account.server, account.login));
        lsb_session = Some(lsb_session_for_play(account, &req)?);
    }

    let _ = fs::create_dir_all(&paths.log_dir);
    let log_path = paths.log_dir.join("host64.log");
    let log = Arc::new(Mutex::new(File::create(&log_path).ok()));
    // the account's addons on (addons.rs account_cfg)
    addons::for_launch(&paths.config_dir, &account.id)?;
    let mut args = host_args(paths, account, &req.otp);
    args.extend(extra.args);
    // Settings › Graphics API; a client without that back end, or from before --gfx, uses its own
    args.extend(crate::gfx::args(&cfg.gfx));
    log_line(app, &log, &format!("> {} {}", host.display(), args.join(" ")));

    let mut cmd = installer::system(&host);
    // a provider may answer host64's requests on its stdin (`play.line`)
    cmd.args(&args).stdin(if extra.stdin { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(dir) = host.parent() {
        cmd.current_dir(dir);
    }
    cmd.envs(extra.env.iter().map(|(k, v)| (k, v)));
    if account.is_lsb() {
        // a host64 that does not know FFXI_LSB_SESSION signs in with the password
        cmd.env("FFXI_PASSWORD", &req.password);
        if let Some(session) = lsb_session {
            cmd.env("FFXI_LSB_SESSION", session.env_value());
        }
    }
    // the game's Discord presence keeps the launcher's start time and server name (discord.rs)
    cmd.env("FFXI_DISCORD_START", discord::start_secs().to_string())
        .env("FFXI_DISCORD_SERVER", discord::server_label(account));
    if cfg.game.gpu_probe {
        cmd.env("FFXI_PROBE", "gpu");
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW: its output comes here
    }
    let mut child = cmd.spawn().map_err(|e| format!("Cannot start {}: {e}", host.display()))?;
    let answers = child.stdin.take().map(|w| Arc::new(Mutex::new(w)));
    let pipes: Vec<Box<dyn Read + Send>> = vec![
        Box::new(child.stdout.take().unwrap()),
        Box::new(child.stderr.take().unwrap()),
    ];
    for pipe in pipes {
        let (app, log, answers, account_id) = (app.clone(), log.clone(), answers.clone(), account.id.clone());
        thread::spawn(move || {
            for line in BufReader::new(pipe).lines().map_while(Result::ok) {
                log_line(&app, &log, &line);
                if let Some(answers) = &answers {
                    relay_line(&account_id, &line, answers.clone());
                }
            }
        });
    }
    let child = Arc::new(Mutex::new(child));
    *running.child.lock().unwrap() = Some(child.clone());
    state(app, "running", format!("Playing as {}", account.name_or_login()));
    show_window(app, false);

    let status = loop {
        if let Some(status) = child.lock().unwrap().try_wait().map_err(|e| e.to_string())? {
            break status;
        }
        thread::sleep(Duration::from_millis(500));
    };
    if let Err(e) = addons::after_game(&paths.config_dir, &account.id) {
        log_line(app, &log, &format!("The account's addons.cfg was not kept: {e}"));
    }
    if account.is_lsb() {
        if provider::extends_lsb() {
            let _ = provider::call("lsb.exited", json!({ "account": account, "password": req.password, "otp": req.otp }));
        }
    } else {
        let _ = provider::call("play.exited", json!({ "account": account, "code": status.code() }));
    }
    match status.code() {
        Some(0) => Ok("The game exited.".into()),
        Some(c) => Err(format!("The game exited with code {c}. The log is at {}.", log_path.display())),
        None => Ok("The game was stopped.".into()),
    }
}

/// The passwords and code typed for a sign-in, as the provider gets them.
fn secrets(req: &LaunchRequest) -> serde_json::Value {
    json!({ "password": req.password, "second_password": req.second_password, "otp": req.otp })
}

/// A LandSandBoat session for Play: the one Login left open, or a new sign-in.
fn lsb_session_for_play(account: &Account, req: &LaunchRequest) -> Result<lsb::Session, String> {
    if provider::extends_lsb() {
        let v = provider::call("lsb.play", json!({ "account": account, "password": req.password, "otp": req.otp }))?;
        if let Some(s) = v.get("session").filter(|s| !s.is_null()) {
            if let Ok(session) = serde_json::from_value(s.clone()) {
                return Ok(session);
            }
        }
    }
    lsb::sign_in(&account.server, account.auth_port, &account.login, &req.password, &req.otp)
}

/// Signs in to check an account, without starting the game. A provider's account: its own sign-in,
/// kept open for whatever the provider offers beside it. LandSandBoat: the auth exchange alone
/// (lsb.rs).
pub fn login(app: &AppHandle, cfg: &LauncherConfig, req: &LaunchRequest) -> Result<String, String> {
    let a = &req.account;
    if a.is_lsb() {
        if a.login.is_empty() {
            return Err("The account has no account name.".into());
        }
        if a.server.is_empty() {
            return Err("The account has no server.".into());
        }
        if Path::new(&a.game_path).join("FFXiMain.dll").exists() {
            ensure_client(cfg, a)?;
        }
        state(app, "signing-in", format!("Signing in to {} as {}…", a.server, a.login));
        let session = lsb::sign_in(&a.server, a.auth_port, &a.login, &req.password, &req.otp)?;
        // a provider that extends LandSandBoat accounts keeps the session for what it adds
        let more = if provider::extends_lsb() {
            match provider::call("lsb.signed_in", json!({ "account": a, "session": session })) {
                Ok(_) => String::new(),
                Err(e) => format!(" {e}"),
            }
        } else {
            String::new()
        };
        Ok(format!("Signed in to {} as {}.{more}", a.server, a.login))
    } else {
        if let Some(msg) = provider::call("account.check", json!({ "account": a }))?.as_str() {
            return Err(msg.to_string());
        }
        let game = Path::new(&a.game_path);
        if a.game_path.is_empty() || !game.join("FFXiMain.dll").exists() {
            return Err("Set the account's FINAL FANTASY XI folder (the one with FFXiMain.dll).".into());
        }
        // whether host64 can run what is installed, which asks no one
        ensure_client(cfg, a)?;
        let r = provider::call("signin", json!({ "account": a, "secrets": secrets(req) }))?;
        Ok(r["message"].as_str().unwrap_or("Signed in.").to_string())
    }
}

/// Hands one host64 output line to the provider, and its reply (if any) back to host64's stdin.
/// Off the reader's thread, so the game's output keeps flowing while the provider answers.
fn relay_line(account_id: &str, line: &str, answers: Arc<Mutex<std::process::ChildStdin>>) {
    if !provider::available() {
        return;
    }
    let (account_id, line) = (account_id.to_string(), line.to_string());
    thread::spawn(move || {
        let Ok(v) = provider::call("play.line", json!({ "account_id": account_id, "line": line })) else { return };
        if let Some(reply) = v["reply"].as_str() {
            let _ = answers.lock().unwrap().write_all(reply.as_bytes());
        }
    });
}

/// The client for an account: the one the launcher carries for the install's game build. None
/// when the player names their own host64 (Game files › Advanced): that one is used as it is.
fn ensure_client(cfg: &LauncherConfig, account: &Account) -> Result<Option<PathBuf>, String> {
    // Android and iOS: the game is in this app, one library per game build
    if !cfg.host_program.is_empty() || cfg!(any(target_os = "android", target_os = "ios")) {
        return Ok(None);
    }
    let status = installer::status(Path::new(&account.game_path));
    match status.install_build {
        None => Err("This version of the game can't be played with the launcher yet.".into()),
        Some(_) if status.has_host => Ok(Some(PathBuf::from(status.host))),
        Some(build) => Err(format!("This launcher has no game for game version {build}: update the launcher.")),
    }
}

pub fn stop(running: &Running) {
    if let Some(child) = running.child.lock().unwrap().as_ref() {
        let _ = child.lock().unwrap().kill();
    }
}

pub fn is_running(running: &Running) -> bool {
    *running.busy.lock().unwrap()
}

impl Account {
    fn name_or_login(&self) -> &str {
        if self.name.is_empty() {
            &self.login
        } else {
            &self.name
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::Profile;

    fn paths() -> Paths {
        Paths { config_dir: "cfg".into(), log_dir: "log".into(), host: "host64".into(), base_registry: "ffxi.reg".into() }
    }

    #[test]
    fn cexi_adds_its_flag_and_needs_its_dats() {
        let mut a = Account { login: "me".into(), server: "server.catseyexi.com".into(), ..Default::default() };
        assert!(!host_args(&paths(), &a, "").contains(&"--cexi".to_string()));
        a.profile = Profile::Phoenix;
        assert!(host_args(&paths(), &a, "").windows(2).any(|w| w[0] == "--cexi" && w[1] == "full"));
        a.profile = Profile::Cexi;
        let args = host_args(&paths(), &a, "");
        assert!(args.windows(2).any(|w| w[0] == "--cexi" && w[1] == "full"));

        let game = std::env::temp_dir().join(format!("cexi-check-{}", std::process::id()));
        std::fs::create_dir_all(&game).unwrap();
        std::fs::write(game.join("FFXiMain.dll"), b"").unwrap();
        let mut p = paths();
        p.host = game.join("FFXiMain.dll"); // any file that exists
        a.game_path = game.to_string_lossy().into_owned();
        assert!(check(&p, &a, true).unwrap_err().contains("pivot"));
        a.dats = vec![game.join("missing").to_string_lossy().into_owned()];
        assert!(check(&p, &a, true).unwrap_err().contains("not there"));
        a.dats = vec![a.game_path.clone()];
        assert!(check(&p, &a, true).is_ok());
        let _ = std::fs::remove_dir_all(&game);
    }

    #[test]
    fn a_folder_of_overlays_goes_as_its_overlays_less_those_turned_off() {
        let root = std::env::temp_dir().join(format!("pivot-{}", std::process::id()));
        for d in ["DATs/ffxi-hd/ROM2", "DATs/catseyexi/ROM", "DATs/ffxi-lofi/sound", "DATs/ffxi-maps/1024x1024/ROM", "single/ROM"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        let s = |p: std::path::PathBuf| p.to_string_lossy().into_owned();
        let dats = root.join("DATs");
        let names: Vec<_> = overlays(&dats).into_iter().map(|o| o.name).collect();
        assert_eq!(names, ["catseyexi", "ffxi-hd", "ffxi-lofi"]); // maps holds no ROM folder of its own
        assert!(overlays(&root.join("single")).is_empty());

        let mut a = Account { dats: vec![s(dats.clone()), s(root.join("single"))], ..Default::default() };
        a.overlays_off = vec![s(dats.join("ffxi-hd"))];
        assert_eq!(dat_folders(&a), [s(dats.join("catseyexi")), s(dats.join("ffxi-lofi")), s(root.join("single"))]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn plain_paths() {
        assert_eq!(plain_path(r"\\?\C:\Program Files (x86)\Games\SquareEnix\FINAL FANTASY XI"), r"C:\Program Files (x86)\Games\SquareEnix\FINAL FANTASY XI");
        assert_eq!(plain_path(r"\\?\E:\XI on Anything\ffxi.reg"), r"E:\XI on Anything\ffxi.reg");
        assert_eq!(plain_path(r"\\?\UNC\nas\games\FFXI"), r"\\nas\games\FFXI");
        assert_eq!(plain_path(r"C:\plain"), r"C:\plain");
        assert_eq!(plain_path(r"\\server\share"), r"\\server\share");
        assert_eq!(plain_path("/home/deck/FFXI"), "/home/deck/FFXI");
        assert_eq!(plain_path(r"\\?\GLOBALROOT\x"), r"\\?\GLOBALROOT\x");
        assert_eq!(plain_path(r"\\?\"), r"\\?\");
    }
}
