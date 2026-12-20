use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// Deployment lock: DESKTOPARK_DIRECT_ONLY=1 (set by e.g. the IGEL session
/// starter for customer-LAN builds) pins the connection mode to Direct and
/// greys out the toggle. The relay code stays in the binary but can't be
/// selected — and without conn.env on the device there are no relay secrets
/// present at all. Absent/other values leave behavior unchanged.
pub(crate) fn direct_only() -> bool {
    std::env::var("DESKTOPARK_DIRECT_ONLY").ok().as_deref() == Some("1")
}

/// Exact attribution Cisco's OpenH264 binary license requires wherever the user
/// can enable/disable the Cisco binary. Do not reword.
pub(crate) const OPENH264_ATTRIBUTION: &str = "OpenH264 Video Codec provided by Cisco Systems, Inc.";

/// Admin lock: DESKTOPARK_OPENH264=0 (UMS env, or conn.env — the IGEL session
/// starter exports it) turns OpenH264 off for the device: no fetch, not on the
/// loader path, and the launcher toggle is greyed out. The per-user toggle
/// (Prefs.openh264) can only turn it off further, never back on over the lock.
pub(crate) fn openh264_admin_disabled() -> bool {
    std::env::var("DESKTOPARK_OPENH264").ok().as_deref() == Some("0")
}

/// Manual Direct/Relay modes are VEILED by default: an end user sees only "My
/// desktops" and never a typed-IP form. Mirrors desktop-windows, where the same
/// tabs are gated behind a hidden hotspot.
///
/// Two ways in, both UI-only — server-side checks are unaffected either way:
///   - `DESKTOPARK_SHOW_MANUAL_MODES=1` for a deployment (or dev box) that wants
///     them permanently.
///   - SECRET_TOGGLE_CLICKS quick clicks on an invisible strip at the right edge
///     of the form, for an admin standing at a locked-down device.
pub(crate) fn manual_modes_env() -> bool {
    std::env::var("DESKTOPARK_SHOW_MANUAL_MODES").ok().as_deref() == Some("1")
}

/// Clicks on the hidden hotspot needed to reveal Direct/Relay, and how close
/// together they must land. >1 so a stray click near the window edge can't flash
/// admin controls at a normal user.
pub(crate) const SECRET_TOGGLE_CLICKS: u32 = 3;
pub(crate) const SECRET_TOGGLE_WINDOW: f64 = 1.5;

/// Speaker (rdpsnd) + mic (audin) redirection needs a reachable PulseAudio (or
/// PipeWire-pulse) server. Many endpoints — thin clients, IGEL images, headless
/// kiosks — have none. There the channels fail to open, and FreeRDP treats that
/// optional-channel failure as FATAL: the whole (otherwise fine) session is
/// torn down / never connects. So we probe for a pulse server up front and only
/// advertise audio when one is actually present — a missing sound device just
/// means "no audio", not "no session".
///
/// Deployment escape hatches (mirror `direct_only()`'s env-override style):
///   DESKTOPARK_NO_AUDIO=1    -> never advertise audio (force skip)
///   DESKTOPARK_FORCE_AUDIO=1 -> always advertise audio (skip the probe)
pub(crate) fn audio_available() -> bool {
    if std::env::var("DESKTOPARK_NO_AUDIO").ok().as_deref() == Some("1") {
        return false;
    }
    if std::env::var("DESKTOPARK_FORCE_AUDIO").ok().as_deref() == Some("1") {
        return true;
    }
    // An explicit server address (remote / networked pulse) — trust the config.
    if std::env::var("PULSE_SERVER").map(|v| !v.is_empty()).unwrap_or(false) {
        return true;
    }
    // Per-user native socket, created by both PulseAudio and PipeWire's pulse
    // shim. XDG_RUNTIME_DIR (systemd's /run/user/<uid>) is the standard home.
    // We share this env with the child, so the probe reflects what conn/freerdp
    // will actually see at connect time.
    match std::env::var("XDG_RUNTIME_DIR") {
        Ok(dir) if !dir.is_empty() => Path::new(&dir).join("pulse/native").exists(),
        _ => false,
    }
}

