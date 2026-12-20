// ============================================================================
// Session diagnostics — file layout, verbosity, and the SIZE CAP.
//
// Two files are written per session, both under `%USERPROFILE%\DesktopArk\logs`:
//   - desktopark-wlog.log    : the engine's WinPR (WLOG) log
//   - desktopark-session.log : raw stdout/stderr of sdl-freerdp (SDL/FFmpeg printf)
//
// WinPR's file appender opens with "a+" and has NO rotation and NO size limit of
// its own, so bounding is entirely our job:
//   1. Verbosity — the default level is WARN. At DEBUG the engine logs per audio
//      block and per surface command (~200 lines/sec ≈ 120 MB/hour ≈ 1 GB over an
//      8-hour session). WARN is a handful of lines per session.
//   2. Rotation — at each connect the previous wlog becomes `.1` and the session
//      log is truncated, so files never accumulate across sessions.
//   3. A hard cap — a watchdog truncates any managed file that exceeds
//      MAX_LOG_FILE_BYTES, so even a DEBUG-level all-day session is bounded.
//   4. A directory sweep on startup that removes stale/foreign leftovers.
//
// Worst case on disk is MAX_LOG_DIR_BYTES (50 MB), regardless of session length
// or level.
//
// Note on (3): the truncate resets the file to empty rather than dropping the
// oldest half, because the engine holds the file open and MSVC's fopen does not
// share DELETE — so we can't rename it out from under a live session. History is
// therefore a sawtooth, not a sliding window.
// ============================================================================

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime};

// ---- limits (all log-storage limits live here; nothing hard-coded inline) ----

/// WinPR log level when `DESKTOPARK_WLOG_LEVEL` is not set. WARN keeps the lines
/// that explain a failure (NLA/cert/codec warnings) and drops the per-frame and
/// per-audio-block DEBUG chatter that dominates volume. Set the env var to
/// INFO/DEBUG/TRACE to raise it for a support capture.
const DEFAULT_WLOG_LEVEL: &str = "WARN";

/// Hard cap per managed log file. Anything past this is truncated by the
/// watchdog, so a DEBUG-level capture degrades to "most recent N MB" instead of
/// filling the disk. At DEBUG the engine writes ~33 KB/s, so this holds roughly
/// the last 8 minutes of a capture; at the WARN default a session never gets
/// within three orders of magnitude of it.
const MAX_LOG_FILE_BYTES: u64 = 16 * 1024 * 1024;

/// Hard cap for the whole log directory — the number that actually matters, since
/// it is what the endpoint's disk sees. The startup sweep deletes the oldest
/// managed files until the total is under this.
///
/// Kept consistent with the per-file cap on purpose: rotation bounds us at three
/// managed files (wlog, wlog.1, session), so 3 x 16 MB = 48 MB can never exceed
/// this ceiling. Raise the per-file cap and this must move with it.
const MAX_LOG_DIR_BYTES: u64 = 50 * 1024 * 1024;

/// Delete managed logs older than this on startup — a client that hasn't
/// connected in a month shouldn't still be holding a session log.
const MAX_LOG_AGE_DAYS: u64 = 14;

/// How often the watchdog re-checks file sizes while the app is running.
const WATCHDOG_INTERVAL_SECS: u64 = 30;

/// Only files with this prefix are ever read, truncated, or deleted by this
/// module — the log directory is ours, but the guard keeps a stray user file
/// from being swept.
const MANAGED_PREFIX: &str = "desktopark-";

const WLOG_FILE: &str = "desktopark-wlog.log";
const WLOG_FILE_PREV: &str = "desktopark-wlog.log.1";
const SESSION_FILE: &str = "desktopark-session.log";
/// 1 Hz perf-HUD samples, written by the ENGINE (see SdlContext::perfSample).
/// Deliberately APPEND-across-sessions — the interesting signal is how numbers
/// degrade over reconnect cycles, which a per-session truncate would destroy.
/// Bounded by the same watchdog + dir sweep as everything else.
const PERF_FILE: &str = "desktopark-perf.log";

/// Directory for session diagnostics. We write to a VISIBLE folder under the
/// user profile (`%USERPROFILE%\DesktopArk\logs`) instead of `%TEMP%`, which
/// lives under hidden `AppData` and is easy to miss on a deployed machine.
/// Falls back to the system temp dir only if the profile can't be resolved.
pub fn log_dir() -> PathBuf {
    let base = std::env::var("USERPROFILE")
        .ok()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(std::env::temp_dir);
    let dir = base.join("DesktopArk").join("logs");
    let _ = fs::create_dir_all(&dir);
    dir
}

