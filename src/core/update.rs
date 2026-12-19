//! Update check against the latest GitHub release, and installing it.
//!
//! - Windows (installed with the setup): runs the new setup silently; it starts EagleShot again.
//! - macOS (inside EagleShot.app): runs the one-line installer, which replaces the app and opens it.
//! - Linux: replaces the running binary with the one from the release archive and restarts.
//!
//! Anything else (portable zip, read-only install, development build) opens the release page.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

const REPO: &str = "hhasanguclu/EagleShot";
pub const CURRENT: &str = env!("CARGO_PKG_VERSION");

/// The running version. `EAGLESHOT_UPDATE_FROM=4.0.0` pretends to be an older one (for testing updates).
pub fn current() -> String {
    std::env::var("EAGLESHOT_UPDATE_FROM").ok().filter(|v| parse_version(v).is_some()).unwrap_or_else(|| CURRENT.to_string())
}
#[cfg(target_os = "macos")]
const MAC_INSTALLER: &str = "https://hhasanguclu.github.io/EagleShot/install-macos.sh";

#[derive(Clone, Debug, PartialEq)]
pub struct Release {
    /// "4.1.0" (without the leading "v")
    pub version: String,
    pub notes: String,
    pub page: String,
    /// Download for this platform, when there is one.
    pub asset: Option<String>,
}

/// "v4.0.10" / "4.0.10" → (4, 0, 10). Pre-release suffixes ("4.1.0-beta") are ignored.
pub fn parse_version(s: &str) -> Option<(u32, u32, u32)> {
    let s = s.trim().trim_start_matches(['v', 'V']);
    let core = s.split(['-', '+', ' ']).next()?;
    let mut it = core.split('.').map(|p| p.parse::<u32>());
    let major = it.next()?.ok()?;
    let minor = it.next().unwrap_or(Ok(0)).ok()?;
    let patch = it.next().unwrap_or(Ok(0)).ok()?;
    Some((major, minor, patch))
}

pub fn is_newer(candidate: &str, current: &str) -> bool {
    match (parse_version(candidate), parse_version(current)) {
        (Some(a), Some(b)) => a > b,
        _ => false,
    }
}

fn agent(timeout: u64) -> ureq::Agent {
    ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(timeout))).user_agent(concat!("EagleShot/", env!("CARGO_PKG_VERSION"))).build().into()
}

/// File name ending of the download for this platform.
fn asset_suffix() -> Option<&'static str> {
    if cfg!(windows) {
        Some("_win-x64.exe")
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        Some("_osx-arm64.dmg")
    } else if cfg!(target_os = "macos") {
        Some("_osx-x64.dmg")
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        Some("_linux-x64.tar.gz")
    } else {
        None
    }
}

/// Reads a GitHub "release" JSON object.
pub fn parse_release(v: &serde_json::Value) -> Option<Release> {
    let tag = v.get("tag_name")?.as_str()?;
    if v.get("draft").and_then(|d| d.as_bool()).unwrap_or(false) || v.get("prerelease").and_then(|d| d.as_bool()).unwrap_or(false) {
        return None;
    }
    let version = tag.trim_start_matches(['v', 'V']).to_string();
    parse_version(&version)?;
    let notes = v.get("body").and_then(|b| b.as_str()).unwrap_or_default().replace("\r\n", "\n");
    let page = v.get("html_url").and_then(|b| b.as_str()).map(String::from).unwrap_or_else(|| format!("https://github.com/{REPO}/releases/latest"));
    let asset = asset_suffix().and_then(|suffix| {
        v.get("assets")?.as_array()?.iter().find_map(|a| {
            let name = a.get("name")?.as_str()?;
            (name.ends_with(suffix)).then(|| a.get("browser_download_url")?.as_str().map(String::from))?
        })
    });
    Some(Release { version, notes, page, asset })
}

