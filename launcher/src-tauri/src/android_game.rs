//! The game on Android, where it is part of the launcher's own app: xi-on-anything's GameActivity, in a
//! process of its own (the app's manifest), started through its BuildActivity. The APK carries the
//! game for every game build (libgame_<build>.so); GameActivity loads the install's.
//!
//! The launcher hands over what host64 gets on a PC: the account's arguments (after GameActivity's
//! own, which name the game folder, data folder and base registry in the app's storage) and its
//! environment (the LandSandBoat password or session), as the intent's extras.

use jni::objects::{JObject, JValue};
use jni::JavaVM;

/// GameActivity.EXTRA_ARGS and EXTRA_ENV, and BuildActivity.EXTRA_GAME.
const EXTRA_ARGS: &str = "com.rubymatrix.xionanything.ARGS";
const EXTRA_ENV: &str = "com.rubymatrix.xionanything.ENV";
const EXTRA_GAME: &str = "com.rubymatrix.xionanything.GAME";
/// GameActivity.EXTRA_BUILD: the install's game build, whose libgame_<build>.so it loads.
const EXTRA_BUILD: &str = "com.rubymatrix.xionanything.BUILD";
/// Intent.FLAG_ACTIVITY_NEW_TASK: the context may be the application's rather than an activity
const FLAG_ACTIVITY_NEW_TASK: i32 = 0x1000_0000;

/// The app's own folder on shared storage (Context.getExternalFilesDir(null)): where the game is
/// installed (gamefiles), with no permission to ask for. It outlives nothing: removing the app
/// removes it.
pub fn external_files_dir() -> Option<std::path::PathBuf> {
    let ctx = ndk_context::android_context();
    let vm = unsafe { JavaVM::from_raw(ctx.vm().cast()) }.ok()?;
    let mut jenv = vm.attach_current_thread().ok()?;
    let context = unsafe { JObject::from_raw(ctx.context().cast()) };
    let dir = (|| -> jni::errors::Result<String> {
        let file = jenv
            .call_method(&context, "getExternalFilesDir", "(Ljava/lang/String;)Ljava/io/File;", &[JValue::Object(&JObject::null())])?
            .l()?;
        let path = jenv.call_method(&file, "getAbsolutePath", "()Ljava/lang/String;", &[])?.l()?;
        Ok(jenv.get_string(&path.into())?.into())
    })();
    if dir.is_err() && jenv.exception_check().unwrap_or(false) {
        let _ = jenv.exception_clear();
    }
    dir.ok().map(std::path::PathBuf::from)
}

