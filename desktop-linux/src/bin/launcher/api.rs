use crate::config::Deploy;
use crate::http::{https_json, https_post_json};
use crate::logging::logln;

/// A relay endpoint the workspace offers (East/West/Backup…). Mirrors
/// desktop-windows' RelaySelector: which relay a session takes is a per-site
/// choice, not a per-build one.
#[derive(Clone)]
pub(crate) struct RelayEndpoint {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) region: Option<String>,
    pub(crate) is_default: bool,
}

pub(crate) fn fetch_relays(root: &str, deploy: &Deploy) -> Result<Vec<RelayEndpoint>, String> {
    let (status, body) = https_json(
        "GET",
        &format!("{root}/api/relays"),
        &deploy.device_token,
        &[("X-Workspace-Id", deploy.workspace_id.as_str())],
        "",
        std::time::Duration::from_secs(10),
    )?;
    if status != 200 {
        return Err(api_error(status, &body));
    }
    let v: serde_json::Value =
        serde_json::from_str(&body).map_err(|_| "unreadable response".to_string())?;
    Ok(v.as_array()
        .ok_or("unexpected response shape")?
        .iter()
        .filter_map(|r| {
            Some(RelayEndpoint {
                id: r.get("id")?.as_str()?.to_string(),
                label: r
                    .get("label")
                    .and_then(|l| l.as_str())
                    .unwrap_or("Relay")
                    .to_string(),
                region: r
                    .get("region")
                    .and_then(|x| x.as_str())
                    .map(str::to_string),
                is_default: r
                    .get("isDefault")
                    .and_then(|d| d.as_bool())
                    .unwrap_or(false),
            })
        })
        .collect())
}

/// A pool the signed-in Windows account may lease from.
#[derive(Clone)]
pub(crate) struct Pool {
    pub(crate) id: String,
    pub(crate) name: String,
    /// Desktops ready to hand out right now (server-computed).
    pub(crate) available: i64,
    /// The desktop already assigned to THIS Windows account in this pool, if
    /// any. Beats the free count in the UI: telling the owner of a box "None
    /// available" contradicts the admin view showing their session sitting
    /// right there — and their click is a reconnect, not a new assignment.
    pub(crate) your_desktop: Option<String>,
    /// "floating" | "persistent" — shown as a hint, never acted on here.
    pub(crate) assignment_model: Option<String>,
}

/// The desktop a lease assigned us.
pub(crate) struct Lease {
    pub(crate) desktop_id: String,
    /// Per-lease random machine name (ARK-XXXXX). Doubles as the SECRET the
    /// auto-routing probe checks the presented certificate's CN against.
    pub(crate) desktop_name: String,
    pub(crate) domain: Option<String>,
    /// The desktop's address, when the server knows one. Used for the direct
    /// probe; a stale value simply fails it and we take the relay, which
    /// resolves the live IP itself (auto mode self-heals DHCP drift).
    pub(crate) ip_address: Option<String>,
    /// Per-pool routing policy from the server: "auto" | "relay-only" |
    /// "direct-only". Absent (older server) = "auto".
    pub(crate) connect_mode: String,
}

/// API origin (`https://host[:port]`) derived from the mint URL, so pools follow
/// whatever host conn.env points at (prod, or a dev server) without a second
/// setting. `None` when the URL isn't the expected shape — pools then stay off
/// rather than guessing an origin to send a bearer token to.
pub(crate) fn api_root(mint_url: &str) -> Option<String> {
    let rest = mint_url.strip_prefix("https://")?;
    let authority = rest.split('/').next()?;
    if authority.is_empty() {
        return None;
    }
    Some(format!("https://{authority}"))
}

/// Percent-encode a query-string VALUE. Windows accounts legitimately contain
/// `\` (DOMAIN\user), spaces and `.` — unescaped they'd corrupt the query or, in
/// the `&`/`#` case, let a crafted username inject query parameters.
fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for b in value.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// Map a control-plane response to a message safe to show on a lobby screen:
/// the server's own text for the errors a user can act on, a generic line
/// otherwise. Never surfaces bodies from 5xx (they can carry internals).
fn api_error(status: u16, body: &str) -> String {
    let msg = serde_json::from_str::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(str::to_string));
    match (status, msg) {
        (400..=499, Some(m)) if !m.is_empty() => m,
        (401 | 403, _) => "not authorized".into(),
        (404, _) => "not found".into(),
        _ => format!("server error ({status})"),
    }
}

