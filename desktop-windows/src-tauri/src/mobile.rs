// ============================================================================
// Android session + secret bridge — the Android twin of session_desktop.rs.
//
// Same command names/arguments as the desktop launcher, so the React UI is
// untouched. Instead of spawning sdl-freerdp we hand the target to ArkPlugin.kt,
// which starts aFreeRDP's SessionActivity in-process. The relay tunnel is the
// same tunnel.rs loopback bridge: the engine dials 127.0.0.1:<port>.
//
// RDP credentials still never reach the server; on Android they cross exactly
// one boundary — Rust -> Kotlin, in-process — and are held in memory only until
// the session activity consumes them.
// ============================================================================

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
use tauri::{AppHandle, Manager, Runtime, Wry};

use crate::{
    has_control_chars, is_valid_host, tunnel, Prefs, RDP_HOST_MAX_LEN, RDP_PASSWORD_MAX_LEN,
    RDP_USERNAME_MAX_LEN,
};

/// Package + class of the Kotlin plugin (gen/android/app/.../ArkPlugin.kt).
const PLUGIN_PACKAGE: &str = "com.desktopark.client";
const PLUGIN_CLASS: &str = "ArkPlugin";
/// Session window title (mirrors /t:DesktopArk on desktop).
const SESSION_TITLE: &str = "DesktopArk";

pub struct ArkMobile<R: Runtime>(PluginHandle<R>);

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("ark")
        .setup(|app, api| {
            let handle = api.register_android_plugin(PLUGIN_PACKAGE, PLUGIN_CLASS)?;
            app.manage(ArkMobile(handle));
            Ok(())
        })
        .build()
}

/// rustls needs exactly one process-wide crypto provider; pin ring so reqwest
/// and tokio-tungstenite agree (and nothing tries to pull in aws-lc-rs).
pub fn install_tls_provider() {
    // Err only means a provider is already installed — fine either way.
    let _ = rustls::crypto::ring::default_provider().install_default();
}

/// Call a Kotlin @Command. The real error is logged; callers get `generic`.
fn call<T: DeserializeOwned>(
    app: &AppHandle,
    command: &str,
    payload: impl Serialize,
    generic: &str,
) -> Result<T, String> {
    let ark = app.state::<ArkMobile<Wry>>();
    ark.0.run_mobile_plugin::<T>(command, payload).map_err(|e| {
        eprintln!("[android] plugin {command} failed: {e}");
        generic.to_string()
    })
}

// ---- Keystore-backed secret store (ArkPlugin.secretGet/Set/Delete) ----------

#[derive(Serialize)]
struct SecretArgs<'a> {
    key: &'a str,
    value: Option<&'a str>,
}

#[derive(Deserialize)]
struct SecretValue {
    value: Option<String>,
}

#[derive(Deserialize)]
struct Ack {}

const SECRET_ERR: &str = "Secure storage unavailable.";

pub fn secret_get(app: &AppHandle, key: &str) -> Result<String, String> {
    let v: SecretValue = call(app, "secretGet", SecretArgs { key, value: None }, SECRET_ERR)?;
    Ok(v.value.unwrap_or_default())
}

pub fn secret_set(app: &AppHandle, key: &str, value: &str) -> Result<(), String> {
    let _: Ack = call(app, "secretSet", SecretArgs { key, value: Some(value) }, SECRET_ERR)?;
    Ok(())
}

pub fn secret_delete(app: &AppHandle, key: &str) -> Result<(), String> {
    let _: Ack = call(app, "secretDelete", SecretArgs { key, value: None }, SECRET_ERR)?;
    Ok(())
}

// ---- session launch ---------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionArgs<'a> {
    host: &'a str,
    port: u16,
    /// DOMAIN\user for domain pools (FreeRDP splits it, same as /u: on desktop);
    /// bare user for workgroup pools, see `engine_username`.
    username: &'a str,
    password: &'a str,
    title: &'a str,
    /// "h264" | "rfx" | "progressive" | "bitmap" — validated in Kotlin too.
    codec: &'a str,
    /// "speed" | "quality"
    perf: &'a str,
    /// "relay" | "direct" — for the session log line only.
    transport: &'a str,
}