/// Point the engine's logging at our capped files and rotate the previous
/// session's output. Called by every connect path so the two share one policy.
pub fn attach_session_logging(cmd: &mut Command) {
    let dir = log_dir();
    let wlog = dir.join(WLOG_FILE);

    // Keep exactly ONE prior session for support ("it broke, then I reconnected"),
    // then start clean. Two generations max, both size-capped.
    let _ = fs::remove_file(dir.join(WLOG_FILE_PREV));
    let _ = fs::rename(&wlog, dir.join(WLOG_FILE_PREV));
    let _ = fs::remove_file(&wlog);

    cmd.env(
        "WLOG_LEVEL",
        std::env::var("DESKTOPARK_WLOG_LEVEL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_WLOG_LEVEL.to_string()),
    )
    .env("WLOG_APPENDER", "FILE")
    .env(
        "WLOG_FILEAPPENDER_OUTPUT_FILE_PATH",
        dir.to_string_lossy().to_string(),
    )
    .env("WLOG_FILEAPPENDER_OUTPUT_FILE_NAME", WLOG_FILE)
    .env(
        "DESKTOPARK_PERF_LOG",
        dir.join(PERF_FILE).to_string_lossy().to_string(),
    );

    // stdout/stderr catches what bypasses WLOG entirely (SDL, FFmpeg). File::create
    // truncates, so this one is per-session by construction.
    if let Ok(f) = fs::File::create(dir.join(SESSION_FILE)) {
        if let Ok(f2) = f.try_clone() {
            cmd.stdout(Stdio::from(f));
            cmd.stderr(Stdio::from(f2));
        }
    }
}

/// Truncate a file that has grown past the cap. The engine holds it open in
/// append mode; the CRT opens with share-deny-none, so an independent write
/// handle can reset the length and its next write lands at 0. Best-effort — a
/// failure here just means the cap is enforced on the following tick.
fn truncate_if_oversized(path: &Path) {
    let Ok(meta) = fs::metadata(path) else { return };
    if !meta.is_file() || meta.len() <= MAX_LOG_FILE_BYTES {
        return;
    }
    if let Ok(f) = fs::OpenOptions::new().write(true).open(path) {
        let _ = f.set_len(0);
    }
}

/// Managed files in the log dir, as (path, modified, size).
fn managed_entries(dir: &Path) -> Vec<(PathBuf, SystemTime, u64)> {
    let Ok(rd) = fs::read_dir(dir) else {
        return Vec::new();
    };
    rd.flatten()
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with(MANAGED_PREFIX)
        })
        .filter_map(|e| {
            let meta = e.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            Some((
                e.path(),
                meta.modified().unwrap_or(SystemTime::UNIX_EPOCH),
                meta.len(),
            ))
        })
        .collect()
}

/// Enforce the age and total-directory caps. Runs once at startup — enough,
/// since rotation already bounds the per-session file count at three.
pub fn sweep_log_dir() {
    let dir = log_dir();
    let max_age = Duration::from_secs(MAX_LOG_AGE_DAYS * 24 * 60 * 60);
    let now = SystemTime::now();

    let mut entries: Vec<_> = managed_entries(&dir)
        .into_iter()
        .filter(|(path, modified, _)| {
            match now.duration_since(*modified) {
                Ok(age) if age > max_age => {
                    let _ = fs::remove_file(path);
                    false
                }
                _ => true,
            }
        })
        .collect();

    let mut total: u64 = entries.iter().map(|(_, _, len)| len).sum();
    if total <= MAX_LOG_DIR_BYTES {
        return;
    }
    // Oldest first, drop until under the cap.
    entries.sort_by_key(|(_, modified, _)| *modified);
    for (path, _, len) in entries {
        if total <= MAX_LOG_DIR_BYTES {
            break;
        }
        if fs::remove_file(&path).is_ok() {
            total = total.saturating_sub(len);
        }
    }
}

/// Background enforcement of MAX_LOG_FILE_BYTES for the duration of the app.
/// Spawned once at startup rather than per-connect: it costs two stat calls
/// every WATCHDOG_INTERVAL_SECS and needs no cancellation plumbing.
pub async fn watchdog() {
    let dir = log_dir();
    let watched = [
        dir.join(WLOG_FILE),
        dir.join(SESSION_FILE),
        dir.join(PERF_FILE),
    ];
    let mut tick = tokio::time::interval(Duration::from_secs(WATCHDOG_INTERVAL_SECS));
    loop {
        tick.tick().await;
        for path in &watched {
            truncate_if_oversized(path);
        }
    }
}