pub(crate) fn fetch_pools(root: &str, deploy: &Deploy, os_username: &str) -> Result<Vec<Pool>, String> {
    let url = format!(
        "{root}/api/pools/mine?username={}",
        percent_encode(os_username)
    );
    let (status, body) = https_json(
        "GET",
        &url,
        &deploy.device_token,
        &[("X-Workspace-Id", deploy.workspace_id.as_str())],
        "",
        std::time::Duration::from_secs(10),
    )?;
    if status != 200 {
        // Status in the message: "not authorized" alone can't distinguish a
        // rejected token (401) from a workspace/role refusal (403).
        return Err(format!("HTTP {status} — {}", api_error(status, &body)));
    }
    let v: serde_json::Value =
        serde_json::from_str(&body).map_err(|_| "unreadable response".to_string())?;
    let arr = v.as_array().ok_or("unexpected response shape")?;
    Ok(arr
        .iter()
        .filter_map(|p| {
            Some(Pool {
                id: p.get("id")?.as_str()?.to_string(),
                name: p
                    .get("name")
                    .and_then(|n| n.as_str())
                    .unwrap_or("Pool")
                    .to_string(),
                available: p.get("available").and_then(|a| a.as_i64()).unwrap_or(0),
                your_desktop: p
                    .get("yourDesktopName")
                    .and_then(|d| d.as_str())
                    .map(str::to_string),
                assignment_model: p
                    .get("assignmentModel")
                    .and_then(|m| m.as_str())
                    .map(str::to_string),
            })
        })
        .collect())
}

/// What a lease attempt produced. The MFA arms are NOT errors: the server asks
/// for an authenticator code (or first-time enrollment) with a 401 carrying an
/// `mfa` field, and the launcher answers by prompting — so they get their own
/// variants instead of being flattened into a message.
pub(crate) enum LeaseOutcome {
    Ok(Box<Lease>),
    /// First lease for this account: scan the QR (or type the key), then send
    /// a code. `qr_data_url` is the server's PNG; `secret` is the fallback.
    MfaEnroll {
        secret: String,
        qr_data_url: Option<String>,
    },
    /// Enrolled — just needs a current code.
    MfaRequired,
    Failed(String),
}

/// Pull the base32 `secret=` out of an otpauth:// URI, for manual entry into an
/// authenticator app. (No QR is rendered on the device — see the launcher's
/// enrollment prompt.)
fn otpauth_secret(uri: &str) -> Option<String> {
    uri.split(['?', '&'])
        .find_map(|p| p.strip_prefix("secret="))
        .map(|s| s.split('&').next().unwrap_or(s).to_string())
        .filter(|s| !s.is_empty())
}

pub(crate) fn lease_pool(
    root: &str,
    deploy: &Deploy,
    pool_id: &str,
    os_username: &str,
    totp_code: Option<&str>,
) -> LeaseOutcome {
    let url = format!("{root}/api/pools/{pool_id}/lease");
    let body = match totp_code {
        Some(c) => serde_json::json!({ "username": os_username, "totpCode": c }).to_string(),
        None => serde_json::json!({ "username": os_username }).to_string(),
    };
    let (status, resp) = match https_json(
        "POST",
        &url,
        &deploy.device_token,
        &[("X-Workspace-Id", deploy.workspace_id.as_str())],
        &body,
        std::time::Duration::from_secs(30),
    ) {
        Ok(r) => r,
        Err(e) => return LeaseOutcome::Failed(e),
    };
    logln(&format!(
        "[pool] POST lease {pool_id} user=\"{os_username}\" code={} -> HTTP {status}",
        if totp_code.is_some() { "yes" } else { "no" }
    ));
    if status == 401 {
        // 401 + `mfa` = a challenge, not a refusal. "enroll" also carries the
        // otpauth URI for the authenticator app (TOFU enrollment on first lease).
        let v: serde_json::Value = serde_json::from_str(&resp).unwrap_or(serde_json::Value::Null);
        return match v.get("mfa").and_then(|m| m.as_str()) {
            Some("enroll") => match v
                .get("otpauthUri")
                .and_then(|u| u.as_str())
                .and_then(otpauth_secret)
            {
                Some(secret) => LeaseOutcome::MfaEnroll {
                    secret,
                    qr_data_url: v
                        .get("qrDataUrl")
                        .and_then(|q| q.as_str())
                        .map(str::to_string),
                },
                // Enrollment demanded but no usable secret came back — nothing
                // the user can act on, so surface it as a failure rather than an
                // empty prompt.
                None => LeaseOutcome::Failed("enrollment unavailable".into()),
            },
            Some(_) => LeaseOutcome::MfaRequired,
            None => LeaseOutcome::Failed(api_error(status, &resp)),
        };
    }
    if status != 200 {
        return LeaseOutcome::Failed(api_error(status, &resp));
    }
    match parse_lease(&resp) {
        Ok(l) => LeaseOutcome::Ok(Box::new(l)),
        Err(e) => LeaseOutcome::Failed(e),
    }
}

