// The FINAL FANTASY XI launcher: accounts and connections (LandSandBoat, or an account provider's), the game's
// settings, and starting host64 with the right arguments. Same program on macOS and Windows.

mod addons;
mod advanced;
mod android;
#[cfg(target_os = "android")]
mod android_game;
mod appicon;
mod art;
mod bugreport;
mod config;
mod deck;
mod discord;
mod game;
mod gamefiles;
mod gfx;
mod installer;
#[cfg(target_os = "ios")]
mod ios_game;
mod installs;
mod lsb;
mod gamever;
mod phone;
mod provider;
mod selfupdate;
#[cfg(any(target_os = "linux", test))]
mod steamart;

use config::LauncherConfig;
use game::{LaunchRequest, Paths, Running};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, State};

const KEYCHAIN_SERVICE: &str = "com.rubymatrix.xi-launcher";

fn config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_config_dir().map_err(|e| e.to_string())
}

/// An account's keychain entry: `<id>` for its password, `<id>:second` for the provider's second one.
fn keychain(key: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, key).map_err(|e| e.to_string())
}

/// Linux: the saved passwords in a file only this user can read (~/.config/<identifier>/passwords.json,
/// mode 0600). A Steam Deck in Game Mode runs no keyring service, so there is nothing safer to ask.
#[cfg(target_os = "linux")]
mod secret_file {
    use std::collections::HashMap;
    use std::path::PathBuf;

    fn path() -> Option<PathBuf> {
        let base = std::env::var_os("XDG_CONFIG_HOME")
            .filter(|d| !d.is_empty())
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))?;
        Some(base.join("com.rubymatrix.xi-launcher").join("passwords.json"))
    }

    pub fn load() -> HashMap<String, String> {
        path().and_then(|p| std::fs::read_to_string(p).ok()).and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
    }

    pub fn save(all: &HashMap<String, String>) -> Result<(), String> {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let p = path().ok_or("no home folder")?;
        std::fs::create_dir_all(p.parent().unwrap()).map_err(|e| e.to_string())?;
        let tmp = p.with_extension("tmp");
        let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp).map_err(|e| e.to_string())?;
        f.write_all(serde_json::to_string(all).map_err(|e| e.to_string())?.as_bytes()).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &p).map_err(|e| e.to_string())
    }
}

/// A saved password: the OS keychain's, or (Linux) the passwords file's.
fn secret_get(key: &str) -> Option<String> {
    #[cfg(target_os = "linux")]
    return secret_file::load().remove(key);
    #[cfg(not(target_os = "linux"))]
    keychain(key).ok()?.get_password().ok()
}

fn secret_set(key: &str, value: &str) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let mut all = secret_file::load();
        all.insert(key.to_string(), value.to_string());
        return secret_file::save(&all);
    }
    #[cfg(not(target_os = "linux"))]
    keychain(key)?.set_password(value).map_err(|e| e.to_string())
}

fn secret_delete(key: &str) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let mut all = secret_file::load();
        return if all.remove(key).is_some() { secret_file::save(&all) } else { Ok(()) };
    }
    #[cfg(not(target_os = "linux"))]
    match keychain(key)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

fn second_key(account_id: &str) -> String {
    format!("{account_id}:second")
}

/// The key the second password was kept under before it had a general name.
fn legacy_second_key(account_id: &str) -> String {
    format!("{account_id}:sqex")
}

fn forget(passwords: &Passwords, key: &str) -> Result<(), String> {
    passwords.0.lock().unwrap().remove(key);
    secret_delete(key)
}

/// The password to use: the one typed, stored when the account says to remember it, else the one
/// in the keychain. Returns it and whether the keychain now holds it.
fn password_for(passwords: &Passwords, key: &str, typed: String, remember: bool, saved: bool) -> Result<(String, bool), String> {
    if typed.is_empty() {
        return stored_password(passwords, key).map(|p| (p, true)).ok_or_else(|| String::new());
    }
    let mut saved = saved;
    if remember {
        secret_set(key, &typed)?;
        saved = true;
    }
    passwords.0.lock().unwrap().insert(key.to_string(), typed.clone());
    Ok((typed, saved))
}

/// Passwords read from (or given to) the keychain this run, so a second Play does not ask again.
#[derive(Default)]
struct Passwords(std::sync::Mutex<std::collections::HashMap<String, String>>);

fn stored_password(passwords: &Passwords, key: &str) -> Option<String> {
    let mut cache = passwords.0.lock().unwrap();
    if let Some(p) = cache.get(key) {
        return Some(p.clone());
    }
    let p = secret_get(key).or_else(|| {
        // a second password kept before the key had its general name
        let id = key.strip_suffix(":second")?;
        secret_get(&legacy_second_key(id))
    })?;
    cache.insert(key.to_string(), p.clone());
    Some(p)
}

/// host64 when the configuration names none: in the app bundle as its own app (macOS:
/// Contents/Helpers/FINAL FANTASY XI.app, so the game has its own Dock icon and name), beside the
/// launcher (Windows, or a plain build), else none: the launcher runs the client it carries for the
/// install (installer.rs).
fn default_host() -> PathBuf {
    let name = if cfg!(windows) { "host64.exe" } else { "host64" };
    let mut candidates = Vec::new();
    if let Some(dir) = std::env::current_exe().ok().and_then(|e| e.parent().map(|p| p.to_path_buf())) {
        candidates.push(dir.join("../Helpers/FINAL FANTASY XI.app/Contents/MacOS").join(name));
        candidates.push(dir.join(name));
    }
    candidates.iter().find(|p| p.exists()).cloned().unwrap_or_else(installer::host_path)
}

fn default_registry(app: &AppHandle) -> PathBuf {
    app.path()
        .resolve("ffxi.reg", tauri::path::BaseDirectory::Resource)
        .ok()
        .filter(|p| p.exists())
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../resources/ffxi.reg"))
}

