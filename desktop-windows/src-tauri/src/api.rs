#[cfg(not(target_os = "android"))]
use keyring::Entry;
use serde::Serialize;
use tauri::AppHandle;
use tauri_plugin_store::StoreExt;

const STORE_FILENAME: &str = "auth_store.json";
const KEY_API_URL: &str = "api_url";
/// Legacy plaintext token key in auth_store.json (pre-keychain). Retained ONLY so
/// we can PURGE any old plaintext token left on disk from before the migration.
const KEY_DESKTOP_TOKEN: &str = "desktop_token";

/// OS keychain (Windows Credential Manager) coordinates for the desktop bearer
/// token. Stable service + account so the same entry is used across launches.
/// On Android the account name is the key in the Keystore-backed store instead.
#[cfg(not(target_os = "android"))]
const KEYRING_SERVICE: &str = "com.desktopark.windowsclient";
const KEYRING_TOKEN_ACCOUNT: &str = "desktop_bearer_token";

#[derive(Debug, Serialize)]
pub struct ApiResponse {
    pub status: u16,
    pub body: String,
}

// ---------------------------------------------------------------------------
// Shared store/keychain helpers — used by both auth.rs and api.rs
//
// The desktop bearer token is a ~30-day credential and is stored in the OS
// keychain (Windows Credential Manager via the `keyring` crate), NOT in the
// plaintext auth_store.json. Only NON-secret data (api_url, user_data) lives in
// the JSON store. Any legacy plaintext token from before this change is purged
// from the store on the next write/clear.
// ---------------------------------------------------------------------------

/// Keychain entry handle for the desktop bearer token.
#[cfg(not(target_os = "android"))]
fn token_entry() -> Result<Entry, String> {
    Entry::new(KEYRING_SERVICE, KEYRING_TOKEN_ACCOUNT)
        .map_err(|e| format!("Keychain unavailable: {e}"))
}

/// Best-effort removal of any pre-migration plaintext token from auth_store.json.
fn purge_legacy_plaintext_token(app: &AppHandle) {
    if let Ok(store) = app.store(STORE_FILENAME) {
        store.delete(KEY_DESKTOP_TOKEN);
    }
}

/// Read the configured API base URL from the store. Returns empty string if unset.
pub fn read_api_url(app: &AppHandle) -> Result<String, String> {
    let store = app
        .store(STORE_FILENAME)
        .map_err(|e| format!("Store error: {e}"))?;
    match store.get(KEY_API_URL) {
        Some(val) => val
            .as_str()
            .map(String::from)
            .ok_or_else(|| "Invalid stored API URL".into()),
        None => Ok(String::new()),
    }
}

/// Read the desktop bearer token from the OS keychain. Empty string if unset.
#[cfg(not(target_os = "android"))]
pub fn read_desktop_token(_app: &AppHandle) -> Result<String, String> {
    match token_entry()?.get_password() {
        Ok(token) => Ok(token),
        Err(keyring::Error::NoEntry) => Ok(String::new()),
        Err(e) => Err(format!("Keychain read error: {e}")),
    }
}

/// Persist the desktop bearer token to the OS keychain; purge any legacy
/// plaintext copy from the JSON store.
#[cfg(not(target_os = "android"))]
pub fn write_desktop_token(app: &AppHandle, token: &str) -> Result<(), String> {
    token_entry()?
        .set_password(token)
        .map_err(|e| format!("Keychain write error: {e}"))?;
    purge_legacy_plaintext_token(app);
    Ok(())
}

/// Delete the desktop bearer token from the OS keychain (missing entry = ok);
/// also purge any legacy plaintext copy.
#[cfg(not(target_os = "android"))]
pub fn clear_desktop_token(app: &AppHandle) -> Result<(), String> {
    match token_entry()?.delete_password() {
        Ok(()) | Err(keyring::Error::NoEntry) => {}
        Err(e) => return Err(format!("Keychain delete error: {e}")),
    }
    purge_legacy_plaintext_token(app);
    Ok(())
}

// Android: same three functions over the Keystore-backed secret store in
// ArkPlugin.kt (AES-GCM key that never leaves the Keystore). Empty = unset.
#[cfg(target_os = "android")]
pub fn read_desktop_token(app: &AppHandle) -> Result<String, String> {
    crate::mobile::secret_get(app, KEYRING_TOKEN_ACCOUNT)
}

#[cfg(target_os = "android")]
pub fn write_desktop_token(app: &AppHandle, token: &str) -> Result<(), String> {
    crate::mobile::secret_set(app, KEYRING_TOKEN_ACCOUNT, token)?;
    purge_legacy_plaintext_token(app);
    Ok(())
}

#[cfg(target_os = "android")]
pub fn clear_desktop_token(app: &AppHandle) -> Result<(), String> {
    crate::mobile::secret_delete(app, KEYRING_TOKEN_ACCOUNT)?;
    purge_legacy_plaintext_token(app);
    Ok(())
}

// ---------------------------------------------------------------------------
// api_request — generic authenticated HTTP call from JS via Rust
// ---------------------------------------------------------------------------

/// Make an authenticated request to the DesktopArk API.
///
/// All requests from the desktop app's React UI route through this command,
/// which adds the stored bearer token and uses reqwest (no CORS, cookie isolation
/// from the webview JS context).
///
/// `method` — HTTP verb (GET, POST, PUT, DELETE, PATCH)
/// `path`   — request path beginning with `/` (e.g. `/api/desktops`)
/// `body`   — pre-serialized JSON body string, or None for GET/DELETE
#[tauri::command]
pub async fn api_request(
    app: AppHandle,
    method: String,
    path: String,
    body: Option<String>,
    workspace_id: Option<String>,
) -> Result<ApiResponse, String> {
    let api_url = read_api_url(&app)?;
    if api_url.is_empty() {
        return Err("API URL not configured".into());
    }

    let token = read_desktop_token(&app)?;
    if token.is_empty() {
        return Err("Not authenticated".into());
    }

    let url = format!("{}{}", api_url.trim_end_matches('/'), path);
    let now = chrono_now();
    println!("[API CALL] {now} {method} {url}");

    let client = reqwest::Client::new();
    let mut req = match method.to_uppercase().as_str() {
        "GET" => client.get(&url),
        "POST" => client.post(&url),
        "PUT" => client.put(&url),
        "DELETE" => client.delete(&url),
        "PATCH" => client.patch(&url),
        other => return Err(format!("Unsupported HTTP method: {other}")),
    };

    req = req
        .header("Authorization", format!("Bearer {token}"))
        .header("Content-Type", "application/json");

    // Active-workspace override (from the client's workspace switcher). The server
    // honors it only if the user is a member of that workspace; otherwise ignored.
    if let Some(ws) = workspace_id {
        let ws = ws.trim();
        if !ws.is_empty() {
            req = req.header("X-Workspace-Id", ws);
        }
    }

    if let Some(body_str) = body {
        req = req.body(body_str);
    }

    let response = req
        .send()
        .await
        .map_err(|e| format!("Network error: {e}"))?;

    let status = response.status().as_u16();
    let body_text = response
        .text()
        .await
        .map_err(|e| format!("Failed to read response body: {e}"))?;

    println!("[API CALL] {now} {method} {url} → {status}");

    Ok(ApiResponse {
        status,
        body: body_text,
    })
}

fn chrono_now() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    format!("{}", now.as_secs())
}