/// Starts the game (BuildActivity, then GameActivity) for the install in `game` (empty: the one
/// in the app's own folder), with host64's arguments and environment.
pub fn start(game: &str, args: &[String], env: &[(String, String)]) -> Result<(), String> {
    let folder = if game.is_empty() {
        external_files_dir().map(|d| d.join("FINAL FANTASY XI")).unwrap_or_default()
    } else {
        std::path::PathBuf::from(game)
    };
    let build = crate::gamever::host64_build(&folder)?.ok_or("This version of the game can't be played with the app yet.")?;
    let ctx = ndk_context::android_context();
    let vm = unsafe { JavaVM::from_raw(ctx.vm().cast()) }.map_err(|e| format!("no Java VM: {e}"))?;
    let mut jenv = vm.attach_current_thread().map_err(|e| format!("cannot reach Java: {e}"))?;
    let context = unsafe { JObject::from_raw(ctx.context().cast()) };
    let result = (|| -> jni::errors::Result<()> {
        let package = jenv.call_method(&context, "getPackageName", "()Ljava/lang/String;", &[])?.l()?;
        let package: String = jenv.get_string(&package.into())?.into();
        let class = jenv.new_string(format!("{package}.BuildActivity"))?;
        // the framework's Intent, which the system class loader of an attached thread finds; the
        // activity is named by string, as a native thread cannot load the app's own classes
        let intent = jenv.new_object("android/content/Intent", "()V", &[])?;
        jenv.call_method(
            &intent,
            "setClassName",
            "(Landroid/content/Context;Ljava/lang/String;)Landroid/content/Intent;",
            &[JValue::Object(&context), JValue::Object(&class)],
        )?;
        for (key, values) in [
            (EXTRA_ARGS, args.to_vec()),
            (EXTRA_ENV, env.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>()),
        ] {
            let array = jenv.new_object_array(values.len() as i32, "java/lang/String", JObject::null())?;
            for (i, v) in values.iter().enumerate() {
                let s = jenv.new_string(v)?;
                jenv.set_object_array_element(&array, i as i32, s)?;
            }
            let key = jenv.new_string(key)?;
            jenv.call_method(
                &intent,
                "putExtra",
                "(Ljava/lang/String;[Ljava/lang/String;)Landroid/content/Intent;",
                &[JValue::Object(&key), JValue::Object(&array)],
            )?;
        }
        let (key, value) = (jenv.new_string(EXTRA_BUILD)?, jenv.new_string(&build)?);
        jenv.call_method(
            &intent,
            "putExtra",
            "(Ljava/lang/String;Ljava/lang/String;)Landroid/content/Intent;",
            &[JValue::Object(&key), JValue::Object(&value)],
        )?;
        if !game.is_empty() {
            let (key, value) = (jenv.new_string(EXTRA_GAME)?, jenv.new_string(game)?);
            jenv.call_method(
                &intent,
                "putExtra",
                "(Ljava/lang/String;Ljava/lang/String;)Landroid/content/Intent;",
                &[JValue::Object(&key), JValue::Object(&value)],
            )?;
        }
        jenv.call_method(&intent, "addFlags", "(I)Landroid/content/Intent;", &[JValue::Int(FLAG_ACTIVITY_NEW_TASK)])?;
        jenv.call_method(&context, "startActivity", "(Landroid/content/Intent;)V", &[JValue::Object(&intent)])?;
        Ok(())
    })();
    if result.is_err() && jenv.exception_check().unwrap_or(false) {
        let _ = jenv.exception_describe();
        let _ = jenv.exception_clear();
    }
    result.map_err(|e| format!("cannot start the game: {e}"))
}

/// InstallService (the app's Kotlin): the install's process kept in the foreground, its progress
/// in a notification. Through the activity's class loader, as a native thread's own finds only the
/// framework's classes. Failures are only logged: the install goes on without the notification.
fn install_service(method: &str, sig: &str, strings: &[&str], fraction: Option<f32>) {
    let _ = kotlin_static("InstallService", method, sig, strings, fraction);
}