fn paths(app: &AppHandle, cfg: &LauncherConfig) -> Result<Paths, String> {
    Ok(Paths {
        config_dir: config_dir(app)?,
        log_dir: app.path().app_log_dir().map_err(|e| e.to_string())?,
        host: if cfg.host_program.is_empty() { default_host() } else { PathBuf::from(&cfg.host_program) },
        base_registry: if cfg.base_registry.is_empty() { default_registry(app) } else { PathBuf::from(&cfg.base_registry) },
    })
}

#[derive(Serialize)]
struct Defaults {
    host_program: String,
    base_registry: String,
    config_dir: String,
    log_dir: String,
    /// the launcher's own version (tauri.conf.json)
    version: String,
}

#[tauri::command]
fn get_config(app: AppHandle) -> Result<LauncherConfig, String> {
    Ok(config::load(&config_dir(&app)?))
}

#[tauri::command]
fn save_config(app: AppHandle, cfg: LauncherConfig) -> Result<(), String> {
    let dir = config_dir(&app)?;
    // accounts that went away take their stored passwords with them
    for old in config::load(&dir).accounts {
        if !cfg.accounts.iter().any(|a| a.id == old.id) {
            for key in [old.id.clone(), second_key(&old.id), legacy_second_key(&old.id)] {
                let _ = secret_delete(&key);
            }
        }
    }
    config::save(&dir, &cfg)
}

#[tauri::command]
fn get_defaults(app: AppHandle) -> Result<Defaults, String> {
    let p = paths(&app, &LauncherConfig::default())?;
    Ok(Defaults {
        host_program: p.host.to_string_lossy().into_owned(),
        base_registry: p.base_registry.to_string_lossy().into_owned(),
        config_dir: p.config_dir.to_string_lossy().into_owned(),
        log_dir: p.log_dir.to_string_lossy().into_owned(),
        version: app.package_info().version.to_string(),
    })
}

/// The client's Config > Advanced settings as its own files have them (advanced.rs).
#[tauri::command]
fn advanced_read(app: AppHandle) -> Result<advanced::Advanced, String> {
    Ok(advanced::read(&config_dir(&app)?))
}

#[tauri::command]
fn advanced_set(app: AppHandle, file: String, key: String, value: Option<String>) -> Result<(), String> {
    advanced::set(&config_dir(&app)?, &file, &key, value.as_deref())
}

/// The graphics back ends this platform has, marked by what the launcher's client has (gfx.rs).
#[tauri::command]
async fn gfx_backends(app: AppHandle) -> Result<gfx::Backends, String> {
    let host = paths(&app, &config::load(&config_dir(&app)?))?.host;
    tauri::async_runtime::spawn_blocking(move || gfx::backends(&host)).await.map_err(|e| e.to_string())
}

#[tauri::command]
fn game_defaults() -> config::GameSettings {
    config::GameSettings::default()
}

/// Forgets both of an account's stored passwords.
#[tauri::command]
fn forget_password(passwords: State<Passwords>, account_id: String) -> Result<(), String> {
    forget(&passwords, &account_id)?;
    let _ = forget(&passwords, &legacy_second_key(&account_id));
    forget(&passwords, &second_key(&account_id))
}

#[derive(Serialize)]
struct Saved {
    password: bool,
    second_password: bool,
}

/// An account's passwords for a sign-in. An empty one is taken from the keychain; a given one is
/// stored there when the account says to remember it, and the same for the Square Enix password.
/// Also returns which of them the keychain now holds (the window records that in the account).
fn credentials(
    passwords: &Passwords,
    account: &config::Account,
    password: String,
    second_password: String,
) -> Result<(String, String, Saved), String> {
    // a provider's account says what its sign-in asks for (docs/provider.md, account.needs)
    let needs = if account.is_lsb() { serde_json::Value::Null } else { provider::call("account.needs", serde_json::json!({ "account": account }))? };
    let label = needs["password_label"].as_str().unwrap_or("password").to_string();
    let (password, password_saved) =
        password_for(&passwords, &account.id, password, account.save_password, account.password_saved)
            .map_err(|e| if e.is_empty() { format!("Enter the {label}.") } else { e })?;
    let (second_password, second_saved) = if needs["second_password"].as_bool().unwrap_or(false) {
        let second_label = needs["second_label"].as_str().unwrap_or("second password").to_string();
        password_for(&passwords, &second_key(&account.id), second_password, account.save_password, account.second_password_saved)
            .map_err(|e| if e.is_empty() { format!("Enter the {second_label}.") } else { e })?
    } else {
        (String::new(), account.second_password_saved)
    };
    Ok((password, second_password, Saved { password: password_saved, second_password: second_saved }))
}

fn find_account(cfg: &LauncherConfig, account_id: &str) -> Result<config::Account, String> {
    cfg.accounts.iter().find(|a| a.id == account_id).cloned().ok_or_else(|| "No such account.".into())
}

/// Stores an account's passwords as the account form gives them: an empty one is left as it is.
#[tauri::command]
fn set_passwords(app: AppHandle, passwords: State<Passwords>, account_id: String, password: String, second_password: String) -> Result<Saved, String> {
    let cfg = config::load(&config_dir(&app)?);
    let account = find_account(&cfg, &account_id)?;
    let mut saved = Saved { password: account.password_saved, second_password: account.second_password_saved };
    for (key, value, flag) in [
        (account.id.clone(), password, &mut saved.password),
        (second_key(&account.id), second_password, &mut saved.second_password),
    ] {
        if value.is_empty() {
            continue;
        }
        secret_set(&key, &value)?;
        passwords.0.lock().unwrap().insert(key, value);
        *flag = true;
    }
    Ok(saved)
}

#[derive(Serialize)]
struct InstallInfo {
    /// FFXiMain.dll is there
    found: bool,
    /// what the install holds (its version file, else the build host64 knows FFXiMain.dll as)
    version: String,
    /// host64 can run this FFXiMain.dll
    supported: bool,
    /// the first 12 hex digits of FFXiMain.dll's SHA-256, for an unsupported build
    build: String,
    /// Android: the install's build when the app plays it, else the newest it knows, so the
    /// window can say which an unsupported install should be
    plays: String,
}

/// The overlays in a folder of overlays (XIPivot's DATs folder), empty for a single overlay.
#[tauri::command]
fn list_overlays(folder: String) -> Vec<game::Overlay> {
    game::overlays(std::path::Path::new(&folder))
}