/// The latest release when it is newer than this build.
pub fn check() -> Result<Option<Release>, String> {
    // EAGLESHOT_UPDATE_API points the check at another release JSON (for testing updates)
    let url = std::env::var("EAGLESHOT_UPDATE_API").unwrap_or_else(|_| format!("https://api.github.com/repos/{REPO}/releases/latest"));
    let mut resp = agent(20).get(&url).header("Accept", "application/vnd.github+json").call().map_err(|e| e.to_string())?;
    let v: serde_json::Value = resp.body_mut().read_json().map_err(|e| e.to_string())?;
    let r = parse_release(&v).ok_or("unexpected response from GitHub")?;
    Ok(is_newer(&r.version, &current()).then_some(r))
}

/// The release notes without the translated part and the download table: short enough for a dialog.
pub fn short_notes(notes: &str) -> String {
    let mut out = Vec::new();
    for line in notes.lines() {
        let l = line.trim();
        if l == "---" || l.starts_with("| Platform") || l.starts_with("|---") {
            break;
        }
        if l.starts_with("> ") || (l.is_empty() && out.last().is_some_and(|p: &&str| p.is_empty())) {
            continue;
        }
        out.push(line.trim_end());
    }
    let s = out.join("\n");
    let s = s.trim();
    // **bold** markers read badly in a plain label
    s.replace("**", "").replace('`', "")
}

// ───────────────────────── Installing ─────────────────────────

#[derive(Clone, Debug, Default, PartialEq)]
pub enum Progress {
    #[default]
    Idle,
    /// Downloaded bytes, total bytes (0 when unknown).
    Downloading(u64, u64),
    Installing,
    /// The update is running; EagleShot should quit (and is started again by the installer).
    #[cfg_attr(not(windows), allow(dead_code))]
    Quit,
    /// Restart this program now: the binary was replaced.
    Restart,
    /// Could not install automatically; the release page was opened.
    OpenedPage,
    Failed(String),
}

pub type Shared = Arc<Mutex<Progress>>;

fn set(p: &Shared, v: Progress) {
    if let Ok(mut g) = p.lock() {
        *g = v;
    }
}

/// How this copy of EagleShot can be updated.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Method {
    /// Windows: run the setup.
    Setup,
    /// macOS: the one-line installer.
    MacInstaller,
    /// Linux: replace the binary.
    Replace,
    /// Only the release page.
    Page,
}

pub fn method(release: &Release) -> Method {
    let exe = crate::core::platform::exe_path().canonicalize().ok();
    let Some(exe) = exe else { return Method::Page };
    if release.asset.is_none() || cfg!(debug_assertions) {
        return Method::Page;
    }
    if cfg!(windows) {
        // installed by the setup when the uninstaller sits next to the program
        let dir = exe.parent().unwrap_or(Path::new("."));
        return if dir.join("unins000.exe").exists() { Method::Setup } else { Method::Page };
    }
    if cfg!(target_os = "macos") {
        let in_bundle = exe.to_string_lossy().contains("EagleShot.app/Contents/MacOS/");
        return if in_bundle { Method::MacInstaller } else { Method::Page };
    }
    if std::env::var_os("APPIMAGE").is_some() || std::env::var_os("FLATPAK_ID").is_some() {
        return Method::Page;
    }
    if writable_dir(exe.parent().unwrap_or(Path::new("/"))) {
        Method::Replace
    } else {
        Method::Page
    }
}

