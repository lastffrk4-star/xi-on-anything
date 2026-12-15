//! iOS: the game in this app's own process (one process an app). The game is xi-on-anything's host
//! and one game build's translation as one library. The app carries one per game build in its
//! Frameworks, XIGame-<build>.dylib, which Sideloadly signs with the rest of the app. Play calls its xi_ios_play (platforms/ios/ios_main.c) on the main thread, where it runs
//! until the game ends, SDL pumping the run loop as it goes, and the launcher's view comes back after.

use std::ffi::{c_char, c_int, CString};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter, Manager};

type Play = unsafe extern "C" fn(c_int, *mut *mut c_char) -> c_int;

/// The app's game library for the install at `game`: Frameworks/XIGame-<build>.dylib.
fn library_for(game: &str) -> Result<PathBuf, String> {
    let build = crate::gamever::host64_build(Path::new(game))?.ok_or("This version of the game can't be played with the app yet.")?;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let lib = exe.parent().unwrap_or(Path::new(".")).join("Frameworks").join(format!("XIGame-{build}.dylib"));
    if lib.is_file() {
        Ok(lib)
    } else {
        Err(format!("This app has no game for game version {build}."))
    }
}

fn lookup(handle: *mut libc::c_void) -> Option<Play> {
    let p = unsafe { libc::dlsym(handle, c"xi_ios_play".as_ptr()) };
    (!p.is_null()).then(|| unsafe { std::mem::transmute::<*mut libc::c_void, Play>(p) })
}

/// Whether the game is already in the process: injected (Sideloadly), or loaded by an earlier Play.
pub fn loaded() -> bool {
    lookup(libc::RTLD_DEFAULT).is_some()
}

/// How many times the game has run in this process: the game keeps state of its own in its library's
/// globals (and threads) that a second run in the same library trips over, so each later run is a
/// fresh copy of the library (its own globals), loaded from a copy of the file.
static LAST: std::sync::Mutex<Option<Play>> = std::sync::Mutex::new(None);
static RUNS: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

fn open(path: &Path) -> Result<Play, String> {
    let c = CString::new(path.to_string_lossy().as_bytes()).map_err(|e| e.to_string())?;
    let h = unsafe { libc::dlopen(c.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL) };
    if h.is_null() {
        let e = unsafe { std::ffi::CStr::from_ptr(libc::dlerror()) }.to_string_lossy().into_owned();
        return Err(format!("{}: {e}", path.display()));
    }
    lookup(h).ok_or_else(|| format!("{}: no xi_ios_play in it", path.display()))
}

/// The file the game's code came from (the library an earlier run loaded, or Sideloadly's).
fn library_of(play: Play) -> Option<PathBuf> {
    let mut info: libc::Dl_info = unsafe { std::mem::zeroed() };
    if unsafe { libc::dladdr(play as *const libc::c_void, &mut info) } == 0 || info.dli_fname.is_null() {
        return None;
    }
    Some(PathBuf::from(unsafe { std::ffi::CStr::from_ptr(info.dli_fname) }.to_string_lossy().into_owned()))
}

/// The game's entry: in the process already, else the library at `path` (the phone's own build, or one
/// a Mac made, put in the app's Frameworks) loaded now; after a first run, a fresh copy of it.
fn play_fn(paths: &[PathBuf]) -> Result<Play, String> {
    let runs = RUNS.load(std::sync::atomic::Ordering::SeqCst);
    // a fresh copy each run, as dyld opens a path once: this account's library first, as it may be
    // on another game build than the last run
    if runs > 0 {
        let first = paths
            .iter()
            .find(|p| p.is_file())
            .cloned()
            .or_else(|| lookup(libc::RTLD_DEFAULT).or_else(|| LAST.lock().ok().and_then(|l| *l)).and_then(library_of))
            .ok_or("The game library is gone.")?;
        let copy = std::env::temp_dir().join(format!("XIGame-{}-{runs}.dylib", std::process::id()));
        let _ = std::fs::remove_file(&copy);
        std::fs::copy(&first, &copy).map_err(|e| format!("{}: {e}", copy.display()))?;
        return open(&copy);
    }
    if let Some(p) = lookup(libc::RTLD_DEFAULT) {
        return Ok(p);
    }
    let mut why = String::new();
    for path in paths.iter().filter(|p| p.is_file()) {
        match open(path) {
            Ok(p) => {
                *LAST.lock().unwrap() = Some(p);
                return Ok(p);
            }
            Err(e) => why = e,
        }
    }
    Err(if why.is_empty() { "The app has no game library.".into() } else { format!("The game library didn't load ({why}).") })
}

