// ============================================================================
// Android sign-in — PKCE handoff via the system browser.
//
//   1. begin_native_sign_in opens the REAL web sign-in (Entra OAuth + MFA) in the
//      system browser, with callbackUrl=/desktop-callback?native=…&state=…&challenge=….
//   2. /desktop-callback mints a ONE-TIME CODE bound to our S256 challenge and
//      redirects to desktopark://auth#DESKTOPARK_AUTH:{code,state,error}.
//   3. The deep link lands here; we check the state nonce, then trade
//      { code, verifier } over TLS for the 30-day bearer token.
//
// The desktopark:// scheme is NOT exclusive to this app, which is why only a
// code crosses it: without the verifier (kept in this process's memory only) a
// hijacked code is useless. The token goes straight to the Keystore store.
//
// The frontend learns the outcome from the "native-auth" event (never the token).
// ============================================================================

use std::sync::Mutex;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_store::StoreExt;

use crate::api::write_desktop_token;
use crate::auth::{chrono_now, validate_api_url, AuthUser, KEY_API_URL, KEY_USER_DATA, STORE_FILENAME};

/// Must match the key added to NATIVE_CLIENTS in the web's lib/native-clients.ts.
const CLIENT_KEY: &str = "desktopark-android";
const CALLBACK_SCHEME: &str = "desktopark";
const CALLBACK_HOST: &str = "auth";
const AUTH_HASH_PREFIX: &str = "DESKTOPARK_AUTH:";
const SIGNIN_PATH: &str = "/auth/signin";
const CALLBACK_PATH: &str = "/desktop-callback";
const EXCHANGE_PATH: &str = "/api/auth/desktop-token/exchange";
/// Event the frontend listens on (use-auth.ts).
const AUTH_EVENT: &str = "native-auth";

// ---- limits ---------------------------
/// 32 bytes -> 43 base64url chars: inside the server's NATIVE_STATE_PATTERN.
const STATE_NONCE_BYTES: usize = 32;
/// 32 bytes -> 43 chars, exactly the server's PKCE_VERIFIER_MIN_LENGTH.
const PKCE_VERIFIER_BYTES: usize = 32;
/// Largest callback URL we will parse (code + state + error JSON is ~300 bytes).
const CALLBACK_URL_MAX_LEN: usize = 4096;
const EXCHANGE_TIMEOUT_SECS: u64 = 30;

/// The one in-flight sign-in: its state nonce + PKCE verifier. Memory only;
/// taken (cleared) by the first callback that arrives, match or not.
#[derive(Default)]
pub struct PendingSignIn(Mutex<Option<Pending>>);

struct Pending {
    state: String,
    verifier: String,
    api_url: String,
}

#[derive(Deserialize)]
struct Handoff {
    code: Option<String>,
    error: Option<String>,
    state: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExchangeResponse {
    token: String,
    user_email: Option<String>,
}

#[derive(Serialize, Clone)]
struct AuthEvent {
    ok: bool,
    user: Option<AuthUser>,
}

fn random_url_safe(bytes: usize) -> Result<String, String> {
    let mut buf = vec![0u8; bytes];
    // No entropy = no sign-in; never continue with a weak secret.
    getrandom::getrandom(&mut buf).map_err(|e| format!("rng: {e}"))?;
    Ok(URL_SAFE_NO_PAD.encode(buf))
}

/// RFC 3986 unreserved set kept; everything else percent-encoded. The whole
/// callback (query and all) is ONE query value.
fn encode_component(s: &str) -> String {
    urlencoding::encode(s).into_owned()
}

/// Start a sign-in: generate PKCE + state, remember them, open the browser.
#[tauri::command]
pub async fn begin_native_sign_in(app: AppHandle, api_url: String) -> Result<(), String> {
    validate_api_url(&api_url)?;
    let api_url = api_url.trim_end_matches('/').to_string();

    let fail = |e: String| {
        eprintln!("[API CALL] {} native sign-in start failed: {e}", chrono_now());
        "Couldn't open the sign-in page. Please try again.".to_string()
    };

    let state = random_url_safe(STATE_NONCE_BYTES).map_err(fail)?;
    let verifier = random_url_safe(PKCE_VERIFIER_BYTES).map_err(fail)?;
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));

    let callback = format!(
        "{CALLBACK_PATH}?native={CLIENT_KEY}&state={state}&challenge={challenge}"
    );
    let sign_in_url = format!(
        "{api_url}{SIGNIN_PATH}?callbackUrl={}",
        encode_component(&callback)
    );

    // Persist the API URL for api_request / logout, exactly like the desktop flow.
    let store = app.store(STORE_FILENAME).map_err(|e| fail(format!("store: {e}")))?;
    store.set(KEY_API_URL, serde_json::Value::String(api_url.clone()));

    {
        let pending = app.state::<PendingSignIn>();
        let mut guard = pending.0.lock().unwrap_or_else(|p| p.into_inner());
        *guard = Some(Pending { state, verifier, api_url });
    }

    app.opener()
        .open_url(sign_in_url, None::<&str>)
        .map_err(|e| fail(format!("open browser: {e}")))?;
    println!("[API CALL] {} native sign-in opened in browser", chrono_now());
    Ok(())
}