fn writable_dir(dir: &Path) -> bool {
    let probe = dir.join(format!(".eagleshot-update-{}", std::process::id()));
    match std::fs::File::create(&probe) {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// Starts installing in a background thread; follow it through `progress`.
pub fn install(release: Release, progress: Shared, repaint: impl Fn() + Send + 'static) {
    std::thread::spawn(move || {
        let result = match method(&release) {
            Method::Page => {
                crate::core::platform::open(&release.page);
                Ok(Progress::OpenedPage)
            }
            m => run(m, &release, &progress, &repaint),
        };
        set(&progress, result.unwrap_or_else(Progress::Failed));
        repaint();
    });
}

fn run(m: Method, release: &Release, progress: &Shared, repaint: &dyn Fn()) -> Result<Progress, String> {
    let url = release.asset.as_deref().ok_or("no download for this platform")?;
    match m {
        Method::MacInstaller => mac_install(),
        Method::Setup => {
            let file = download(url, progress, repaint)?;
            set(progress, Progress::Installing);
            repaint();
            windows_setup(&file)
        }
        Method::Replace => {
            let file = download(url, progress, repaint)?;
            set(progress, Progress::Installing);
            repaint();
            replace_binary(&file)
        }
        Method::Page => unreachable!(),
    }
}

fn temp_dir() -> Result<PathBuf, String> {
    let d = std::env::temp_dir().join(format!("eagleshot-update-{}", std::process::id()));
    std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}

fn download(url: &str, progress: &Shared, repaint: &dyn Fn()) -> Result<PathBuf, String> {
    let name = url.rsplit('/').next().filter(|n| !n.is_empty()).unwrap_or("download");
    let path = temp_dir()?.join(name);
    let resp = agent(600).get(url).call().map_err(|e| e.to_string())?;
    let total = resp.headers().get("content-length").and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok()).unwrap_or(0u64);
    let mut reader = resp.into_body().into_with_config().limit(1 << 30).reader();
    let mut out = std::fs::File::create(&path).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; 64 * 1024];
    let mut done = 0u64;
    let mut last = std::time::Instant::now();
    set(progress, Progress::Downloading(0, total));
    repaint();
    loop {
        let n = reader.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        std::io::Write::write_all(&mut out, &buf[..n]).map_err(|e| e.to_string())?;
        done += n as u64;
        if last.elapsed() > Duration::from_millis(150) {
            last = std::time::Instant::now();
            set(progress, Progress::Downloading(done, total));
            repaint();
        }
    }
    if total > 0 && done != total {
        return Err("the download was interrupted".into());
    }
    Ok(path)
}

#[cfg(windows)]
fn windows_setup(file: &Path) -> Result<Progress, String> {
    use std::os::windows::process::CommandExt;
    // keep the install mode of the current installation: per machine under Program Files
    let exe = std::env::current_exe().unwrap_or_default().to_string_lossy().to_lowercase();
    let local = std::env::var("LOCALAPPDATA").unwrap_or_default().to_lowercase();
    let scope = if !local.is_empty() && exe.starts_with(&local) { "/CURRENTUSER" } else { "/ALLUSERS" };
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    Command::new(file)
        .args(["/SILENT", "/SP-", "/SUPPRESSMSGBOXES", "/NORESTART", "/CLOSEAPPLICATIONS", scope])
        .creation_flags(DETACHED_PROCESS)
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(Progress::Quit)
}

#[cfg(not(windows))]
fn windows_setup(_file: &Path) -> Result<Progress, String> {
    Err("not supported".into())
}

#[cfg(target_os = "macos")]
fn mac_install() -> Result<Progress, String> {
    // The installer quits EagleShot, replaces the app and opens it again. It runs on its own,
    // in a new session, so it is not stopped when EagleShot quits.
    let script = format!("curl -fsSL {MAC_INSTALLER} | bash");
    let log = std::fs::File::create("/tmp/eagleshot-update.log").map_err(|e| e.to_string())?;
    use std::os::unix::process::CommandExt;
    let mut cmd = Command::new("/bin/bash");
    cmd.args(["-c", &script]).stdin(std::process::Stdio::null()).stdout(log.try_clone().map_err(|e| e.to_string())?).stderr(log);
    unsafe {
        cmd.pre_exec(|| {
            libc_setsid();
            Ok(())
        });
    }
    cmd.spawn().map_err(|e| e.to_string())?;
    Ok(Progress::Installing)
}

#[cfg(target_os = "macos")]
fn libc_setsid() {
    extern "C" {
        fn setsid() -> i32;
    }
    unsafe {
        setsid();
    }
}

