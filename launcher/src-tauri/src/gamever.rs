//! What the launcher knows of an install's game version: the FFXiMain.dll builds host64 can run
//! (resources/host64-builds.json, from xi-on-anything). Anything finer, such as the install's own
//! version files and bringing it up to date, is the account provider's (docs/provider.md).

use sha2::{Digest, Sha256};
use std::path::Path;

/// The FFXiMain.dll builds host64 can run (resources/host64-builds.json, from xi-on-anything).
#[derive(serde::Deserialize)]
struct Builds {
    builds: Vec<Build>,
}

#[derive(serde::Deserialize)]
struct Build {
    sha256: String,
    version: String,
    /// the build's label in xi-on-anything (meta/builds.json's key, a date)
    date: String,
}

fn builds() -> Vec<Build> {
    serde_json::from_str::<Builds>(include_str!("../../resources/host64-builds.json"))
        .map(|b| b.builds)
        .unwrap_or_default()
}

fn sha256_of(path: &Path) -> Result<String, String> {
    let data = std::fs::read(path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    Ok(Sha256::digest(&data).iter().map(|b| format!("{b:02x}")).collect())
}

pub fn ffximain_sha256(game_path: &Path) -> Result<String, String> {
    sha256_of(&game_path.join("FFXiMain.dll"))
}

/// The known build for an install: its root FFXiMain.dll, else vana-client's updated copy in
/// `vana-client/FFXiMain.dll` (that client patches data files and keeps the current DLL there,
/// leaving an old one at the root; the DATs are the current build's either way).
fn known_build(game_path: &Path) -> Result<Option<Build>, String> {
    let known = builds();
    let root = ffximain_sha256(game_path)?;
    if let Some(b) = known.iter().find(|b| b.sha256 == root) {
        return Ok(Some(Build { sha256: b.sha256.clone(), version: b.version.clone(), date: b.date.clone() }));
    }
    let vana = game_path.join("vana-client").join("FFXiMain.dll");
    if vana.is_file() {
        let sha = sha256_of(&vana)?;
        if let Some(b) = known.into_iter().find(|b| b.sha256 == sha) {
            return Ok(Some(b));
        }
    }
    Ok(None)
}

/// The version host64 knows this install's FFXiMain.dll as, or None when it does not know it
/// (then it cannot run it either).
pub fn host64_version(game_path: &Path) -> Result<Option<String>, String> {
    Ok(known_build(game_path)?.map(|b| b.version))
}

/// The xi-on-anything build label (a date) of this install's FFXiMain.dll, or None when unknown:
/// what the client has to be built for (installer.rs).
pub fn host64_build(game_path: &Path) -> Result<Option<String>, String> {
    Ok(known_build(game_path)?.map(|b| b.date))
}

/// The newest build label host64 knows.
pub fn newest_build() -> Option<String> {
    builds().into_iter().map(|b| b.date).max()
}

/// What the install holds: the provider's reading of its version files when it has one, else what
/// host64 knows FFXiMain.dll as.
pub fn installed_version(game_path: &Path) -> Option<String> {
    crate::provider::game_installed(game_path).or_else(|| host64_version(game_path).ok().flatten())
}

/// Whether version `a` is at least `b`: the same length, and not before it.
pub fn at_least(a: &str, b: &str) -> bool {
    a.len() == b.len() && a >= b
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unknown_install_with_no_vana_copy_is_unknown() {
        let d = std::env::temp_dir().join(format!("gamever-{}", std::process::id()));
        std::fs::create_dir_all(d.join("vana-client")).unwrap();
        std::fs::write(d.join("FFXiMain.dll"), b"old").unwrap();
        std::fs::write(d.join("vana-client/FFXiMain.dll"), b"also unknown").unwrap();
        assert_eq!(super::host64_build(&d).unwrap(), None);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn versions_compare() {
        assert!(at_least("30260805_0", "30260805_0"));
        assert!(!at_least("30260805_0", "30260904_1"));
        assert!(at_least("30260904_1", "30260805_0"));
        assert!(!at_least("3026080_0", "30260805_0"));
    }
}