/// What a FINAL FANTASY XI folder holds, for the Game files sheet. Local only: no version check.
#[tauri::command]
async fn install_info(game_path: String) -> Result<InstallInfo, String> {
    tauri::async_runtime::spawn_blocking(move || install_info_now(game_path))
        .await
        .map_err(|e| e.to_string())
}

fn install_info_now(game_path: String) -> InstallInfo {
    let game = std::path::Path::new(&game_path);
    if game_path.is_empty() || !game.join("FFXiMain.dll").exists() {
        return InstallInfo { found: false, version: String::new(), supported: false, build: String::new(), plays: String::new() };
    }
    let sha = gamever::ffximain_sha256(game).unwrap_or_default();
    // a build host64 knows: the game is downloaded for it (installer.rs)
    let (supported, plays) = match gamever::host64_build(game).ok().flatten() {
        Some(label) => (true, label),
        None => (false, gamever::newest_build().unwrap_or_default()),
    };
    InstallInfo {
        found: true,
        version: gamever::installed_version(game).unwrap_or_else(|| "unknown".into()),
        supported,
        build: sha.get(..12).unwrap_or_default().to_string(),
        plays,
    }
}

/// Starts the game for an account (see credentials). Returns which passwords the keychain holds.
#[tauri::command]
fn launch(
    app: AppHandle,
    running: State<Arc<Running>>,
    passwords: State<Passwords>,
    account_id: String,
    password: String,
    second_password: String,
    otp: String,
) -> Result<Saved, String> {
    let cfg = config::load(&config_dir(&app)?);
    let account = find_account(&cfg, &account_id)?;
    let (password, second_password, saved) = credentials(&passwords, &account, password, second_password)?;
    let paths = paths(&app, &cfg)?;
    game::launch(app, running.inner().clone(), cfg, paths, LaunchRequest { account, password, second_password, otp })?;
    Ok(saved)
}

#[derive(Serialize)]
struct LoggedIn {
    saved: Saved,
    message: String,
}

/// Signs in without starting the game: a provider's account its own way, LandSandBoat the auth
/// exchange alone. Progress goes out as game-state.
#[tauri::command]
async fn login(
    app: AppHandle,
    passwords: State<'_, Passwords>,
    account_id: String,
    password: String,
    second_password: String,
    otp: String,
) -> Result<LoggedIn, String> {
    let cfg = config::load(&config_dir(&app)?);
    let account = find_account(&cfg, &account_id)?;
    let (password, second_password, saved) = credentials(&passwords, &account, password, second_password)?;
    let req = LaunchRequest { account, password, second_password, otp };
    let message = tauri::async_runtime::spawn_blocking(move || game::login(&app, &cfg, &req))
        .await
        .map_err(|e| e.to_string())??;
    Ok(LoggedIn { saved, message })
}

/// Whether the launcher carries the recompiled client for an account's install (installer.rs).
#[tauri::command]
async fn client_status(game_path: String) -> Result<installer::Status, String> {
    tauri::async_runtime::spawn_blocking(move || installer::status(std::path::Path::new(&game_path)))
        .await
        .map_err(|e| e.to_string())
}

/// Where the game's own files go when the launcher installs them, and where a download goes.
#[derive(serde::Serialize)]
struct GameFilesDefaults {
    root: String,
    game: String,
    download_dir: String,
    download_bytes: u64,
    /// the room an install from Square Enix takes at its peak: the set and the game together, or
    /// on a phone (which drops the set as it unpacks it) the game and about one volume more
    needed_bytes: u64,
    /// free where the install goes, when that can be told
    free_bytes: Option<u64>,
    /// an install that stopped before it was done
    partial: gamefiles::Partial,
    /// iOS: the app's Documents, which Finder and the Files app show (a game folder put there plays
    /// where it is)
    documents: String,
}

#[tauri::command]
fn game_files_defaults() -> GameFilesDefaults {
    let root = gamefiles::default_root();
    GameFilesDefaults {
        game: gamefiles::game_dir(&root).to_string_lossy().into_owned(),
        download_dir: gamefiles::default_download_dir(&root).to_string_lossy().into_owned(),
        root: root.to_string_lossy().into_owned(),
        download_bytes: gamefiles::PARTS.iter().map(|p| p.size).sum(),
        needed_bytes: gamefiles::needed_bytes(cfg!(any(target_os = "android", target_os = "ios"))),
        free_bytes: gamefiles::free_bytes(&root),
        partial: gamefiles::partial(&root),
        documents: if cfg!(target_os = "ios") {
            std::env::var("HOME").map(|h| format!("{h}/Documents")).unwrap_or_default()
        } else {
            String::new()
        },
    }
}

/// Deletes an install the launcher made (installs::remove): "squareenix", or one under
/// installs::installs_dir(). Returns the bytes freed.
#[tauri::command]
async fn install_remove(id: String) -> Result<u64, String> {
    tauri::async_runtime::spawn_blocking(move || installs::remove(&id)).await.map_err(|e| e.to_string())?
}

/// An install's own folder: the one in it holding FFXiMain.dll, once there is one, and the bytes in it.
#[tauri::command]
async fn install_locate(id: String) -> Result<serde_json::Value, String> {
    let dir = installs::dir_of(&id)?;
    tauri::async_runtime::spawn_blocking(move || {
        let game = installs::locate(&dir).map(|p| p.to_string_lossy().into_owned());
        serde_json::json!({ "game": game, "bytes": installs::size(&dir) })
    })
    .await
    .map_err(|e| e.to_string())
}