#[cfg(not(target_os = "macos"))]
fn mac_install() -> Result<Progress, String> {
    Err("not supported".into())
}

/// Linux: unpack the release archive and put its binary in place of the running one.
fn replace_binary(archive: &Path) -> Result<Progress, String> {
    let dir = archive.parent().ok_or("bad path")?.join("unpacked");
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let st = Command::new("tar").arg("-xzf").arg(archive).arg("-C").arg(&dir).status().map_err(|e| format!("tar: {e}"))?;
    if !st.success() {
        return Err("could not unpack the download".into());
    }
    let new_bin = find_file(&dir, "EagleShot").ok_or("the download does not contain EagleShot")?;
    let exe = crate::core::platform::exe_path().canonicalize().map_err(|e| e.to_string())?;
    let staged = exe.with_extension("new");
    std::fs::copy(&new_bin, &staged).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&staged, std::fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
    }
    // renaming over a running program is fine: it keeps running from the old file
    std::fs::rename(&staged, &exe).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_dir_all(archive.parent().unwrap_or(&dir));
    Ok(Progress::Restart)
}

fn find_file(dir: &Path, name: &str) -> Option<PathBuf> {
    for e in std::fs::read_dir(dir).ok()?.flatten() {
        let p = e.path();
        if p.is_dir() {
            if let Some(f) = find_file(&p, name) {
                return Some(f);
            }
        } else if p.file_name().is_some_and(|n| n == name) {
            return Some(p);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions() {
        assert_eq!(parse_version("v4.0.10"), Some((4, 0, 10)));
        assert_eq!(parse_version("4.1"), Some((4, 1, 0)));
        assert_eq!(parse_version("4.1.0-beta"), Some((4, 1, 0)));
        assert_eq!(parse_version("x"), None);
        assert!(is_newer("v4.0.10", "4.0.9"));
        assert!(is_newer("5.0.0", "4.9.9"));
        assert!(!is_newer("4.0.4", "4.0.4"));
        assert!(!is_newer("4.0.3", "4.0.4"));
        assert!(!is_newer("garbage", "4.0.4"));
    }

    #[test]
    fn release_json() {
        let v = serde_json::json!({
            "tag_name": "v9.1.0",
            "html_url": "https://github.com/hhasanguclu/EagleShot/releases/tag/v9.1.0",
            "body": "Intro\r\n\r\n> 🇹🇷 Türkçe açıklama aşağıda.\r\n\r\n## New\r\n- **Bold** `code`\r\n\r\n| Platform | File |\r\n|---|---|\r\n\r\n---\r\n\r\nTürkçe",
            "assets": [
                {"name": "EagleShot_Setup_v9.1.0_win-x64.exe", "browser_download_url": "https://x/EagleShot_Setup_v9.1.0_win-x64.exe"},
                {"name": "EagleShot_v9.1.0_win-x64.zip", "browser_download_url": "https://x/zip"},
                {"name": "EagleShot_v9.1.0_osx-arm64.dmg", "browser_download_url": "https://x/arm.dmg"},
                {"name": "EagleShot_v9.1.0_osx-x64.dmg", "browser_download_url": "https://x/x64.dmg"},
                {"name": "EagleShot_v9.1.0_linux-x64.tar.gz", "browser_download_url": "https://x/linux.tar.gz"}
            ]
        });
        let r = parse_release(&v).unwrap();
        assert_eq!(r.version, "9.1.0");
        assert!(r.asset.is_some());
        if cfg!(windows) {
            assert!(r.asset.unwrap().ends_with("_win-x64.exe"));
        } else if cfg!(target_os = "linux") {
            assert_eq!(r.asset.as_deref(), Some("https://x/linux.tar.gz"));
        }
        assert_eq!(short_notes(&r.notes), "Intro\n\n## New\n- Bold code");
        let draft = serde_json::json!({"tag_name": "v9.2.0", "prerelease": true});
        assert!(parse_release(&draft).is_none());
    }
}
