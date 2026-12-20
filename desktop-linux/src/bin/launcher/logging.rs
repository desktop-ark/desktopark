/// Append a diagnostic line to the launcher log AND stderr.
///
/// The launcher had no log of its own: on a device its stderr goes to the
/// session journal, which is exactly where nobody looks when a lobby user says
/// "it says not authorized". conn.rs already writes /tmp/desktopark-conn.log;
/// this is its sibling, same reasoning (tmpfs, truncated per run, bounded by
/// how little it says).
///
/// NEVER log a token, password or TOTP code — presence/absence only.
pub(crate) fn logln(msg: &str) {
    use std::io::Write as _;
    eprintln!("{msg}");
    let path = std::env::var("LAUNCHER_LOG").unwrap_or_else(|_| {
        std::env::temp_dir()
            .join("desktopark-launcher.log")
            .to_string_lossy()
            .into_owned()
    });
    // Truncate once per process, append afterwards, so a run is one story.
    static FIRST: std::sync::OnceLock<()> = std::sync::OnceLock::new();
    let first = FIRST.set(()).is_ok();
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(!first)
        .write(true)
        .truncate(first)
        .open(&path)
    {
        let _ = writeln!(f, "{msg}");
    }
}