/// A static function of one of the app's Kotlin classes, with the activity first and `strings`
/// (and `fraction`) after it.
fn kotlin_static(class_name: &str, method: &str, sig: &str, strings: &[&str], fraction: Option<f32>) -> Result<(), String> {
    let ctx = ndk_context::android_context();
    let vm = unsafe { JavaVM::from_raw(ctx.vm().cast()) }.map_err(|e| e.to_string())?;
    let mut jenv = vm.attach_current_thread().map_err(|e| e.to_string())?;
    let context = unsafe { JObject::from_raw(ctx.context().cast()) };
    let r = (|| -> jni::errors::Result<()> {
        let package = jenv.call_method(&context, "getPackageName", "()Ljava/lang/String;", &[])?.l()?;
        let package: String = jenv.get_string(&package.into())?.into();
        let loader = jenv.call_method(&context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?.l()?;
        let name = jenv.new_string(format!("{package}.{class_name}"))?;
        let class = jenv
            .call_method(&loader, "loadClass", "(Ljava/lang/String;)Ljava/lang/Class;", &[JValue::Object(&name)])?
            .l()?;
        let class = jni::objects::JClass::from(class);
        let mut args: Vec<JObject> = vec![];
        for s in strings {
            args.push(jenv.new_string(s)?.into());
        }
        let mut values: Vec<JValue> = vec![JValue::Object(&context)];
        values.extend(args.iter().map(JValue::Object));
        if let Some(f) = fraction {
            values.push(JValue::Float(f));
        }
        jenv.call_static_method(&class, method, sig, &values)?;
        Ok(())
    })();
    if let Err(e) = r {
        if jenv.exception_check().unwrap_or(false) {
            let _ = jenv.exception_describe();
            let _ = jenv.exception_clear();
        }
        eprintln!("{class_name}.{method}: {e}");
        return Err(format!("{class_name}.{method}: {e}"));
    }
    Ok(())
}

/// Android's folder picker, then the folder picked copied into `dest` (FolderCopy.kt), saying how
/// it goes in `status` (JSON) and stopping when `cancel` appears.
pub fn folder_copy(dest: &str, status: &str, cancel: &str) -> Result<(), String> {
    kotlin_static(
        "FolderCopy",
        "pick",
        "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V",
        &[dest, status, cancel],
        None,
    )
}

/// Whether the app may read a game folder where it is on shared storage (FolderCopy.kt).
pub fn all_files_access() -> bool {
    let ctx = ndk_context::android_context();
    let Ok(vm) = (unsafe { JavaVM::from_raw(ctx.vm().cast()) }) else { return false };
    let Ok(mut jenv) = vm.attach_current_thread() else { return false };
    let context = unsafe { JObject::from_raw(ctx.context().cast()) };
    let r = (|| -> jni::errors::Result<bool> {
        let package = jenv.call_method(&context, "getPackageName", "()Ljava/lang/String;", &[])?.l()?;
        let package: String = jenv.get_string(&package.into())?.into();
        let loader = jenv.call_method(&context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?.l()?;
        let name = jenv.new_string(format!("{package}.FolderCopy"))?;
        let class = jenv.call_method(&loader, "loadClass", "(Ljava/lang/String;)Ljava/lang/Class;", &[JValue::Object(&name)])?.l()?;
        let class = jni::objects::JClass::from(class);
        jenv.call_static_method(&class, "hasAllFilesAccess", "(Landroid/content/Context;)Z", &[JValue::Object(&context)])?.z()
    })();
    if r.is_err() && jenv.exception_check().unwrap_or(false) {
        let _ = jenv.exception_clear();
    }
    r.unwrap_or(false)
}

/// Android's all-files-access settings page for this app (FolderCopy.kt).
pub fn request_all_files_access() -> Result<(), String> {
    kotlin_static("FolderCopy", "requestAllFilesAccess", "(Landroid/content/Context;)V", &[], None)
}

pub fn install_started(title: &str, text: &str) {
    if !AUTO.load(Ordering::SeqCst) {
        HELD.store(true, Ordering::SeqCst);
    }
    install_service("start", "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;)V", &[title, text], None);
}

/// The provider's `update-progress` record, now and then, as the install's notification.
pub fn update_progress(p: &serde_json::Value) {
    if p["to_update"].as_u64().unwrap_or(0) > 0 {
        CHANGED.store(true, Ordering::SeqCst);
    }
    static SHOWN: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);
    let Ok(mut at) = SHOWN.lock() else { return };
    if at.is_some_and(|t| t.elapsed() < std::time::Duration::from_secs(1)) {
        return;
    }
    *at = Some(std::time::Instant::now());
    let n = |k: &str| p[k].as_u64().unwrap_or(0);
    let (done, of) = if n("to_check") > 0 && n("checked") < n("to_check") { (n("checked"), n("to_check")) } else { (n("updated"), n("to_update")) };
    let f = if of > 0 { done as f32 / of as f32 } else { -1.0 };
    install_progress("Updating FINAL FANTASY XI", &format!("{done} of {of} files"), f);
}

/// `fraction`: none yet when negative
pub fn install_progress(title: &str, text: &str, fraction: f32) {
    install_service("progress", "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;F)V", &[title, text], Some(fraction));
}

/// A notification that stays after the work ends.
pub fn notify_done(title: &str, text: &str) {
    install_service("done", "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;)V", &[title, text], None);
}

use std::sync::atomic::{AtomicBool, Ordering};
/// An install holds the service itself (install_game); an update at Play time does not.
static HELD: AtomicBool = AtomicBool::new(false);
static AUTO: AtomicBool = AtomicBool::new(false);
static CHANGED: AtomicBool = AtomicBool::new(false);

/// The provider's `state` events: an update at Play time keeps the app alive in the background, and
/// ends with a notification when files were changed.
pub fn game_state(p: &serde_json::Value) {
    if HELD.load(Ordering::SeqCst) {
        return;
    }
    let state = p["state"].as_str().unwrap_or_default();
    let message = p["message"].as_str().unwrap_or_default();
    if state == "updating" {
        if !AUTO.swap(true, Ordering::SeqCst) {
            CHANGED.store(false, Ordering::SeqCst);
            install_started("Updating FINAL FANTASY XI", message);
        }
    } else if AUTO.swap(false, Ordering::SeqCst) {
        install_stopped();
        if state == "error" {
            notify_done("The update did not finish", message);
        } else if CHANGED.swap(false, Ordering::SeqCst) {
            notify_done("FINAL FANTASY XI update complete", "The game is ready to play.");
        }
    }
}

pub fn install_stopped() {
    HELD.store(false, Ordering::SeqCst);
    install_service("stop", "(Landroid/content/Context;)V", &[], None);
}

/// The names in one of the APK's asset folders (AssetManager.list), files and folders alike.
pub fn asset_list(path: &str) -> Vec<String> {
    let ctx = ndk_context::android_context();
    let Ok(vm) = (unsafe { JavaVM::from_raw(ctx.vm().cast()) }) else { return Vec::new() };
    let Ok(mut jenv) = vm.attach_current_thread() else { return Vec::new() };
    let context = unsafe { JObject::from_raw(ctx.context().cast()) };
    let names = (|| -> jni::errors::Result<Vec<String>> {
        let assets = jenv.call_method(&context, "getAssets", "()Landroid/content/res/AssetManager;", &[])?.l()?;
        let name = jenv.new_string(path)?;
        let list = jenv.call_method(&assets, "list", "(Ljava/lang/String;)[Ljava/lang/String;", &[JValue::Object(&name)])?.l()?;
        let list = jni::objects::JObjectArray::from(list);
        let mut out = Vec::new();
        for i in 0..jenv.get_array_length(&list)? {
            let item = jni::objects::JString::from(jenv.get_object_array_element(&list, i)?);
            out.push(jenv.get_string(&item)?.into());
        }
        Ok(out)
    })();
    if names.is_err() && jenv.exception_check().unwrap_or(false) {
        let _ = jenv.exception_clear();
    }
    names.unwrap_or_default()
}

/// One of the APK's assets, whole.
pub fn asset(path: &str) -> Option<Vec<u8>> {
    let ctx = ndk_context::android_context();
    let vm = unsafe { JavaVM::from_raw(ctx.vm().cast()) }.ok()?;
    let mut jenv = vm.attach_current_thread().ok()?;
    let context = unsafe { JObject::from_raw(ctx.context().cast()) };
    let bytes = (|| -> jni::errors::Result<Vec<u8>> {
        let assets = jenv.call_method(&context, "getAssets", "()Landroid/content/res/AssetManager;", &[])?.l()?;
        let name = jenv.new_string(path)?;
        let input = jenv.call_method(&assets, "open", "(Ljava/lang/String;)Ljava/io/InputStream;", &[JValue::Object(&name)])?.l()?;
        let buf = jenv.new_byte_array(1 << 20)?;
        let mut out = Vec::new();
        loop {
            let n = jenv.call_method(&input, "read", "([B)I", &[JValue::Object(&buf)])?.i()?;
            if n < 0 {
                break;
            }
            let mut chunk = vec![0i8; n as usize];
            jenv.get_byte_array_region(&buf, 0, &mut chunk)?;
            out.extend(chunk.iter().map(|b| *b as u8));
        }
        jenv.call_method(&input, "close", "()V", &[])?;
        Ok(out)
    })();
    if bytes.is_err() && jenv.exception_check().unwrap_or(false) {
        let _ = jenv.exception_clear();
    }
    bytes.ok()
}
