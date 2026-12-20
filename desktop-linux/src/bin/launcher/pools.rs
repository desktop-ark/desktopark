use eframe::egui;

use crate::api::{api_root, fetch_pools, fetch_relays, lease_pool, mint_desktop_session, LeaseOutcome};
use crate::app::Launcher;
use crate::logging::logln;
use crate::prefs::save_prefs;
use crate::probe;
use crate::session::SessionLaunch;
use crate::validate::{has_control_chars, RDP_PASSWORD_MAX_LEN, RDP_USERNAME_MAX_LEN};

/// A pending authenticator challenge from the lease route.
pub(crate) struct MfaPrompt {
    /// Pool the challenge belongs to — the retry has to go back to the same one.
    pub(crate) pool_id: String,
    /// Set on FIRST enrollment (TOFU): the base32 key to type into the
    /// authenticator app. `None` once enrolled — just the code is needed.
    pub(crate) enroll_secret: Option<String>,
    /// Enrollment QR, decoded from the server's PNG data URL. The key above
    /// stays visible as the fallback: a phone camera that won't focus on a
    /// small kiosk screen shouldn't be a dead end.
    pub(crate) enroll_qr: Option<egui::TextureHandle>,
}

/// Decode a `data:image/png;base64,...` URL into an egui texture.
///
/// Returns None on ANY malformed input — the caller falls back to the typed
/// key, so a bad QR degrades the enrollment screen instead of breaking it.
fn decode_qr_texture(ctx: &egui::Context, data_url: &str) -> Option<egui::TextureHandle> {
    use base64::Engine as _;
    let b64 = data_url.split("base64,").nth(1)?;
    let bytes = base64::engine::general_purpose::STANDARD.decode(b64).ok()?;
    let img = image::load_from_memory_with_format(&bytes, image::ImageFormat::Png).ok()?;
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let color = egui::ColorImage::from_rgba_unmultiplied([w as usize, h as usize], rgba.as_raw());
    Some(ctx.load_texture("mfa-qr", color, egui::TextureOptions::NEAREST))
}

/// Probe budget for the pool direct path: TCP connect + TLS handshake + cert
/// read. Small on purpose — a REMOTE user pays it once per connect before
/// falling back to the relay, while a LAN user finishes well inside it.
/// Mirrors POOL_PROBE_TIMEOUT_MS in desktop-windows/src/lib/config.ts.
const POOL_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(800);
/// Pool desktops are dialled on the standard RDP port (the form's port field is
/// for typed targets only).
const RDP_DEFAULT_PORT: u16 = 3389;

impl Launcher {
    /// Pools the SIGNED-IN WINDOWS ACCOUNT may lease from.
    ///
    /// Entitlement is keyed on that account (checked server-side against
    /// vdi_pool_members), NOT on the device token — the token only proves a
    /// fleet device is asking. Blocking, like the mint call: it runs on an
    /// explicit click, never on a timer, so the UI stalls at most once per
    /// refresh and a dead control plane can't spin the fleet.
    pub(crate) fn refresh_pools(&mut self) {
        let user = self.username.trim().to_string();
        if user.is_empty() {
            self.pools_msg = "Enter your username to see your pools.".into();
            self.pools.clear();
            return;
        }
        let Some(root) = api_root(&self.deploy.mint_url) else {
            self.pools_msg = "Pools aren't configured for this deployment.".into();
            return;
        };
        // LOCAL precondition — no request is made, so say which piece is
        // missing instead of implying the server refused us.
        if self.deploy.device_token.is_empty() || self.deploy.workspace_id.is_empty() {
            let missing = match (
                self.deploy.device_token.is_empty(),
                self.deploy.workspace_id.is_empty(),
            ) {
                (true, true) => "device token and workspace",
                (true, false) => "device token",
                _ => "workspace",
            };
            logln(&format!(
                "[pools] not attempted — conn.env is missing the {missing} (no request sent)"
            ));
            self.pools_msg = format!("This device isn't set up for pools (missing {missing}).");
            return;
        }
        self.pools_msg = "Loading…".into();
        // Same sign-in, both lists: the relay switcher is only meaningful once
        // we're talking to the control plane anyway. A failure here is NOT
        // fatal — no list just means "let the server pick".
        match fetch_relays(&root, &self.deploy) {
            Ok(r) => {
                // Drop a stale saved pick that the workspace no longer offers.
                if let Some(id) = self.prefs.relay_endpoint_id.clone() {
                    if !r.iter().any(|e| e.id == id) {
                        self.prefs.relay_endpoint_id = None;
                    }
                }
                // No "Automatic": the picker always names the relay a session
                // will take, so an unset (or just-invalidated) choice adopts the
                // workspace default — same endpoint the server would have
                // chosen, but now visible and overridable.
                if self.prefs.relay_endpoint_id.is_none() {
                    self.prefs.relay_endpoint_id = r
                        .iter()
                        .find(|e| e.is_default)
                        .or_else(|| r.first())
                        .map(|e| e.id.clone());
                    save_prefs(&self.prefs);
                }
                self.relays = r;
            }
            Err(e) => logln(&format!("[relays] list unavailable: {e}")),
        }
        logln(&format!("[pools] GET {root}/api/pools/mine for \"{user}\""));
        match fetch_pools(&root, &self.deploy, &user) {
            Ok(p) => {
                logln(&format!("[pools] {} pool(s) returned", p.len()));
                self.pools_msg = if p.is_empty() {
                    format!("No pools for {user}.")
                } else {
                    String::new()
                };
                self.pools = p;
            }
            Err(e) => {
                logln(&format!("[pools] request failed: {e}"));
                self.pools.clear();
                self.pools_msg = format!("Couldn't load pools: {e}");
            }
        }
    }