/// Register the deep-link handler once at startup. Every desktopark://auth URL
/// is treated as a possible sign-in callback; anything else is ignored.
pub fn listen_for_callback(app: &AppHandle) {
    let handle = app.clone();
    app.deep_link().on_open_url(move |event| {
        for url in event.urls() {
            if url.scheme() != CALLBACK_SCHEME || url.host_str() != Some(CALLBACK_HOST) {
                continue;
            }
            let app = handle.clone();
            let raw = url.to_string();
            tauri::async_runtime::spawn(async move {
                let result = complete_sign_in(&app, &raw).await;
                let payload = match result {
                    Ok(user) => AuthEvent { ok: true, user: Some(user) },
                    Err(e) => {
                        // Real cause stays in the log; the UI only learns "failed".
                        eprintln!("[API CALL] {} native sign-in failed: {e}", chrono_now());
                        AuthEvent { ok: false, user: None }
                    }
                };
                if let Err(e) = app.emit(AUTH_EVENT, payload) {
                    eprintln!("[android] emit {AUTH_EVENT} failed: {e}");
                }
            });
        }
    });
}

async fn complete_sign_in(app: &AppHandle, raw_url: &str) -> Result<AuthUser, String> {
    if raw_url.len() > CALLBACK_URL_MAX_LEN {
        return Err("callback URL too long".into());
    }
    // Take the pending attempt FIRST: a callback consumes it whether or not it
    // matches, so a replayed or injected URL can't be retried against it.
    let pending = {
        let state = app.state::<PendingSignIn>();
        let mut guard = state.0.lock().unwrap_or_else(|p| p.into_inner());
        guard.take()
    }
    .ok_or("callback with no sign-in in progress")?;

    let fragment = raw_url
        .split_once('#')
        .map(|(_, f)| f)
        .ok_or("callback has no fragment")?;
    let decoded = urlencoding::decode(fragment).map_err(|e| format!("fragment decode: {e}"))?;
    let json = decoded
        .strip_prefix(AUTH_HASH_PREFIX)
        .ok_or("callback fragment missing prefix")?;
    let handoff: Handoff = serde_json::from_str(json).map_err(|e| format!("handoff parse: {e}"))?;

    // Bind the response to the request THIS process started, before reading anything else.
    if handoff.state.as_deref() != Some(pending.state.as_str()) {
        return Err("state mismatch (possible injected callback)".into());
    }
    if let Some(err) = handoff.error {
        return Err(format!("server reported: {err}"));
    }
    let code = handoff.code.filter(|c| !c.is_empty()).ok_or("callback missing code")?;

    let url = format!("{}{EXCHANGE_PATH}", pending.api_url);
    println!("[API CALL] {} POST {url}", chrono_now());
    let resp = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(EXCHANGE_TIMEOUT_SECS))
        .build()
        .map_err(|e| format!("http client: {e}"))?
        .post(&url)
        .json(&serde_json::json!({
            "code": code,
            "verifier": pending.verifier,
            "clientKey": CLIENT_KEY,
        }))
        .send()
        .await
        .map_err(|e| format!("exchange request: {e}"))?;
    let status = resp.status();
    println!("[API CALL] {} POST {url} → {status}", chrono_now());
    if !status.is_success() {
        return Err(format!("exchange rejected: {status}"));
    }
    let exchanged: ExchangeResponse = resp.json().await.map_err(|e| format!("exchange body: {e}"))?;

    write_desktop_token(app, &exchanged.token)?;
    let user = AuthUser {
        name: None,
        email: exchanged.user_email,
        image: None,
    };
    let store = app.store(STORE_FILENAME).map_err(|e| format!("store: {e}"))?;
    if let Ok(user_json) = serde_json::to_value(&user) {
        store.set(KEY_USER_DATA, user_json);
    }
    println!(
        "[API CALL] {} Token stored for user: {}",
        chrono_now(),
        user.email.as_deref().unwrap_or("unknown")
    );
    Ok(user)
}
