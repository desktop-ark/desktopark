// Web control-plane auth.
//
// Flow: open_auth_window() opens a popup pointed at web `/auth/signin?callbackUrl=
// /desktop-callback`. The user completes Microsoft Entra OAuth (+ MFA) in the popup;
// the web `/desktop-callback` page mints a desktop bearer token and writes it into
// the popup's URL hash (`#DESKTOPARK_AUTH:<url-encoded json>`). check_auth_window()
// polls that hash, persists the token + user (OS keychain, see api.rs), and closes the popup.
use serde::Serialize;
use tauri::AppHandle;
#[cfg(not(target_os = "android"))]
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_store::StoreExt;
use url::Url;

use crate::api::{clear_desktop_token, read_api_url, read_desktop_token, write_desktop_token};

pub(crate) const STORE_FILENAME: &str = "auth_store.json";
pub(crate) const KEY_API_URL: &str = "api_url";
pub(crate) const KEY_USER_DATA: &str = "user_data";

#[derive(Debug, Serialize, Clone)]
pub struct AuthUser {
    pub name: Option<String>,
    pub email: Option<String>,
    pub image: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SessionResult {
    pub authenticated: bool,
    pub user: Option<AuthUser>,
    /// True if the auth window no longer exists (user closed it).
    pub closed: bool,
}

fn empty_result() -> SessionResult {
    SessionResult {
        authenticated: false,
        user: None,
        closed: false,
    }
}

/// Loopback hosts where plain http is still acceptable. `host_str()` serializes
/// IPv6 with brackets, so both forms are matched.
fn is_loopback_host(host: Option<&str>) -> bool {
    matches!(
        host,
        Some("localhost") | Some("127.0.0.1") | Some("::1") | Some("[::1]")
    )
}

/// Validate a control-plane URL.
///
/// This URL drives the OAuth popup whose callback hands back a ~30-day bearer
/// token, so it MUST be https — over plain http that token crosses the network in
/// the clear, and anything able to write the store could previously point the
/// whole sign-in flow at an attacker's http endpoint. The one exception is a
/// loopback dev server (`http://localhost:3016`), where the traffic never leaves
/// the machine.
pub(crate) fn validate_api_url(url: &str) -> Result<(), String> {
    if url.len() > crate::API_URL_MAX_LEN {
        return Err("The server URL is too long.".into());
    }
    let parsed = Url::parse(url).map_err(|e| format!("Invalid URL: {e}"))?;
    // A user:password@ part is never needed here and is a classic way to make a
    // look-alike address (https://our-server@evil.example) — refuse it outright.
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("The server URL must not contain a username or password.".into());
    }
    match parsed.scheme() {
        "https" => Ok(()),
        "http" if is_loopback_host(parsed.host_str()) => Ok(()),
        "http" => Err("The server URL must use https (plain http is only allowed for localhost).".into()),
        _ => Err("URL must use http or https".into()),
    }
}

/// Open a popup window pointing at the DesktopArk sign-in page. Desktop only —
/// Android signs in through the system browser (auth_native.rs).
#[cfg(not(target_os = "android"))]
/// The popup is told (via callbackUrl) to land on /desktop-callback after OAuth,
/// where a small page mints the desktop bearer token and posts it back via
/// `window.location.hash`.
#[tauri::command]
pub async fn open_auth_window(app: AppHandle, api_url: String) -> Result<String, String> {
    validate_api_url(&api_url)?;

    // Persist the API URL for later use by api_request and logout.
    let store = app.store(STORE_FILENAME).map_err(|e| format!("Store error: {e}"))?;
    store.set(KEY_API_URL, serde_json::Value::String(api_url.clone()));

    // Point the popup at /auth/signin?callbackUrl=/desktop-callback so NextAuth
    // routes the post-OAuth redirect to our payload-passing page.
    let sign_in_url = format!(
        "{}/auth/signin?callbackUrl=%2Fdesktop-callback",
        api_url.trim_end_matches('/')
    );

    // Close any leftover auth window first.
    if let Some(existing) = app.get_webview_window("auth") {
        let _ = existing.close();
    }

    let _auth_window = WebviewWindowBuilder::new(
        &app,
        "auth",
        WebviewUrl::External(sign_in_url.parse().map_err(|e| format!("Bad URL: {e}"))?),
    )
    .title("Sign in to DesktopArk")
    .inner_size(500.0, 700.0)
    .center()
    .build()
    .map_err(|e| format!("Failed to create auth window: {e}"))?;

    println!("[API CALL] {} Auth window opened", chrono_now());
    Ok("Auth window opened".into())
}