// ---- baked-in deployment endpoints (optional, set at BUILD time) ------------
// A fleet build (e.g. an IGEL UMS package) can compile its endpoints in so the
// device ships NO conn.env for them: set DESKTOPARK_RELAY_URL / _MINT_URL /
// _DISCONNECT_URL / _WORKSPACE_ID in the environment of `cargo build`. All are
// NON-SECRET (public URLs + an identifier). Unset => "" => conn.env must supply
// them; an unconfigured relay surfaces "Relay isn't configured" at connect time
// (never a silent fallback to someone else's server).
// The ONLY secret a relay-capable device needs is the scoped, revocable
// DESKTOPARK_DEVICE_TOKEN — provisioned per-device via UMS, never baked here.
// Relay WSS = the DMZ raw byte-pump. Path `/rdp-tunnel` is what dmz-relay routes
// the native-RDP pump to (main.go mux.HandleFunc("/rdp-tunnel", …) + nginx
// `location /rdp-tunnel`); a bare host would hit nginx `location /` instead.
/// FALLBACK relay WSS URL. The mint response now carries the relay the SERVER
/// picked for this session (`tunnelUrl`) and that wins — so a workspace with
/// several relay endpoints, or one that moves, needs no repackage. This constant
/// only covers a server too old to return the field.
const DEFAULT_RELAY_URL: &str = baked(option_env!("DESKTOPARK_RELAY_URL"));
// Mint endpoint = the control-plane HTTPS API the device POSTs to (with its API
// key) to get a 60s relay token. We REUSE the exact endpoint desktop-windows uses
// (`/api/tunnel/connect`) rather than a new device route — request/response shape
// already matches (`{host,port}` + X-Workspace-Id -> `{token}`), so the server
// ideally needs no new code, only a long-lived workspace-scoped bearer as the
// shared key. Auth is by that bearer instead of a user sign-in.
// e.g. https://desktopark.corp.example.com/api/tunnel/connect
const DEFAULT_MINT_URL: &str = baked(option_env!("DESKTOPARK_MINT_URL"));
// Session-release endpoint — the SAME `/api/tunnel/disconnect` desktop-windows
// calls. The mint call reserves a server-side session row (a concurrency slot
// against the target); without this call a failed or finished session holds that
// slot until the server-side timeout, and the webapp keeps showing the desktop as
// occupied. Derived from MINT_URL when that's overridden (see
// derive_disconnect_url), so a dev pointing at localhost gets both halves.
const DEFAULT_DISCONNECT_URL: &str = baked(option_env!("DESKTOPARK_DISCONNECT_URL"));
// Workspace the device's API key is scoped to — sent as X-Workspace-Id on the
// mint call and MANDATORY (the server rejects a missing/unknown/unauthorized
// workspace with a generic error, so probes can't enumerate). NON-SECRET (an
// identifier). Optionally baked at build time; override via conn.env WORKSPACE_ID.
const DEFAULT_WORKSPACE_ID: &str = baked(option_env!("DESKTOPARK_WORKSPACE_ID"));

/// Build-time endpoint or "" when the build didn't set one.
const fn baked(v: Option<&'static str>) -> &'static str {
    match v {
        Some(v) => v,
        None => "",
    }
}

// ---- static deployment config (read from conn.env, never shown) -------------
#[derive(Clone)]
pub(crate) struct Deploy {
    pub(crate) relay_url: String,
    /// DEV-ONLY on-device self-mint secret. Present only when a dev conn.env
    /// carries TUNNEL_HMAC_SECRET; a UMS/prod device never has this. When set,
    /// the connector self-signs the relay token (DESKTOPARK_DEV_SELF_MINT path).
    pub(crate) hmac_secret: String,
    /// Server mint endpoint (POST here with the device token to get a short-lived
    /// relay token). Non-secret URL. Empty => server-mint unavailable.
    pub(crate) mint_url: String,
    /// Session-release endpoint (POST `{sessionId}` when a session ends) so the
    /// server frees the concurrency slot instead of waiting out its timeout.
    /// Non-secret URL; defaults to the mint URL's sibling.
    pub(crate) disconnect_url: String,
    /// Scoped, revocable per-device bearer token (a static API key). The ONLY
    /// secret a relay-capable UMS device holds; authorizes the mint call, cannot
    /// forge tokens itself. Identity of WHO uses the desktop comes from the Windows
    /// RDP username, not this key.
    pub(crate) device_token: String,
    /// Workspace the API key is scoped to. Sent as X-Workspace-Id on the mint call
    /// and REQUIRED — no workspace => no relay. Non-secret identifier.
    pub(crate) workspace_id: String,
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) default_user: String,
}

