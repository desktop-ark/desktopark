// ============================================================================
// Cisco OpenH264 — downloaded at runtime by this machine, never bundled.
//
// Cisco's H.264 patent-pool coverage applies ONLY to Cisco's prebuilt binary
// fetched by the end user's machine straight from Cisco
// (https://www.openh264.org/BINARY_LICENSE.txt). So the installer ships no
// openh264.dll: before each session we make sure Cisco's DLL is in a per-user
// cache dir and put that dir on sdl-freerdp's PATH, where FreeRDP's runtime
// loader (sdl-freerdp built with -DWITH_OPENH264_LOADING=ON) finds it via
// LoadLibraryA("openh264.dll") — see FreeRDP/libfreerdp/codec/h264_openh264.c.
//
// The user can switch it off (Prefs.openh264, toggle in the UI next to Cisco's
// required attribution — a BINARY_LICENSE condition). Off = no download and the
// dir stays off PATH, so FreeRDP runs without OpenH264: desktop H.264 still
// decodes through Windows Media Foundation, camera H.264 encode is unavailable.
//
// Every launch re-verifies the cached DLL against the pinned SHA-256, so a
// tampered or truncated file is replaced, never loaded. Any failure is logged
// (stderr + desktopark-openh264.log in the session log dir) and the session
// still launches without OpenH264.
// ============================================================================

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};

use crate::logging;

// ---- pinned Cisco build + limits (bump VERSION, URL and SHA-256 together) ----

/// Must match the OpenH264 headers sdl-freerdp was built against (major.minor)
/// or FreeRDP refuses the encoder. Same version as the Linux client
/// (desktop-linux/build.sh OPENH264_VER).
const OPENH264_VERSION: &str = "2.5.0";
/// Cisco's CDN serves this over HTTPS; https_only() below refuses anything else.
const OPENH264_URL: &str = "https://ciscobinary.openh264.org/openh264-2.5.0-win64.dll.bz2";
/// SHA-256 of the DECOMPRESSED DLL. Cross-checked 2026-12-19 three ways: a
/// TLS-verified download, Cisco's signed MD5 (openh264-2.5.0-win64.dll.signed.md5.txt
/// = 83234500b244daf1e79c8b772c06e66f) and the DLL's valid Authenticode signature
/// (Cisco WebEx LLC, DigiCert). A mismatch is refused, never loaded.
const OPENH264_SHA256: &str = "bf91c488638b32448f7d89611f6bb9c232dce82975d7d2827c78f78fc2a7fb2b";
/// The name FreeRDP's loader asks for (h264_openh264.c, _WIN32 branch).
const OPENH264_DLL_NAME: &str = "openh264.dll";
/// Compressed download cap (Cisco's .bz2 is ~450 KB).
const OPENH264_MAX_DOWNLOAD_BYTES: usize = 4 * 1024 * 1024;
/// Decompressed DLL cap (Cisco's DLL is ~1 MB).
const OPENH264_MAX_DLL_BYTES: u64 = 8 * 1024 * 1024;
const OPENH264_DOWNLOAD_TIMEOUT_SECS: u64 = 60;
const OPENH264_MAX_REDIRECTS: usize = 3;
/// Status log next to the session logs. The `desktopark-` prefix puts it under
/// logging::sweep_log_dir's age/size caps.
const OPENH264_LOG_FILE: &str = "desktopark-openh264.log";
const OPENH264_LOG_MAX_BYTES: u64 = 64 * 1024;

/// Make Cisco's DLL available for the next session. Returns the directory to put
/// on sdl-freerdp's PATH, or None when the user disabled OpenH264 or it could not
/// be made available (logged loudly; the session still launches without it).
pub(crate) async fn prepare(enabled: bool) -> Option<PathBuf> {
    if !cfg!(windows) {
        // Cisco's win64 DLL only. The Linux/IGEL client has its own fetch path
        // (desktop-linux/igel/.../fetch-openh264.sh).
        return None;
    }
    if !enabled {
        log("disabled by the user: not downloaded, not on PATH; session runs without OpenH264");
        return None;
    }
    let dir = cache_dir()?;
    let dll = dir.join(OPENH264_DLL_NAME);

    if dll.exists() {
        match file_matches_pin(&dll) {
            Ok(true) => return Some(dir),
            Ok(false) => {
                log(&format!(
                    "WARNING: cached {} failed the SHA-256 pin; removing and re-downloading",
                    dll.display()
                ));
                let _ = fs::remove_file(&dll);
            }
            Err(e) => {
                log(&format!("WARNING: could not read cached {}: {e}; re-downloading", dll.display()));
                let _ = fs::remove_file(&dll);
            }
        }
    }

    match download_verified(&dir, &dll).await {
        Ok(()) => {
            log(&format!(
                "fetched OpenH264 {OPENH264_VERSION} from Cisco ({OPENH264_URL}); SHA-256 verified"
            ));
            Some(dir)
        }
        Err(e) => {
            log(&format!(
                "ERROR: OpenH264 {OPENH264_VERSION} unavailable ({e}); session runs without it \
                 (desktop H.264 via Media Foundation, no camera H.264 encode)"
            ));
            None
        }
    }
}