/// Installs the game from a mirror (installs::from_url) as install `id`; returns its game folder.
/// Progress goes out as install-progress: { id, progress }.
#[tauri::command]
async fn install_from_url(app: AppHandle, id: String, url: String) -> Result<String, String> {
    let dest = installs::dir_of(&id)?;
    #[cfg(target_os = "android")]
    android_game::install_started("Installing FINAL FANTASY XI", "From a mirror");
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _awake = Awake::new();
        #[cfg(target_os = "android")]
        let mut shown = std::time::Instant::now() - std::time::Duration::from_secs(5);
        let mut report = |p: installer::Progress| {
            #[cfg(target_os = "android")]
            if shown.elapsed() >= std::time::Duration::from_secs(1) {
                shown = std::time::Instant::now();
                android_game::install_progress(&p.label, &p.detail, p.fraction.unwrap_or(-1.0));
            }
            let _ = app.emit("install-progress", serde_json::json!({ "id": id, "progress": p }));
        };
        installs::from_url(&url, &dest, &mut report).map(|p| p.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string());
    #[cfg(target_os = "android")]
    {
        android_game::install_stopped();
        match &result {
            Ok(Ok(_)) => android_game::notify_done("FINAL FANTASY XI install complete", "The game is ready to play."),
            Ok(Err(e)) if e.as_str() != gamefiles::STOPPED => android_game::notify_done("The install did not finish", e),
            _ => {}
        }
    }
    result?
}

/// Android's folder picker, then the folder copied in as install `id` (FolderCopy.kt). Returns at
/// once: install_device_status says how it goes.
#[tauri::command]
fn install_from_device(id: String) -> Result<(), String> {
    let dest = installs::dir_of(&id)?;
    std::fs::create_dir_all(&dest).map_err(|e| format!("{}: {e}", dest.display()))?;
    let (status, cancel) = (installs::status_path(&id), installs::cancel_path(&id));
    let _ = std::fs::remove_file(&cancel);
    let _ = std::fs::write(&status, r#"{"state":"picking"}"#);
    #[cfg(target_os = "android")]
    return android_game::folder_copy(&dest.to_string_lossy(), &status.to_string_lossy(), &cancel.to_string_lossy());
    // iOS: the document picker and the copy, in the app's own folder_copy.m
    #[cfg(target_os = "ios")]
    {
        extern "C" {
            fn xi_folder_copy(dest: *const std::ffi::c_char, status: *const std::ffi::c_char, cancel: *const std::ffi::c_char);
        }
        let c = |p: &std::path::Path| std::ffi::CString::new(p.to_string_lossy().as_bytes()).map_err(|e| e.to_string());
        let (d, s, k) = (c(&dest)?, c(&status)?, c(&cancel)?);
        unsafe { xi_folder_copy(d.as_ptr(), s.as_ptr(), k.as_ptr()) };
        return Ok(());
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    Err("Copying from a picked folder is for phones.".into())
}

/// Android: whether a game folder on shared storage can be read where it is.
#[tauri::command]
fn all_files_access() -> bool {
    #[cfg(target_os = "android")]
    return android_game::all_files_access();
    #[cfg(not(target_os = "android"))]
    true
}

/// Android: opens the all-files-access settings page for this app.
#[tauri::command]
fn request_all_files_access() -> Result<(), String> {
    #[cfg(target_os = "android")]
    return android_game::request_all_files_access();
    #[cfg(not(target_os = "android"))]
    Ok(())
}

/// iOS: a long job (an install, making the game) kept running while it lives (folder_copy.m's
/// xi_keep_awake): the screen stays on, and silent audio keeps iOS from suspending the app once it
/// is in the background.
pub struct Awake;
impl Awake {
    pub fn new() -> Awake {
        #[cfg(target_os = "ios")]
        {
            extern "C" {
                fn xi_keep_awake(on: std::ffi::c_int);
            }
            unsafe { xi_keep_awake(1) };
        }
        Awake
    }
}
impl Drop for Awake {
    fn drop(&mut self) {
        #[cfg(target_os = "ios")]
        {
            extern "C" {
                fn xi_keep_awake(on: std::ffi::c_int);
            }
            unsafe { xi_keep_awake(0) };
        }
    }
}

/// iOS: a file picked in Files (the document picker, folder_copy.m's xi_pick_file), copied into the
/// app's tmp folder: its path, or None when the player cancelled.
#[tauri::command]
async fn pick_file(extension: Option<String>) -> Result<Option<String>, String> {
    #[cfg(target_os = "ios")]
    {
        use std::ffi::{c_char, c_void, CStr, CString};
        extern "C" {
            fn xi_pick_file(extension: *const c_char, done: extern "C" fn(*mut c_void, *const c_char), ctx: *mut c_void);
        }
        extern "C" fn picked(ctx: *mut c_void, path: *const c_char) {
            let tx = unsafe { Box::from_raw(ctx as *mut std::sync::mpsc::Sender<Option<String>>) };
            let p = (!path.is_null()).then(|| unsafe { CStr::from_ptr(path) }.to_string_lossy().into_owned());
            let _ = tx.send(p);
        }
        let (tx, rx) = std::sync::mpsc::channel::<Option<String>>();
        let ext = extension.and_then(|e| CString::new(e).ok());
        let ctx = Box::into_raw(Box::new(tx)) as *mut c_void;
        unsafe { xi_pick_file(ext.as_ref().map_or(std::ptr::null(), |e| e.as_ptr()), picked, ctx) };
        return tauri::async_runtime::spawn_blocking(move || rx.recv().map_err(|e| e.to_string()))
            .await
            .map_err(|e| e.to_string())?;
    }
    #[cfg(not(target_os = "ios"))]
    {
        let _ = extension;
        Err("Picking a file this way is for iPhone and iPad.".into())
    }
}

/// A line for launcher.log in the data folder: what the window showed as an error, kept for a device
/// whose screen no one is looking at (and a player's report).
#[tauri::command]
fn ui_log(app: AppHandle, line: String) {
    use std::io::Write;
    let Ok(dir) = app.path().app_data_dir() else { return };
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("launcher.log")) {
        let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let _ = writeln!(f, "{secs} {line}");
    }
}

/// The files "Report a bug" would send, with their sizes.
#[tauri::command]
async fn bug_preview(app: AppHandle) -> Result<Vec<bugreport::FileInfo>, String> {
    tauri::async_runtime::spawn_blocking(move || bugreport::preview(&app)).await.map_err(|e| e.to_string())?
}

/// Uploads the report; the id the server gave it.
#[tauri::command]
async fn bug_send(app: AppHandle, what: String, contact: String, with_files: bool) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || bugreport::send(&app, &what, &contact, with_files)).await.map_err(|e| e.to_string())?
}

