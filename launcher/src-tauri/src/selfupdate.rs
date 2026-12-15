//! The launcher updating itself from the game repository's releases (.github/workflows/release.yml
//! publishes them), with Tauri's updater: the latest release's latest.json names the build for each
//! platform, signed with the release key (tauri.conf.json's plugins.updater.pubkey holds its public
//! half), and nothing unsigned is installed.
//!
//!   macOS    XI-on-Mac-macos-arm64.app.tar.gz takes the place of the running app
//!   Windows  XI-on-Anything-windows-x64-setup.exe runs (passive: a progress bar, no questions), and
//!            the launcher quits for it
//!   Linux    XI-on-Anything-linux-<arch>.AppImage takes the place of the running AppImage (a
//!            launcher installed any other way updates the way it was installed)
//!
//! Only a bundled app updates itself, not `cargo tauri dev`. Launchers up to v0.1.3 update the way
//! they always have (the release's XI-on-Mac-macos-arm64.zip and SHA256SUMS, which every release
//! still carries), and from then on with this.

use tauri::AppHandle;
use tauri_plugin_updater::UpdaterExt;

/// The latest release's tag ("v1.2.3") when it is newer than this launcher, else None. None too in
/// a development run, or when GitHub cannot be reached.
pub async fn check(app: &AppHandle) -> Option<String> {
    if cfg!(debug_assertions) {
        return None;
    }
    let update = app.updater().ok()?.check().await.ok()??;
    Some(format!("v{}", update.version.trim_start_matches('v')))
}

/// Downloads the latest release, checks its signature and installs it. On Windows the installer
/// takes over and the launcher quits here; elsewhere the caller restarts into the new one.
pub async fn install(app: &AppHandle, progress: impl Fn(String)) -> Result<(), String> {
    let update = app
        .updater()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| format!("Looking for the update: {e}"))?
        .ok_or("There is no newer launcher.")?;
    progress(format!("Downloading XI on Anything v{}…", update.version.trim_start_matches('v')));
    let (mut got, mut shown) = (0u64, 0u64);
    update
        .download_and_install(
            |chunk, total| {
                got += chunk as u64;
                if got - shown >= 1 << 20 {
                    shown = got;
                    progress(match total {
                        Some(t) => format!("Downloading… {} of {} MB", got >> 20, t >> 20),
                        None => format!("Downloading… {} MB", got >> 20),
                    });
                }
            },
            || progress("Installing…".into()),
        )
        .await
        .map_err(|e| format!("Updating the launcher: {e}"))
}