/// Prepend the verified DLL dir to the child's PATH (searched by LoadLibraryA
/// after the exe dir and the system dirs — the installer ships no openh264.dll).
pub(crate) fn apply_to(cmd: &mut Command, dir: &Path) {
    let mut paths = vec![dir.to_path_buf()];
    if let Some(existing) = std::env::var_os("PATH") {
        paths.extend(std::env::split_paths(&existing));
    }
    match std::env::join_paths(paths) {
        Ok(joined) => {
            cmd.env("PATH", joined);
        }
        Err(e) => log(&format!("ERROR: could not build PATH with {}: {e}", dir.display())),
    }
}

/// %LOCALAPPDATA%\DesktopArk\openh264\<version> — per-user, never roamed. No
/// fallback location: without LOCALAPPDATA we log and run without OpenH264.
fn cache_dir() -> Option<PathBuf> {
    let base = match std::env::var("LOCALAPPDATA") {
        Ok(v) if !v.is_empty() => PathBuf::from(v),
        _ => {
            log("ERROR: LOCALAPPDATA is not set; cannot cache OpenH264, session runs without it");
            return None;
        }
    };
    let dir = base.join("DesktopArk").join("openh264").join(OPENH264_VERSION);
    if let Err(e) = fs::create_dir_all(&dir) {
        log(&format!("ERROR: cannot create {}: {e}; session runs without OpenH264", dir.display()));
        return None;
    }
    Some(dir)
}

fn file_matches_pin(path: &Path) -> std::io::Result<bool> {
    if fs::metadata(path)?.len() > OPENH264_MAX_DLL_BYTES {
        return Ok(false);
    }
    let mut bytes = Vec::new();
    fs::File::open(path)?.read_to_end(&mut bytes)?;
    Ok(sha256_hex(&bytes) == OPENH264_SHA256)
}

async fn download_verified(dir: &Path, dll: &Path) -> Result<(), String> {
    let client = reqwest::Client::builder()
        .https_only(true)
        .redirect(reqwest::redirect::Policy::limited(OPENH264_MAX_REDIRECTS))
        .timeout(Duration::from_secs(OPENH264_DOWNLOAD_TIMEOUT_SECS))
        .build()
        .map_err(|e| format!("http client: {e}"))?;

    let mut resp = client
        .get(OPENH264_URL)
        .send()
        .await
        .map_err(|e| format!("download: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("download: HTTP {}", resp.status()));
    }
    if resp.content_length().is_some_and(|len| len > OPENH264_MAX_DOWNLOAD_BYTES as u64) {
        return Err(format!("download larger than {OPENH264_MAX_DOWNLOAD_BYTES} bytes"));
    }

    // Bounded read: never buffer more than the cap, whatever the server claims.
    let mut compressed: Vec<u8> = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| format!("download: {e}"))? {
        if compressed.len() + chunk.len() > OPENH264_MAX_DOWNLOAD_BYTES {
            return Err(format!("download larger than {OPENH264_MAX_DOWNLOAD_BYTES} bytes"));
        }
        compressed.extend_from_slice(&chunk);
    }

    let mut dll_bytes = Vec::new();
    bzip2::read::BzDecoder::new(compressed.as_slice())
        .take(OPENH264_MAX_DLL_BYTES + 1)
        .read_to_end(&mut dll_bytes)
        .map_err(|e| format!("decompress: {e}"))?;
    if dll_bytes.len() as u64 > OPENH264_MAX_DLL_BYTES {
        return Err(format!("decompressed DLL larger than {OPENH264_MAX_DLL_BYTES} bytes"));
    }

    let got = sha256_hex(&dll_bytes);
    if got != OPENH264_SHA256 {
        return Err(format!("SHA-256 mismatch (expected {OPENH264_SHA256}, got {got}); refused"));
    }

    // Write to a temp file, then move into place, so a crash can't leave a
    // half-written DLL under the real name (it would fail the pin next launch anyway).
    let tmp = dir.join(format!("{OPENH264_DLL_NAME}.{}.tmp", std::process::id()));
    let written = fs::File::create(&tmp).and_then(|mut f| {
        f.write_all(&dll_bytes)?;
        f.sync_all()
    });
    if let Err(e) = written.and_then(|_| fs::rename(&tmp, dll)) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("write {}: {e}", dll.display()));
    }
    Ok(())
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

fn log(msg: &str) {
    eprintln!("[desktop-windows] openh264: {msg}");
    let path = logging::log_dir().join(OPENH264_LOG_FILE);
    if fs::metadata(&path).map(|m| m.len() > OPENH264_LOG_MAX_BYTES).unwrap_or(false) {
        let _ = fs::remove_file(&path);
    }
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(&path) {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let _ = writeln!(f, "{ts} {msg}");
    }
}