/// Manual Default so an ABSENT conn.env (the direct-LAN build has none) still
/// yields a usable RDP port. A derived Default would zero it, and the launcher
/// would then dial host:0 — which never connects. Mirrors parse_conn_env's
/// RDP_PORT fallback so both paths agree on 3389.
pub(crate) const DEFAULT_RDP_PORT: u16 = 3389;
impl Default for Deploy {
    fn default() -> Self {
        Self {
            // No conn.env (direct-LAN build): fall back to the build-time endpoints
            // (empty unless the build set them) so a fleet build still knows where
            // to mint/tunnel.
            relay_url: DEFAULT_RELAY_URL.to_string(),
            hmac_secret: String::new(),
            mint_url: DEFAULT_MINT_URL.to_string(),
            disconnect_url: DEFAULT_DISCONNECT_URL.to_string(),
            device_token: String::new(),
            workspace_id: DEFAULT_WORKSPACE_ID.to_string(),
            host: String::new(),
            port: DEFAULT_RDP_PORT,
            default_user: String::new(),
        }
    }
}

/// Locate conn.env: current dir first (device: the rw partition; dev: run from
/// desktop-linux/), then /wfs/desktopark/conn.env, then next to the binary, then
/// two dirs up (dev: target/debug/ -> crate root). The first READABLE one wins.
pub(crate) fn find_conn_env() -> Option<PathBuf> {
    // $PWD first — the session starter cd's to the app's rw partition, so this
    // is the UMS-managed config on a device (and the dev tree's file locally).
    let mut candidates: Vec<PathBuf> = vec![PathBuf::from("conn.env")];
    // Then /wfs, READ IN PLACE rather than copied.
    //
    // The starter used to cp /wfs -> rw before launching, which failed silently
    // whenever the session user couldn't read the source or write the
    // destination (that partition's contents are created by root). Reading it
    // directly removes the copy, its permissions, and the whole class of
    // "delivered but invisible" bugs — /wfs survives app reinstalls, so this is
    // also the path that keeps a token across upgrades.
    candidates.push(PathBuf::from("/wfs/desktopark/conn.env"));
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("conn.env"));
            candidates.push(dir.join("../../conn.env"));
        }
    }
    // `exists()` is not enough: an unreadable file exists and then yields an
    // empty config, which looks identical to a missing token. Require a
    // successful read, and let the next candidate win otherwise.
    candidates.into_iter().find(|p| std::fs::read_to_string(p).is_ok())
}

/// The `/api/tunnel/disconnect` sibling of a mint URL. Only the trailing
/// `/connect` is swapped, so a dev `http://localhost:3016/api/tunnel/connect`
/// yields the matching local release endpoint. Anything with an unexpected shape
/// falls back to the build-time URL (empty if unset) rather than guessing.
fn derive_disconnect_url(mint_url: &str) -> String {
    match mint_url.trim_end_matches('/').strip_suffix("/connect") {
        Some(base) => format!("{base}/disconnect"),
        None => DEFAULT_DISCONNECT_URL.to_string(),
    }
}

/// Warn when a conn.env holding a secret is readable beyond its owner.
///
/// DESKTOPARK_DEVICE_TOKEN is scoped and revocable, but it authorizes the mint
/// call — anyone who can read it can request relay tokens as this device. There
/// is no keychain on IGEL to hide it in, so file mode IS the protection: the
/// session starter chmods it 0600 on every launch and this is the tripwire for
/// when that hasn't happened (dev boxes, hand-copied configs, a UMS push that
/// reset the mode). Warn rather than refuse — a device that won't connect is a
/// worse outcome than one that connects loudly.
/// The file's permission bits if it is readable beyond its owner, else None.
/// Split out from the warning so the rule can be unit-tested without capturing
/// stderr (the launcher is a GUI binary — its config parse never runs headless).
#[cfg(unix)]
fn permissive_mode(path: &Path) -> Option<u32> {
    use std::os::unix::fs::PermissionsExt;
    let md = std::fs::metadata(path).ok()?;
    let mode = md.permissions().mode();
    (mode & 0o077 != 0).then_some(mode & 0o7777)
}

#[cfg(not(unix))]
fn permissive_mode(_path: &Path) -> Option<u32> {
    None
}

fn warn_if_permissive(path: &Path, has_secret: bool) {
    if !has_secret {
        return;
    }
    if let Some(mode) = permissive_mode(path) {
        eprintln!(
            "[launcher] WARNING: {} is mode {mode:04o} but holds a device secret — \
             should be 0600 (group/other can read the token)",
            path.display()
        );
    }
}