fn parse_lease(resp: &str) -> Result<Lease, String> {
    let v: serde_json::Value =
        serde_json::from_str(resp).map_err(|_| "unreadable response".to_string())?;
    Ok(Lease {
        desktop_id: v
            .get("desktopId")
            .and_then(|d| d.as_str())
            .ok_or("lease response missing desktopId")?
            .to_string(),
        desktop_name: v
            .get("desktopName")
            .and_then(|d| d.as_str())
            .unwrap_or("Desktop")
            .to_string(),
        // A WORKGROUP pool has no join account and returns null — a valid
        // configuration, not a failure: the desktop signs in with a local account.
        domain: v
            .get("domain")
            .and_then(|d| d.as_str())
            .map(str::trim)
            .filter(|d| !d.is_empty())
            .map(str::to_string),
        ip_address: v
            .get("ipAddress")
            .and_then(|d| d.as_str())
            .map(str::trim)
            .filter(|d| !d.is_empty())
            .map(str::to_string),
        connect_mode: v
            .get("connectMode")
            .and_then(|d| d.as_str())
            .unwrap_or("auto")
            .to_string(),
    })
}

/// Mint the relay token for a LEASED desktop. Same contract as the Quick
/// Connect mint, different route: the server resolves host/port from the
/// desktop id and bakes them into the signed token.
pub(crate) fn mint_desktop_session(
    root: &str,
    deploy: &Deploy,
    desktop_id: &str,
    os_username: &str,
    relay_endpoint_id: Option<&str>,
) -> Result<MintedSession, String> {
    let url = format!("{root}/api/desktops/{desktop_id}/rdp-info");
    let body = serde_json::json!({
        "mode": "raw",
        "protocol": "rdp",
        "rdpUsername": os_username,
        "relayEndpointId": relay_endpoint_id,
    })
    .to_string();
    let (status, resp) = https_json(
        "POST",
        &url,
        &deploy.device_token,
        &[("X-Workspace-Id", deploy.workspace_id.as_str())],
        &body,
        std::time::Duration::from_secs(30),
    )?;
    if status != 200 {
        return Err(api_error(status, &resp));
    }
    let v: serde_json::Value =
        serde_json::from_str(&resp).map_err(|_| "unreadable response".to_string())?;
    Ok(MintedSession {
        token: v
            .get("token")
            .and_then(|t| t.as_str())
            .ok_or("mint response missing token")?
            .to_string(),
        tunnel_url: v
            .get("tunnelUrl")
            .and_then(|t| t.as_str())
            .map(str::to_string),
        session_id: v
            .get("sessionId")
            .and_then(|s| s.as_str())
            .map(str::to_string),
    })
}

pub(crate) struct MintedSession {
    /// Short-lived (60s), single-use JWS the relay validates.
    pub(crate) token: String,
    /// The relay endpoint the SERVER chose for this session. Authoritative when
    /// present — a workspace can have several (East/West/backup) and the token is
    /// only valid at the one it picked, so connecting to the baked-in default
    /// instead would fail (or worse, land on the wrong relay). None only when the
    /// server is too old to return it, which falls back to Deploy::relay_url.
    pub(crate) tunnel_url: Option<String>,
    /// Server-side session row id. The mint call already reserved a concurrency
    /// slot against this target; releasing it when the session ends is what keeps
    /// the webapp's "occupied" view honest. None if the server didn't open a row.
    pub(crate) session_id: Option<String>,
}

/// Best-effort release of a server-side session row (`POST {sessionId}` to the
/// disconnect endpoint) — the exact call desktop-windows makes. Free-standing so
/// it can run on a detached thread without borrowing the Launcher.
///
/// Deliberately silent on failure beyond a stderr line: the session is already
/// over locally, and the server times the slot out on its own eventually. Never
/// surfaces to the user.
pub(crate) fn release_session(
    url: String,
    bearer: String,
    workspace: String,
    session_id: String,
    timeout: std::time::Duration,
) {
    if url.is_empty() || bearer.is_empty() || session_id.is_empty() {
        return;
    }
    let body = serde_json::json!({ "sessionId": session_id }).to_string();
    match https_post_json(
        &url,
        &bearer,
        &[("X-Workspace-Id", workspace.as_str())],
        &body,
        timeout,
    ) {
        Ok((status, _)) if (200..300).contains(&status) => {}
        Ok((status, _)) => eprintln!("[launcher] session release rejected ({status})"),
        Err(e) => eprintln!("[launcher] session release failed: {e}"),
    }
}