    /// Lease a desktop from `pool_id`, then connect to it through the relay.
    ///
    /// Three server round-trips, all blocking (same rationale as the mint):
    /// lease -> rdp-info (mints the tunnel token for the ASSIGNED desktop) ->
    /// spawn. The client never learns or picks the desktop's address: the lease
    /// names a desktop id, and the token that the relay honours is minted from
    /// that id server-side.
    pub(crate) fn connect_pool(&mut self, pool_id: &str, ctx: &egui::Context) {
        let user = self.username.trim().to_string();
        if user.is_empty() || user.len() > RDP_USERNAME_MAX_LEN || has_control_chars(&user) {
            self.status = "Enter a valid username.".into();
            self.status_err = true;
            return;
        }
        // NOTE: the password is checked LATER, just before launch. The
        // authenticator step comes first (deliberate: prove it's you before the
        // password is even typed), and the lease may bounce back a challenge.
        let Some(root) = api_root(&self.deploy.mint_url) else {
            self.status = "Pools aren't configured for this deployment.".into();
            self.status_err = true;
            return;
        };

        // Carry the typed code if this call is answering a challenge for THIS
        // pool; a stale code from another pool's prompt is dropped.
        let code = self
            .mfa_prompt
            .as_ref()
            .filter(|p| p.pool_id == pool_id)
            .map(|_| self.totp_code.trim().to_string())
            .filter(|c| !c.is_empty());

        logln(&format!("[pool] connect requested pool={pool_id}"));
        self.status = "Assigning a desktop…".into();
        self.status_err = false;
        let lease = match lease_pool(&root, &self.deploy, pool_id, &user, code.as_deref()) {
            LeaseOutcome::Ok(l) => {
                logln(&format!(
                    "[pool] leased desktop=\"{}\" domain={:?} ip={:?} mode={}",
                    l.desktop_name, l.domain, l.ip_address, l.connect_mode
                ));
                // Challenge satisfied (or never needed) — clear the prompt.
                self.mfa_prompt = None;
                self.totp_code.clear();
                *l
            }
            LeaseOutcome::MfaEnroll {
                secret,
                qr_data_url,
            } => {
                logln("[pool] server requires TOTP ENROLLMENT for this account");
                let enroll_qr = qr_data_url
                    .as_deref()
                    .and_then(|u| decode_qr_texture(ctx, u));
                self.mfa_prompt = Some(MfaPrompt {
                    pool_id: pool_id.to_string(),
                    enroll_secret: Some(secret),
                    enroll_qr,
                });
                self.totp_code.clear();
                self.status = "Set up your authenticator to continue.".into();
                self.status_err = false;
                return;
            }
            LeaseOutcome::MfaRequired => {
                logln("[pool] server requires a TOTP code for this account");
                self.mfa_prompt = Some(MfaPrompt {
                    pool_id: pool_id.to_string(),
                    enroll_secret: None,
                    enroll_qr: None,
                });
                self.totp_code.clear();
                self.status = "Enter the code from your authenticator app.".into();
                self.status_err = false;
                return;
            }
            LeaseOutcome::Failed(e) => {
                logln(&format!("[pool] lease failed: {e}"));
                // A rejected code keeps the prompt up so the user can retype it
                // rather than starting the connect over.
                self.totp_code.clear();
                self.status = format!("Couldn't get a desktop: {e}");
                self.status_err = true;
                return;
            }
        };

        // MFA passed; NOW the password is required (nothing below can run
        // without it, and the lease is already held — hand it back if it's
        // missing rather than sitting on an assigned desktop).
        if self.password.is_empty()
            || self.password.len() > RDP_PASSWORD_MAX_LEN
            || has_control_chars(&self.password)
        {
            self.leased = Some((pool_id.to_string(), lease.desktop_id.clone()));
            self.release_lease_async();
            self.status = "Enter your password, then pick the pool again.".into();
            self.status_err = true;
            return;
        }
        // Hold the lease NOW: every exit path below (mint failure, spawn
        // failure, session end) has to hand this desktop back, or it stays
        // assigned to a session that never happened.
        self.leased = Some((pool_id.to_string(), lease.desktop_id.clone()));

        // AUTO-ROUTING: if this desktop is reachable on the LAN *and* proves it
        // is the machine we just leased, skip the relay entirely — an on-site
        // IGEL then pays no tunnel hop at all. Identity is the whole point: a
        // bare reachability check would happily connect to whatever answers on
        // that IP. See probe.rs; the verdict is deliberately invisible in the UI
        // (the in-session overlay shows the route via DESKTOPARK_TRANSPORT).
        let mut direct_host: Option<String> = None;
        if lease.connect_mode != "relay-only" {
            match lease.ip_address.as_deref() {
                Some(ip) => {
                    let p = probe::rdp_identity(
                        ip,
                        RDP_DEFAULT_PORT,
                        &lease.desktop_name,
                        POOL_PROBE_TIMEOUT,
                    );
                    eprintln!(
                        "[pool] direct probe {ip}: {} ({})",
                        if p.verified { "verified" } else { "no" },
                        p.reason
                    );
                    if p.verified {
                        direct_host = Some(ip.to_string());
                    } else if lease.connect_mode == "direct-only" {
                        self.release_lease_async();
                        self.status = "Couldn't reach that desktop directly.".into();
                        self.status_err = true;
                        return;
                    }
                }
                None if lease.connect_mode == "direct-only" => {
                    self.release_lease_async();
                    self.status = "That desktop has no address for a direct connection.".into();
                    self.status_err = true;
                    return;
                }
                None => {} // no IP on the lease — relay, which resolves it itself
            }
        }

        // Relay path only: mint the tunnel token for the leased desktop. A
        // verified direct route needs no token, no relay slot, and no session
        // row (the in-guest agent carries the lease lifecycle there).
        let minted = match direct_host {
            Some(_) => None,
            None => match mint_desktop_session(
                &root,
                &self.deploy,
                &lease.desktop_id,
                &user,
                self.prefs.relay_endpoint_id.as_deref(),
            ) {
                Ok(m) => Some(m),
                Err(e) => {
                    logln(&format!("[pool] rdp-info mint failed: {e}"));
                    self.release_lease_async();
                    self.status = format!("Couldn't authorize the session: {e}");
                    self.status_err = true;
                    return;
                }
            },
        };

        self.launch_session(
            SessionLaunch {
                user,
                port: RDP_DEFAULT_PORT,
                direct: direct_host.is_some(),
                // Direct: the probed address. Relay: client-unknown by design —
                // the target lives inside the signed token.
                host: direct_host.unwrap_or_default(),
                minted,
                domain: lease.domain.clone(),
                label: lease.desktop_name.clone(),
            },
            ctx,
        );
    }
}