/// A test run's Play at start: the password in XI_AUTOPLAY_PASSWORD, set when the app is started by a
/// test (devicectl's --environment-variables) on a device no one can tap. Nothing otherwise.
#[tauri::command]
fn autoplay() -> Option<String> {
    std::env::var("XI_AUTOPLAY_PASSWORD").ok()
}

/// How the copy from a picked folder goes: { state: picking | copying | done | cancelled | failed,
/// done, total (bytes), file, error }.
#[tauri::command]
fn install_device_status(id: String) -> Result<serde_json::Value, String> {
    installs::dir_of(&id)?;
    let text = std::fs::read_to_string(installs::status_path(&id)).unwrap_or_else(|_| r#"{"state":"picking"}"#.into());
    Ok(serde_json::from_str(&text).unwrap_or_else(|_| serde_json::json!({ "state": "copying" })))
}

/// Stops the install under way: a mirror's, or (with its id) a copy from a picked folder.
#[tauri::command]
fn install_cancel(id: Option<String>) {
    installs::CANCEL.store(true, std::sync::atomic::Ordering::SeqCst);
    // an update under way in the provider
    std::thread::spawn(|| {
        let _ = provider::call("game.cancel", serde_json::json!({}));
    });
    if let Some(id) = id.filter(|i| installs::dir_of(i).is_ok()) {
        let _ = std::fs::write(installs::cancel_path(&id), b"");
    }
}

/// A game installed: its folder, and why the update after it failed, if it did (the install stays;
/// a provider's sign-in may update it too).
#[derive(serde::Serialize)]
struct GameInstalled {
    game: String,
    update_error: Option<String>,
}

/// Installs FINAL FANTASY XI and what comes with it (gamefiles): from the installer set in the
/// folder `from`, or, with none, downloaded from Square Enix first. Then the retail updater brings
/// the installer's game (years old) up to date. Progress goes out as game-files-progress, then
/// update-progress.
#[tauri::command]
async fn install_game(app: AppHandle, from: Option<String>) -> Result<GameInstalled, String> {
    // Android: the install goes on with the app in the background (InstallService), its progress in
    // a notification, now and then rather than every report
    #[cfg(target_os = "android")]
    android_game::install_started("Installing FINAL FANTASY XI", "Starting");
    #[cfg(target_os = "ios")]
    ios_game::notify_request();
    installs::CANCEL.store(false, std::sync::atomic::Ordering::SeqCst);
    let downloaded_here = from.as_deref().is_none_or(str::is_empty);
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _awake = Awake::new();
        let root = gamefiles::default_root();
        let run = || -> Result<GameInstalled, String> {
        #[cfg(target_os = "android")]
        let mut shown = std::time::Instant::now() - std::time::Duration::from_secs(5);
        let mut report = |p: installer::Progress| {
            #[cfg(target_os = "android")]
            if shown.elapsed() >= std::time::Duration::from_secs(1) {
                shown = std::time::Instant::now();
                let text = if p.detail.is_empty() { format!("Step {} of {}", p.step, p.steps) } else { p.detail.clone() };
                android_game::install_progress(&p.label, &text, p.fraction.unwrap_or(-1.0));
            }
            let _ = app.emit("game-files-progress", p);
        };
        let (first, step, steps, downloaded) = match from.filter(|f| !f.is_empty()) {
            Some(dir) => {
                let first = gamefiles::first_volume(std::path::Path::new(&dir))
                    .ok_or_else(|| format!("No FINAL FANTASY XI installer in {dir} (FFXIFullSetup_US.part1.exe and its parts)."))?;
                gamefiles::inspect(&first)?;
                (first, 1, 4, false)
            }
            None => (gamefiles::download(&gamefiles::default_download_dir(&root), 9, &mut report)?, 6, 9, true),
        };
        // a phone has no room to keep the downloaded set beside the game: it goes as it is used
        let consume = downloaded && cfg!(any(target_os = "android", target_os = "ios"));
        let game = gamefiles::install(&first, &root, step, steps, consume, &mut report)?;
        // the provider brings the retail installer's game (years old) up to date, if there is one
        let update = || -> Result<(), String> {
            if provider::available() {
                provider::game_update(&game, "")?;
            }
            Ok(())
        };
        #[cfg(target_os = "android")]
        android_game::install_progress("Updating FINAL FANTASY XI", "", -1.0);
        let update_error = update().err();
        Ok(GameInstalled { game: game.to_string_lossy().into_owned(), update_error })
        };
        let out = run();
        if out.is_err() && installs::CANCEL.load(std::sync::atomic::Ordering::SeqCst) {
            gamefiles::discard(&root, downloaded_here);
            return Err(gamefiles::STOPPED.to_string());
        }
        out
    })
    .await
    .map_err(|e| e.to_string());
    #[cfg(target_os = "android")]
    android_game::install_stopped();
    #[cfg(target_os = "ios")]
    match &result {
        Ok(Ok(g)) if g.update_error.is_none() => ios_game::notify_done("FINAL FANTASY XI install complete", "The game is ready to play."),
        Ok(Ok(_)) => ios_game::notify_done("FINAL FANTASY XI install complete", "The update after it did not finish."),
        Ok(Err(e)) if e.as_str() != gamefiles::STOPPED => ios_game::notify_done("The install did not finish", e),
        _ => {}
    }
    result?
}

/// A call from the window to the account provider (docs/provider.md). The provider's own window
/// code is the one that makes it.
#[tauri::command]
async fn provider_call(method: String, args: serde_json::Value) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || provider::call(&method, args)).await.map_err(|e| e.to_string())?
}

/// The provider's manifest (its kind, label and window code), or null when there is none.
#[tauri::command]
fn provider_manifest() -> serde_json::Value {
    provider::manifest()
}