#[cfg(not(target_os = "android"))]
/// Poll the auth popup. Single-phase: just look for our payload in the URL hash.
///
/// The /desktop-callback page (running inside the popup) writes a JSON payload
/// containing the minted token + session into `window.location.hash`. We read
/// that here, persist the token, and close the popup.
///
/// Returns:
///  - `authenticated: true, user: Some(...)` once the payload is parsed
///  - `closed: true` if the user closed the popup before completing
///  - `Err(...)` if the callback page reported a failure (e.g. token mint failed)
#[tauri::command]
pub async fn check_auth_window(app: AppHandle) -> Result<SessionResult, String> {
    let auth_window = match app.get_webview_window("auth") {
        Some(w) => w,
        None => {
            return Ok(SessionResult {
                authenticated: false,
                user: None,
                closed: true,
            });
        }
    };

    let current_url = match auth_window.url() {
        Ok(u) => u,
        Err(e) => {
            // Transient: the popup is mid-navigation/closing and its webview isn't
            // readable this tick. NOT a sign-in failure — keep polling silently
            // (never surface the raw "failed to receive message from webview").
            eprintln!("[desktop-windows] auth poll: webview URL not readable yet: {e}");
            return Ok(empty_result());
        }
    };
    let url_str = current_url.as_str();

    // Look for the payload our /desktop-callback page set in the URL hash.
    let Some(hash_data) = url_str.split("#DESKTOPARK_AUTH:").nth(1) else {
        // Not ready yet — keep polling.
        return Ok(empty_result());
    };

    let decoded = match urlencoding::decode(hash_data) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("[desktop-windows] auth callback decode error: {e}");
            let _ = auth_window.close();
            return Err("Sign-in failed. Please try again.".into());
        }
    };
    let payload: serde_json::Value = match serde_json::from_str(&decoded) {
        Ok(p) => p,
        Err(e) => {
            eprintln!("[desktop-windows] auth callback JSON parse error: {e}");
            let _ = auth_window.close();
            return Err("Sign-in failed. Please try again.".into());
        }
    };

    // Check for errors reported by the callback page first.
    let token = payload.get("token").and_then(|v| v.as_str());
    let token_error = payload.get("error").and_then(|v| v.as_str());

    if token.is_none() {
        let err_msg = token_error.unwrap_or("unknown error");
        println!("[API CALL] {} Sign-in failed: {err_msg}", chrono_now());
        let _ = auth_window.close();
        return Err("Sign-in failed. Please try again.".into());
    }

    // Extract user info from the session payload.
    let session = payload.get("session");
    let user_obj = match session.and_then(|s| s.get("user")) {
        Some(u) => u,
        None => {
            println!(
                "[API CALL] {} Session payload missing user object",
                chrono_now()
            );
            let _ = auth_window.close();
            return Err("Sign-in failed. Please try again.".into());
        }
    };

    let user = AuthUser {
        name: user_obj.get("name").and_then(|v| v.as_str()).map(String::from),
        email: user_obj.get("email").and_then(|v| v.as_str()).map(String::from),
        image: user_obj.get("image").and_then(|v| v.as_str()).map(String::from),
    };

    // Persist token + user data.
    write_desktop_token(&app, token.unwrap())?;

    let store = app
        .store(STORE_FILENAME)
        .map_err(|e| format!("Store error: {e}"))?;
    if let Ok(user_json) = serde_json::to_value(&user) {
        store.set(KEY_USER_DATA, user_json);
    }

    println!(
        "[API CALL] {} Token + session stored for user: {}",
        chrono_now(),
        user.email.as_deref().unwrap_or("unknown")
    );

    let _ = auth_window.close();

    Ok(SessionResult {
        authenticated: true,
        user: Some(user),
        closed: false,
    })
}

/// Check if we have a stored desktop token + user data.
/// Token-based: presence of a stored token means authenticated until proven otherwise.
/// (Server-side validity is enforced on the next API call.)
#[tauri::command]
pub async fn check_session(app: AppHandle) -> Result<SessionResult, String> {
    let token = read_desktop_token(&app)?;
    if token.is_empty() {
        return Ok(empty_result());
    }

    let store = app
        .store(STORE_FILENAME)
        .map_err(|e| format!("Store error: {e}"))?;

    if let Some(user_val) = store.get(KEY_USER_DATA) {
        let user = AuthUser {
            name: user_val.get("name").and_then(|v| v.as_str()).map(String::from),
            email: user_val.get("email").and_then(|v| v.as_str()).map(String::from),
            image: user_val.get("image").and_then(|v| v.as_str()).map(String::from),
        };

        // Local token-presence check only — no network/DB call, so nothing to log
        // (was spamming "[API CALL] Session valid" + the user's email every 5 min).
        // Server-side validity is enforced lazily on the next real API call.
        return Ok(SessionResult {
            authenticated: true,
            user: Some(user),
            closed: false,
        });
    }

    println!(
        "[API CALL] {} Token present but no user data — clearing",
        chrono_now()
    );
    clear_desktop_token(&app)?;
    Ok(empty_result())
}

/// Get the stored API URL.
#[tauri::command]
pub async fn get_api_url(app: AppHandle) -> Result<String, String> {
    read_api_url(&app)
}

/// Set the API URL.
#[tauri::command]
pub async fn set_api_url(app: AppHandle, url: String) -> Result<(), String> {
    validate_api_url(&url)?;

    let store = app.store(STORE_FILENAME).map_err(|e| format!("Store error: {e}"))?;
    store.set(KEY_API_URL, serde_json::Value::String(url));
    Ok(())
}

/// Logout — revoke server-side token, then clear local stored data.
#[tauri::command]
pub async fn logout(app: AppHandle) -> Result<(), String> {
    // Best-effort: revoke the token server-side before clearing locally.
    let token = read_desktop_token(&app).unwrap_or_default();
    let api_url = read_api_url(&app).unwrap_or_default();

    if !token.is_empty() && !api_url.is_empty() {
        let url = format!(
            "{}/api/auth/desktop-token",
            api_url.trim_end_matches('/')
        );
        let client = reqwest::Client::new();
        match client
            .delete(&url)
            .header("Authorization", format!("Bearer {token}"))
            .send()
            .await
        {
            Ok(resp) => println!(
                "[API CALL] {} Token revoke status: {}",
                chrono_now(),
                resp.status()
            ),
            Err(e) => println!(
                "[API CALL] {} Token revoke failed (non-fatal): {e}",
                chrono_now()
            ),
        }
    }

    // Clear local data regardless of server revoke result.
    let store = app.store(STORE_FILENAME).map_err(|e| format!("Store error: {e}"))?;
    store.delete(KEY_USER_DATA);
    clear_desktop_token(&app)?;

    println!("[API CALL] {} User logged out", chrono_now());
    Ok(())
}

pub(crate) fn chrono_now() -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    format!("{}", now.as_secs())
}