#[derive(Deserialize)]
struct Active {
    active: bool,
}

const LAUNCH_ERR: &str = "Couldn't start the remote desktop session.";

/// Same re-validation as the desktop launcher — the UI's checks are UX only.
fn validate_creds(username: &str, password: &str) -> Result<String, String> {
    let user = username.trim().to_string();
    if user.is_empty() || user.len() > RDP_USERNAME_MAX_LEN || has_control_chars(&user) {
        return Err("Invalid username.".into());
    }
    if password.is_empty() || password.len() > RDP_PASSWORD_MAX_LEN || has_control_chars(password) {
        return Err("Invalid password.".into());
    }
    Ok(user)
}

/// The UI qualifies workgroup (local-account) logins as `.\user`. On Windows that
/// goes to the OS's native SSPI, which knows `.` means "this machine". On Android
/// the engine uses WinPR's own NTLM, which sends `.` literally as the domain and
/// folds it into the NTLMv2 hash, so the desktop rejects a correct password
/// (ERRCONNECT_LOGON_FAILURE). An EMPTY domain is what local-account NTLM expects,
/// so strip the `.\` prefix here; real `DOMAIN\user` / `user@domain` pass through.
fn engine_username(user: &str) -> &str {
    user.strip_prefix(".\\").filter(|u| !u.is_empty()).unwrap_or(user)
}

fn start_session(
    app: &AppHandle,
    host: &str,
    port: u16,
    user: &str,
    password: &str,
    prefs: &Prefs,
    transport: &str,
) -> Result<(), String> {
    let args = SessionArgs {
        host,
        port,
        username: engine_username(user),
        password,
        title: SESSION_TITLE,
        codec: &prefs.codec,
        perf: &prefs.perf,
        transport,
    };
    let _: Ack = call(app, "startSession", args, LAUNCH_ERR)?;
    Ok(())
}

/// Dial an on-LAN host directly (no relay). Mirrors session_desktop::connect_direct.
#[tauri::command]
pub async fn connect_direct(
    app: AppHandle,
    host: String,
    port: u16,
    username: String,
    password: String,
    prefs: Prefs,
) -> Result<(), String> {
    let user = validate_creds(&username, &password)?;
    let host = host.trim().to_string();
    if host.is_empty() || host.len() > RDP_HOST_MAX_LEN || !is_valid_host(&host) {
        return Err("Invalid host.".into());
    }
    if port == 0 {
        return Err("Invalid port.".into());
    }
    eprintln!("[android] connect_direct: user={user} target={host}:{port} (no relay)");
    start_session(&app, &host, port, &user, &password, &prefs, "direct")
}

/// Server-minted relay tunnel. Mirrors session_desktop::connect_tunnel: bind the
/// loopback, start the WSS bridge, point the engine at 127.0.0.1:<port>.
#[tauri::command]
pub async fn connect_tunnel(
    app: AppHandle,
    tunnel_url: String,
    token: String,
    username: String,
    password: String,
    prefs: Prefs,
) -> Result<(), String> {
    let user = validate_creds(&username, &password)?;
    if tunnel_url.trim().is_empty() || token.trim().is_empty() {
        return Err("Missing tunnel authorization.".into());
    }
    let ws_url = tunnel::build_ws_url(tunnel_url.trim(), token.trim());
    let (listener, local_port) = tunnel::bind_local().await?;
    eprintln!("[android] connect_tunnel: user={user} via server relay; loopback 127.0.0.1:{local_port}");

    tokio::spawn(tunnel::accept_and_bridge(listener, ws_url));
    start_session(&app, "127.0.0.1", local_port, &user, &password, &prefs, "relay")
}

/// End every running session (the bridge task then ends with the socket).
#[tauri::command]
pub fn disconnect(app: AppHandle) -> Result<(), String> {
    let _: Ack = call(&app, "endSessions", (), "Couldn't end the session.")?;
    Ok(())
}

/// True while a session is starting or running (polled by App.tsx).
#[tauri::command]
pub fn is_connected(app: AppHandle) -> bool {
    call::<Active>(&app, "sessionActive", (), "")
        .map(|a| a.active)
        .unwrap_or(false)
}