/// The Addons sheet: Ashita's and Windower's registries with what is installed and on (addons.rs).
/// `refresh` checks the registries for newer commits; progress goes out as addons-progress. What is
/// on is the account's.
#[tauri::command]
async fn addons_catalog(app: AppHandle, account: Option<String>, refresh: bool) -> Result<addons::Catalog, String> {
    let data = config_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let to = app.clone();
        addons::catalog(&data, account.as_deref(), refresh, &move |text| {
            let _ = to.emit("addons-progress", text);
        })
    })
    .await
    .map_err(|e| e.to_string())
}

/// Installs an addon, or updates an installed one, from its registry.
#[tauri::command]
async fn addons_install(app: AppHandle, account: Option<String>, kind: String, name: String) -> Result<(), String> {
    let data = config_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let to = app.clone();
        addons::install(&data, account.as_deref(), &kind, &name, &move |text| {
            let _ = to.emit("addons-progress", text);
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Installs the addons in a .zip or folder dropped on the Addons sheet (or picked); `kind` is the
/// tab it was dropped on, for an addon whose own file does not say.
#[tauri::command]
async fn addons_install_file(app: AppHandle, account: Option<String>, path: String, kind: String) -> Result<addons::FileInstall, String> {
    let data = config_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let to = app.clone();
        addons::install_file(&data, account.as_deref(), &PathBuf::from(path), &kind, &move |text| {
            let _ = to.emit("addons-progress", text);
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Removes an installed addon (its data/ folder, with its settings, stays).
#[tauri::command]
fn addons_remove(app: AppHandle, kind: String, name: String) -> Result<(), String> {
    addons::remove(&config_dir(&app)?, &kind, &name)
}

/// Whether an addon loads with the account's game (its addons.cfg).
#[tauri::command]
fn addons_enable(app: AppHandle, account: Option<String>, name: String, on: bool) -> Result<(), String> {
    addons::enable(&config_dir(&app)?, account.as_deref(), &name, on)
}

/// Shows an installed addon's folder, or its settings folder, in the file manager. The folder is
/// found from the kind and name, never taken from the window.
#[tauri::command]
fn addons_open_folder(app: AppHandle, kind: String, name: String, settings: bool) -> Result<(), String> {
    let dir = addons::folder(&config_dir(&app)?, &kind, &name, settings)?;
    let mut cmd = if cfg!(target_os = "macos") {
        std::process::Command::new("open")
    } else if cfg!(windows) {
        std::process::Command::new("explorer")
    } else {
        installer::system("xdg-open")
    };
    cmd.arg(&dir).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

/// The pictures in wallpapers/ or portraits/, for the Settings sheet.
#[tauri::command]
fn list_art(app: AppHandle, folder: String) -> Vec<String> {
    art::list(&app, &folder)
}

/// The portrait faces, in their groups, for the Settings sheet.
#[tauri::command]
fn portrait_groups(app: AppHandle) -> Vec<art::PortraitGroup> {
    art::portrait_groups(&app)
}

/// The newer launcher release there is, as its tag ("v0.2.0"), or null.
#[tauri::command]
async fn launcher_update(app: AppHandle) -> Option<String> {
    selfupdate::check(&app).await
}

/// Puts the newest launcher release in place of this app and opens it. (`tag` is the one the window
/// offered; the newest is installed if another came out since.) Progress goes out as
/// launcher-update-progress.
#[tauri::command]
async fn update_launcher(app: AppHandle, running: State<'_, Arc<Running>>, tag: String) -> Result<(), String> {
    let _ = tag;
    if game::is_running(&running) {
        return Err("Quit FINAL FANTASY XI before updating the launcher.".into());
    }
    selfupdate::install(&app, |text| {
        let _ = app.emit("launcher-update-progress", text);
    })
    .await?;
    app.restart();
}

/// Where the launcher runs: the OS, and whether it is a Steam Deck in Game Mode (the window goes
/// controller first).
#[tauri::command]
fn platform_info() -> deck::Platform {
    deck::platform()
}

/// Steam's on-screen keyboard, for the text field the controller chose.
#[tauri::command]
fn show_keyboard() {
    deck::show_keyboard();
}

/// FINAL FANTASY XI installs in the usual places (home, removable drives, Wine and Proton prefixes).
#[tauri::command]
async fn find_games() -> Vec<String> {
    tauri::async_runtime::spawn_blocking(deck::find_games).await.unwrap_or_default()
}

/// FINAL FANTASY XI installs in their usual fixed places, quickly (the account setup's list).
#[tauri::command]
fn known_games() -> Vec<String> {
    deck::known_games()
}

/// One folder, for the window's own folder browser (a controller cannot work the system's).
#[tauri::command]
fn list_dirs(path: String) -> Result<deck::Listing, String> {
    deck::list_dirs(&path)
}

#[tauri::command]
fn stop(running: State<Arc<Running>>) {
    game::stop(&running);
}

/// What a build for an iPhone or iPad needs, and the devices this Mac knows (phone.rs).
#[tauri::command]
async fn phone_status() -> Result<phone::Status, String> {
    tauri::async_runtime::spawn_blocking(phone::status).await.map_err(|e| e.to_string())
}

/// Builds the app for a device, signs it and installs it there. Progress goes out as phone-progress.
#[tauri::command]
async fn phone_install(app: AppHandle, device: String, bundle_id: String, account_id: Option<String>) -> Result<String, String> {
    let id = phone::app_id(&bundle_id);
    let data = config_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        phone::build_and_install(&device, &id, Some((&data, account_id.as_deref())), &mut |p| {
            let _ = app.emit("phone-progress", p);
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Copies an account's enabled addons and its addons.cfg into the app on an iPhone or iPad (phone.rs).
#[tauri::command]
async fn phone_sync_addons(app: AppHandle, device_id: String, bundle_id: String, account_id: Option<String>) -> Result<String, String> {
    let id = phone::app_id(&bundle_id);
    let data = config_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        phone::sync_addons(&device_id, &id, &data, account_id.as_deref(), (1, 1), &mut |p| {
            let _ = app.emit("phone-progress", p);
        })
    })
    .await
    .map_err(|e| e.to_string())?
    .map(|s| format!("Copied {s} to the device. If XI on Anything is open there, close it fully (swipe it away) and open it again: it loads addons as it starts."))
}

/// The same on an Android device (android.rs).
#[tauri::command]
async fn android_sync_addons(app: AppHandle, device_id: String, account_id: Option<String>) -> Result<String, String> {
    let data = config_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        android::sync_addons(&device_id, &data, account_id.as_deref(), (1, 1), &mut |p| {
            let _ = app.emit("phone-progress", p);
        })
    })
    .await
    .map_err(|e| e.to_string())?
    .map(|s| format!("Copied {s} to the device. If XI on Anything is open there, close it fully (swipe it away) and open it again: it loads addons as it starts."))
}

/// Copies an account's game folder into the app on a device. Progress goes out as phone-progress.
#[tauri::command]
async fn phone_copy_game(app: AppHandle, device_id: String, bundle_id: String, game_path: String) -> Result<String, String> {
    let id = phone::app_id(&bundle_id);
    tauri::async_runtime::spawn_blocking(move || {
        phone::copy_game(&device_id, &id, std::path::Path::new(&game_path), &mut |p| {
            let _ = app.emit("phone-progress", p);
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The iPhones and iPads this Mac knows, quickly: the window asks every few seconds while it shows them.
#[tauri::command]
async fn phone_devices() -> Result<Vec<phone::Device>, String> {
    tauri::async_runtime::spawn_blocking(phone::devices).await.map_err(|e| e.to_string())?
}

/// What is on a device against what this Mac would build: whether Build and install has anything to do.
#[tauri::command]
async fn phone_state(device_id: String, bundle_id: String) -> phone::DeviceState {
    let id = phone::app_id(&bundle_id);
    tauri::async_runtime::spawn_blocking(move || phone::device_state(&device_id, &id)).await.unwrap_or_default()
}

/// An account as the app's import.json (host/signin.c import_account): its IDs, and the passwords this
/// launcher keeps for it. With its name and whether it needs a one-time password.
fn account_import(app: &AppHandle, account_id: &str) -> Result<(serde_json::Value, String, bool), String> {
    let cfg = config::load(&config_dir(app)?);
    let a = find_account(&cfg, account_id)?;
    let passwords = app.state::<Passwords>();
    let password = stored_password(&passwords, &a.id)
        .ok_or("This account has no saved password: sign in here once with Remember password on, then send it.")?;
    let second_password = stored_password(&passwords, &second_key(&a.id))
        .or_else(|| stored_password(&passwords, &legacy_second_key(&a.id)))
        .unwrap_or_default();
    let account = if a.is_lsb() {
        serde_json::json!({
            "format": "xi-signin-import/1",
            "method": "lsb",
            "user": a.login,
            "server": a.server,
            "password": password,
            "otp_required": a.otp_required,
        })
    } else {
        provider::call("phone.import", serde_json::json!({ "account": a, "password": password, "second_password": second_password }))?
    };
    Ok((account, a.name.clone(), a.otp_required))
}

fn sent_message(name: &str, otp_required: bool) -> String {
    format!(
        "Sent {name}. Open XI on Anything on the phone (close it first if it's open): {}",
        if otp_required {
            "it fills in the account and asks only for the one-time password, which changes every time."
        } else {
            "it signs in as this account by itself, now and each time it opens."
        }
    )
}

/// Hands an account to the app on a device: its IDs, and the passwords this launcher keeps for it,
/// which the app puts in its own keychain at its next start (phone::send_account).
#[tauri::command]
async fn phone_send_account(app: AppHandle, device_id: String, bundle_id: String, account_id: String) -> Result<String, String> {
    let (account, name, otp) = account_import(&app, &account_id)?;
    let id = phone::app_id(&bundle_id);
    tauri::async_runtime::spawn_blocking(move || phone::send_account(&device_id, &id, &account))
        .await
        .map_err(|e| e.to_string())??;
    Ok(sent_message(&name, otp))
}

/// Brings a device's game files up to this Mac's install, copying only what changed (phone::sync_game).
/// Progress goes out as phone-progress.
#[tauri::command]
async fn phone_sync_game(app: AppHandle, device_id: String, bundle_id: String, game_path: String) -> Result<String, String> {
    let id = phone::app_id(&bundle_id);
    tauri::async_runtime::spawn_blocking(move || {
        phone::sync_game(&device_id, &id, std::path::Path::new(&game_path), &mut |p| {
            let _ = app.emit("phone-progress", p);
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// What an Android build needs, and the devices adb sees (android.rs).
#[tauri::command]
async fn android_status() -> Result<phone::Status, String> {
    tauri::async_runtime::spawn_blocking(android::status).await.map_err(|e| e.to_string())
}

/// The Android devices adb sees, quickly: the window asks every few seconds while it shows them.
#[tauri::command]
async fn android_devices() -> Result<Vec<phone::Device>, String> {
    tauri::async_runtime::spawn_blocking(android::devices).await.map_err(|e| e.to_string())?
}

/// What is on an Android device against what this computer would build.
#[tauri::command]
async fn android_state(device_id: String) -> phone::DeviceState {
    tauri::async_runtime::spawn_blocking(move || android::device_state(&device_id)).await.unwrap_or_default()
}

/// Fetches the Android tools still missing. Progress goes out as phone-progress.
#[tauri::command]
async fn android_get_tools(app: AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        android::get_tools(&mut |p| {
            let _ = app.emit("phone-progress", p);
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Shows the folder of the player's Android signing key.
#[tauri::command]
fn android_reveal_key() -> Result<(), String> {
    android::reveal_key()
}

/// Pairs with (or, without a code, connects to) a phone's Wireless debugging.
#[tauri::command]
async fn android_pair(address: String, code: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || android::pair(&address, &code)).await.map_err(|e| e.to_string())?
}

/// Builds the app, signs it with the player's key and installs it. Progress goes out as phone-progress.
#[tauri::command]
async fn android_install(app: AppHandle, device_id: String, account_id: Option<String>) -> Result<String, String> {
    let data = config_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        android::build_and_install(&device_id, Some((&data, account_id.as_deref())), &mut |p| {
            let _ = app.emit("phone-progress", p);
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Copies an account's game folder onto an Android device: into `location` (one of android_storages'
/// folders), else the app's files. Progress as phone-progress.
#[tauri::command]
async fn android_copy_game(app: AppHandle, device_id: String, game_path: String, location: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        android::copy_game(&device_id, std::path::Path::new(&game_path), location.as_deref(), &mut |p| {
            let _ = app.emit("phone-progress", p);
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Where the game can go on an Android device (its Game Location): the app's files, internal storage,
/// each SD card.
#[tauri::command]
async fn android_storages(device_id: String) -> Result<Vec<android::Storage>, String> {
    tauri::async_runtime::spawn_blocking(move || android::storages(&device_id)).await.map_err(|e| e.to_string())
}

/// Brings an Android device's game files up to this computer's, copying only what changed.
#[tauri::command]
async fn android_sync_game(app: AppHandle, device_id: String, game_path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        android::sync_game(&device_id, std::path::Path::new(&game_path), &mut |p| {
            let _ = app.emit("phone-progress", p);
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Hands an account to the app on an Android device (android::send_account).
#[tauri::command]
async fn android_send_account(app: AppHandle, device_id: String, account_id: String) -> Result<String, String> {
    let (account, name, otp) = account_import(&app, &account_id)?;
    tauri::async_runtime::spawn_blocking(move || android::send_account(&device_id, &account))
        .await
        .map_err(|e| e.to_string())??;
    Ok(sent_message(&name, otp))
}

/// Opens a link a phone check offers (the App Store page, the Android SDK License).
#[tauri::command]
fn phone_open_link(url: String) -> Result<(), String> {
    phone::open_link(&url)
}

#[tauri::command]
fn is_running(running: State<Arc<Running>>) -> bool {
    game::is_running(&running)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if appicon::rename_and_relaunch() {
        return;
    }
    // the data folder's old name (FFXIRecompile), renamed once
    installer::migrate_data_root();
    // TLS through ring (lsb.rs's, and Tauri's own client, which panics on iOS without a provider)
    let _ = rustls::crypto::ring::default_provider().install_default();
    // WebKitGTK under gamescope (a Deck's Game Mode) draws nothing through dmabuf: the plain path
    #[cfg(target_os = "linux")]
    if deck::platform().deck && std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .register_uri_scheme_protocol("art", |ctx, request| art::serve(ctx.app_handle(), &request))
        .register_uri_scheme_protocol("provider", |_ctx, request| provider::serve(&request))
        .manage(Arc::new(Running::default()))
        .manage(Passwords::default())
        .invoke_handler(tauri::generate_handler![
            advanced_read,
            advanced_set,
            get_config,
            save_config,
            get_defaults,
            game_defaults,
            gfx_backends,
            forget_password,
            launch,
            login,
            set_passwords,
            install_info,
            list_overlays,
            client_status,
            game_files_defaults,
            install_game,
            install_remove,
            install_locate,
            install_from_url,
            install_from_device,
            all_files_access,
            request_all_files_access,
            autoplay,
            pick_file,
            ui_log,
            bug_preview,
            bug_send,
            install_device_status,
            install_cancel,
            list_art,
            portrait_groups,
            stop,
            is_running,
            provider_call,
            provider_manifest,
            addons_catalog,
            addons_install,
            addons_install_file,
            addons_remove,
            addons_enable,
            addons_open_folder,
            launcher_update,
            update_launcher,
            platform_info,
            show_keyboard,
            find_games,
            known_games,
            list_dirs,
            phone_status,
            phone_install,
            phone_sync_addons,
            android_sync_addons,
            phone_copy_game,
            phone_open_link,
            phone_devices,
            phone_state,
            phone_send_account,
            phone_sync_game,
            android_status,
            android_devices,
            android_state,
            android_get_tools,
            android_reveal_key,
            android_pair,
            android_install,
            android_copy_game,
            android_storages,
            android_sync_game,
            android_send_account
        ])
        .setup(|app| {
            if let Ok(resources) = app.path().resource_dir() {
                installer::set_games_dir(&resources);
            }
            // the account provider, if one is linked in (provider.rs)
            let dir = |d: Result<PathBuf, tauri::Error>| d.map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
            provider::start(
                app.handle(),
                [
                    dir(app.path().app_config_dir()),
                    dir(app.path().app_cache_dir()),
                    dir(app.path().app_log_dir()),
                    dir(app.path().resource_dir().map(|r| r.join("provider"))),
                ],
            );
            // the controller, wherever the launcher runs; on a Deck in Game Mode, the whole screen
            deck::start(app.handle().clone());
            // Discord Rich Presence (desktop only; FFXI_DISCORD=0 turns it off)
            discord::start();
            // the system's cached icon, once per version (an install, an update)
            #[cfg(desktop)]
            if let Ok(dir) = config_dir(app.handle()) {
                let version = app.package_info().version.to_string();
                std::thread::spawn(move || appicon::refresh(&dir, &version));
            }
            // Steam's art for the launcher's shortcut, once per version (an install, an update)
            #[cfg(target_os = "linux")]
            if let Ok(dir) = config_dir(app.handle()) {
                let version = app.package_info().version.to_string();
                std::thread::spawn(move || steamart::apply(&dir, &version));
            }
            #[cfg(desktop)]
            if deck::platform().deck {
                if let Some(w) = app.get_webview_window("main") {
                    // the screen's size as well: full screen is the window manager's to grant
                    if let Ok(Some(m)) = w.current_monitor() {
                        let _ = w.set_position(tauri::PhysicalPosition::new(0, 0));
                        let _ = w.set_size(*m.size());
                    }
                    let _ = w.set_fullscreen(true);
                }
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while starting the launcher")
        .run(|app, event| {
            // quitting lets the provider sign out first (a session Login kept open)
            if let tauri::RunEvent::Exit = event {
                let _ = provider::call("signout_all", serde_json::json!({ "wait_ms": 5000 }));
                provider::stop();
            }
            // macOS: clicking the Dock icon brings back the window hidden while the game runs
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                if let Some(w) = app.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.set_focus();
                }
            }
            let _ = (app, event);
        });
}