/// Starts the game with `args` (after the app's own defaults) and `env` (its sign-in), returning at
/// once. It plays the app's library for the install's game build (library_for). The game runs on the
/// main thread; game-exited (its exit code) says when it
/// ended, and game-state an error before it started.
pub fn start(app: &AppHandle, game: &str, args: &[String], env: &[(String, String)]) -> Result<(), String> {
    // argv[0] the app's own path, and the base registry (the game's defaults, gamepad map included)
    // from the launcher's resources: the game looks beside argv[0], where the app has none
    let exe = std::env::current_exe().map(|e| e.to_string_lossy().into_owned()).unwrap_or_else(|_| "XI on Anything".into());
    let mut all = vec![exe];
    let bundle = std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf));
    let regs = [bundle.map(|b| b.join("assets").join("ffxi.reg")), app.path().resource_dir().ok().map(|r| r.join("ffxi.reg"))];
    if let Some(reg) = regs.into_iter().flatten().find(|r| r.is_file()) {
        all.extend(["--reg".to_string(), reg.to_string_lossy().into_owned()]);
    }
    all.extend(args.iter().cloned());
    let env = env.to_vec();
    let app2 = app.clone();
    let game = game.to_string();
    std::thread::spawn(move || {
        // a game linked into the app itself (a developer's build) plays as it is
        let paths = if loaded() {
            Vec::new()
        } else {
            match library_for(&game) {
                Ok(lib) => vec![lib],
                Err(e) => {
                    let _ = app2.emit("game-state", serde_json::json!({ "state": "error", "message": e }));
                    return;
                }
            }
        };
        let play = match play_fn(&paths) {
            Ok(p) => p,
            Err(e) => {
                let _ = app2.emit("game-state", serde_json::json!({ "state": "error", "message": e }));
                return;
            }
        };
        let _ = app2.emit("game-state", serde_json::json!({ "state": "playing", "message": "" }));
        let app3 = app2.clone();
        // from a run loop timer, not in tao's run_on_main_thread: the game runs for as long as it is
        // played, pumping the run loop, and tao panics at an event (a window losing focus) that comes
        // while one of its own callbacks is still running
        on_main(move || {
            for (k, v) in &env {
                std::env::set_var(k, v);
            }
            let owned: Vec<CString> = all.iter().filter_map(|a| CString::new(a.as_str()).ok()).collect();
            let mut argv: Vec<*mut c_char> = owned.iter().map(|c| c.as_ptr() as *mut c_char).collect();
            argv.push(std::ptr::null_mut());
            RUNS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let code = unsafe { play((argv.len() - 1) as c_int, argv.as_mut_ptr()) };
            // the sign-in goes with the game
            for (k, _) in &env {
                std::env::remove_var(k);
            }
            let _ = app3.emit("game-exited", code);
        });
    });
    Ok(())
}

/// `f` on the main thread, from a one-shot timer on the main run loop, as SDL's own app starts its
/// main. Not from GCD's main queue: that queue is serial, so while the game ran in one of its blocks
/// nothing else queued there could run, UIKit's touch delivery included.
fn on_main(f: impl FnOnce() + Send + 'static) {
    use std::ffi::c_void;
    #[repr(C)]
    struct TimerContext {
        version: isize,
        info: *mut c_void,
        retain: *const c_void,
        release: *const c_void,
        copy_description: *const c_void,
    }
    extern "C" {
        static kCFRunLoopCommonModes: *const c_void;
        fn CFRunLoopGetMain() -> *mut c_void;
        fn CFAbsoluteTimeGetCurrent() -> f64;
        fn CFRunLoopTimerCreate(
            allocator: *const c_void,
            fire_date: f64,
            interval: f64,
            flags: usize,
            order: isize,
            callout: extern "C" fn(*mut c_void, *mut c_void),
            context: *mut TimerContext,
        ) -> *mut c_void;
        fn CFRunLoopAddTimer(rl: *mut c_void, timer: *mut c_void, mode: *const c_void);
        fn CFRunLoopWakeUp(rl: *mut c_void);
        fn CFRelease(cf: *const c_void);
    }
    extern "C" fn fire(_timer: *mut c_void, info: *mut c_void) {
        let f = unsafe { Box::from_raw(info as *mut Box<dyn FnOnce() + Send>) };
        f();
    }
    let boxed: Box<Box<dyn FnOnce() + Send>> = Box::new(Box::new(f));
    let mut ctx = TimerContext {
        version: 0,
        info: Box::into_raw(boxed) as *mut c_void,
        retain: std::ptr::null(),
        release: std::ptr::null(),
        copy_description: std::ptr::null(),
    };
    unsafe {
        let timer = CFRunLoopTimerCreate(std::ptr::null(), CFAbsoluteTimeGetCurrent(), 0.0, 0, 0, fire, &mut ctx);
        let main = CFRunLoopGetMain();
        CFRunLoopAddTimer(main, timer, kCFRunLoopCommonModes);
        CFRelease(timer);
        CFRunLoopWakeUp(main);
    }
}

// --- updates and notifications ---------------------------------------------------------------------

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

extern "C" {
    fn xi_notify_request();
    fn xi_notify(title: *const std::ffi::c_char, body: *const std::ffi::c_char);
}

/// Asks for permission to notify, once the player has started something long.
pub fn notify_request() {
    unsafe { xi_notify_request() };
}

/// A notification for work that ended while the app was away.
pub fn notify_done(title: &str, text: &str) {
    if let (Ok(t), Ok(b)) = (CString::new(title), CString::new(text)) {
        unsafe { xi_notify(t.as_ptr(), b.as_ptr()) };
    }
}

/// Held while an update at Play time runs: silent audio and the screen lock off keep iOS from
/// suspending the app once it is in the background.
static AWAKE: Mutex<Option<crate::Awake>> = Mutex::new(None);
static CHANGED: AtomicBool = AtomicBool::new(false);

/// The provider's `state` events: an update keeps the app running, then says when it is done.
pub fn game_state(p: &serde_json::Value) {
    let state = p["state"].as_str().unwrap_or_default();
    let message = p["message"].as_str().unwrap_or_default();
    let Ok(mut awake) = AWAKE.lock() else { return };
    if state == "updating" {
        if awake.is_none() {
            CHANGED.store(false, Ordering::SeqCst);
            notify_request();
            *awake = Some(crate::Awake::new());
        }
    } else if awake.take().is_some() {
        if state == "error" {
            notify_done("The update did not finish", message);
        } else if CHANGED.swap(false, Ordering::SeqCst) {
            notify_done("FINAL FANTASY XI update complete", "The game is ready to play.");
        }
    }
}

/// The provider's `update-progress`: files are being replaced.
pub fn update_progress(p: &serde_json::Value) {
    if p["to_update"].as_u64().unwrap_or(0) > 0 {
        CHANGED.store(true, Ordering::SeqCst);
    }
}