pub(crate) fn parse_conn_env(path: &Path) -> Deploy {
    let mut map: HashMap<String, String> = HashMap::new();
    if let Ok(s) = std::fs::read_to_string(path) {
        for line in s.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let line = line.strip_prefix("export ").unwrap_or(line);
            if let Some((k, v)) = line.split_once('=') {
                let mut v = v.trim().to_string();
                if v.len() >= 2
                    && ((v.starts_with('"') && v.ends_with('"'))
                        || (v.starts_with('\'') && v.ends_with('\'')))
                {
                    v = v[1..v.len() - 1].to_string();
                }
                map.insert(k.trim().to_string(), v);
            }
        }
    }
    // conn.env value if present, else the build-time constant (empty unless the
    // build set it). A blank line in conn.env doesn't wipe
    // the constant.
    let or_default = |m: &mut HashMap<String, String>, k: &str, dflt: &str| {
        m.remove(k).filter(|v| !v.is_empty()).unwrap_or_else(|| dflt.to_string())
    };
    let mint_url = or_default(&mut map, "MINT_URL", DEFAULT_MINT_URL);
    let hmac_secret = map.remove("TUNNEL_HMAC_SECRET").unwrap_or_default();
    let device_token = map.remove("DESKTOPARK_DEVICE_TOKEN").unwrap_or_default();
    warn_if_permissive(path, !device_token.is_empty() || !hmac_secret.is_empty());
    Deploy {
        relay_url: or_default(&mut map, "RELAY_URL", DEFAULT_RELAY_URL),
        hmac_secret,
        // Explicit DISCONNECT_URL wins; otherwise follow whatever MINT_URL is, so
        // overriding one endpoint for dev doesn't leave the other pointing at prod.
        disconnect_url: or_default(&mut map, "DISCONNECT_URL", &derive_disconnect_url(&mint_url)),
        mint_url,
        device_token,
        workspace_id: or_default(&mut map, "WORKSPACE_ID", DEFAULT_WORKSPACE_ID),
        host: map.remove("RDP_HOST").unwrap_or_default(),
        port: map
            .remove("RDP_PORT")
            .and_then(|p| p.parse().ok())
            .unwrap_or(DEFAULT_RDP_PORT),
        default_user: map.remove("RDP_USER").unwrap_or_default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The release endpoint follows an overridden MINT_URL (so a dev pointed at
    /// localhost doesn't release against prod), and refuses to guess otherwise.
    #[test]
    fn disconnect_url_follows_mint_url() {
        assert_eq!(
            derive_disconnect_url("http://localhost:3016/api/tunnel/connect"),
            "http://localhost:3016/api/tunnel/disconnect"
        );
        assert_eq!(
            derive_disconnect_url(DEFAULT_MINT_URL),
            DEFAULT_DISCONNECT_URL
        );
        // Unexpected shape -> baked-in default, not a mangled URL.
        assert_eq!(
            derive_disconnect_url("https://example.test/mint"),
            DEFAULT_DISCONNECT_URL
        );
    }

    /// conn.env holds DESKTOPARK_DEVICE_TOKEN with no keychain to hide it in, so
    /// the mode check is the only thing standing between the token and any other
    /// account on the box. 0600 must be silent; anything group/other-readable
    /// must be flagged.
    #[cfg(unix)]
    #[test]
    fn permissive_mode_flags_group_and_other_readable() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("da-perm-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("tmp dir");
        let p = dir.join("conn.env");
        std::fs::write(&p, "export DESKTOPARK_DEVICE_TOKEN=\"x\"\n").expect("write");

        for (mode, want_flagged) in [
            (0o600, false), // owner-only — the target state
            (0o400, false),
            (0o640, true), // group can read the token
            (0o604, true), // other can read the token
            (0o644, true), // the common accidental mode
            (0o666, true),
        ] {
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(mode)).expect("chmod");
            let got = permissive_mode(&p);
            assert_eq!(
                got.is_some(),
                want_flagged,
                "mode {mode:04o} should {} be flagged, got {got:?}",
                if want_flagged { "" } else { "NOT" }
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An absent conn.env must still yield the build-time endpoints (empty when
    /// the build set none) and the default RDP port.
    #[test]
    fn default_deploy_has_release_endpoint() {
        let d = Deploy::default();
        assert_eq!(d.disconnect_url, DEFAULT_DISCONNECT_URL);
        assert_eq!(d.port, DEFAULT_RDP_PORT);
    }
}
