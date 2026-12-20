// ============================================================================
// DesktopArk Windows client — Tauri backend.
//
// The React launcher collects Username + Password + a few display/codec toggles.
// Sessions open one of two ways, NEITHER of which holds a relay secret on the
// client:
//   - connect_tunnel: the web control plane authenticates the user, enforces
//     entitlement/target policy, and mints a short-lived token; we open the DMZ
//     WSS tunnel to the server-provided relay URL and launch sdl-freerdp at a
//     local loopback port.
//   - connect_direct: dial an on-LAN host:port straight (no relay, no token).
// RDP credentials stay local — never sent to the server.
// ============================================================================

mod tunnel;
mod api;
mod auth;
#[cfg(not(target_os = "android"))]
mod logging;
#[cfg(not(target_os = "android"))]
mod openh264;
mod probe;

#[cfg(not(target_os = "android"))]
mod session_desktop;
#[cfg(not(target_os = "android"))]
use session_desktop as session;
#[cfg(target_os = "android")]
mod mobile;
#[cfg(target_os = "android")]
mod auth_native;
#[cfg(target_os = "android")]
use mobile as session;

use serde::Deserialize;

// ---- input limits (mirror src/lib/config.ts; re-checked here server-side) ----
pub(crate) const RDP_USERNAME_MAX_LEN: usize = 255;
pub(crate) const RDP_PASSWORD_MAX_LEN: usize = 256;
pub(crate) const RDP_HOST_MAX_LEN: usize = 255;
/// Control-plane (server) URL typed on the sign-in screen.
pub(crate) const API_URL_MAX_LEN: usize = 2048;

// ---- user toggles from the form (camelCase over the IPC boundary) -----------
fn default_network() -> String {
    "lan".to_string()
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Prefs {
    pub(crate) codec: String,
    pub(crate) perf: String,
    pub(crate) fullscreen: bool,
    /// Span the session across ALL local monitors (FreeRDP /multimon). Mutually
    /// exclusive with dynamic/smart sizing — see build_rdp_args. `#[serde(default)]`
    /// so prefs saved before this toggle existed load as single-monitor.
    #[serde(default)]
    pub(crate) multimon: bool,
    /// "dynamic" | "smart" | "off" — mutually-exclusive display sizing strategy.
    #[serde(default)]
    pub(crate) sizing: String,
    /// "auto" | "1280x720" | "1920x1080" | "2560x1440" | "3840x2160" — WINDOWED
    /// remote-desktop resolution. Ignored under fullscreen/multimon. Empty
    /// (old prefs) is treated as "auto". Resolved to a concrete WxH via
    /// resolve_resolution, then validated against a fixed set in that fn.
    #[serde(default)]
    pub(crate) resolution: String,
    /// "broadband-low" | "broadband-high" | "wan" | "lan" — RDP connection type
    /// (bitrate budget + perf baseline). Defaults to lan when absent (old prefs).
    #[serde(default = "default_network")]
    pub(crate) network: String,
    /// Show the perf HUD (green metrics strip, top-left of the session). Toggled
    /// from the UI instead of a manual DESKTOPARK_PERF_HUD env var. Defaults on
    /// during the tuning phase.
    #[serde(default = "default_true")]
    pub(crate) show_metrics: bool,
    /// Use Cisco's OpenH264 (downloaded from Cisco at runtime — see openh264.rs).
    /// Cisco's binary license requires the user be able to turn it off and on;
    /// the UI toggle sits next to Cisco's attribution. Typed `bool`, so serde
    /// rejects any non-boolean value; absent (old prefs) = on.
    #[serde(default = "default_true")]
    pub(crate) openh264: bool,
}


pub(crate) fn has_control_chars(s: &str) -> bool {
    s.chars().any(|c| c.is_control())
}

/// Allow only hostname/IP-safe characters (alnum, dot, hyphen, colon for IPv6).
/// Mirrors the frontend HOST_REGEX; re-checked here so the client isn't trusted.
/// A literal dotted-quad IPv4 — hostnames are NOT accepted.
///
/// The relay's minter takes private IPv4 only (a resolvable name could point at
/// a public address and defeat that guard), so accepting names here would only
/// push the failure to the server with a worse message. Direct mode follows the
/// same rule so both paths take one target format. Mirrors the frontend
/// IPV4_REGEX; re-checked here so the client isn't trusted.
pub(crate) fn is_valid_host(s: &str) -> bool {
    let mut parts = 0;
    for p in s.split('.') {
        parts += 1;
        // 1-3 digits, no leading zero (blocks octal-looking octets).
        if p.is_empty() || p.len() > 3 || !p.bytes().all(|c| c.is_ascii_digit()) {
            return false;
        }
        if p.len() > 1 && p.starts_with('0') {
            return false;
        }
        if p.parse::<u16>().map(|n| n > 255).unwrap_or(true) {
            return false;
        }
    }
    parts == 4
}


#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_store::Builder::default().build());

    // Desktop: sdl-freerdp child process + its on-disk session logs.
    #[cfg(not(target_os = "android"))]
    let builder = builder
        .manage(session_desktop::ConnState::default())
        .setup(|_app| {
            // Bound what sessions leave on the endpoint's disk: drop stale/oversized
            // leftovers now, then keep the live files under their cap. See logging.rs.
            logging::sweep_log_dir();
            tauri::async_runtime::spawn(logging::watchdog());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            session::connect_direct,
            session::connect_tunnel,
            session::disconnect,
            session::is_connected,
            probe::probe_rdp_identity,
            // Web control-plane auth
            auth::open_auth_window,
            auth::check_auth_window,
            auth::check_session,
            auth::get_api_url,
            auth::set_api_url,
            auth::logout,
            api::api_request
        ]);

    // Android: aFreeRDP in-process via ArkPlugin.kt, Keystore token store, and
    // sign-in through the system browser + desktopark:// deep link (PKCE).
    #[cfg(target_os = "android")]
    let builder = builder
        .plugin(tauri_plugin_deep_link::init())
        .plugin(mobile::init())
        .manage(auth_native::PendingSignIn::default())
        .setup(|app| {
            mobile::install_tls_provider();
            auth_native::listen_for_callback(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            session::connect_direct,
            session::connect_tunnel,
            session::disconnect,
            session::is_connected,
            probe::probe_rdp_identity,
            auth_native::begin_native_sign_in,
            auth::check_session,
            auth::get_api_url,
            auth::set_api_url,
            auth::logout,
            api::api_request
        ]);

    builder
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
