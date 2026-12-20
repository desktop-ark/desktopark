use std::process::Command;

use eframe::egui;

use crate::api::{api_root, release_session, MintedSession};
use crate::app::Launcher;
use crate::config::{direct_only, openh264_admin_disabled};
use crate::http::{https_json, https_post_json};
use crate::prefs::{monitor_size_px, save_prefs, ConnectionMode};
use crate::session::{
    build_rdp_args, conn_bin, default_sdl_bin, is_openh264_dir, vendored_lib_dirs, SessionLaunch,
};
use crate::logging::logln;
use crate::validate::{
    has_control_chars, is_private_host, is_valid_host, is_valid_rdp_domain, RDP_PASSWORD_MAX_LEN,
    RDP_USERNAME_MAX_LEN,
};

impl Launcher {
    /// Ask the server to mint a short-lived relay token for this target, authorized
    /// by the device's API key + workspace. The HMAC signing secret lives on the
    /// SERVER — this device can't forge tokens, only request one. Calls the SAME
    /// `/api/tunnel/connect` desktop-windows uses and reads the same three fields
    /// off its RdpConnectionInfo (`token`, `tunnelUrl`, `sessionId`), but is
    /// authenticated by the static bearer key instead of a user sign-in. The
    /// workspace is MANDATORY and sent as X-Workspace-Id (same header Windows
    /// uses); the server returns a generic error for a missing/unknown/unauthorized
    /// workspace, so we surface only a generic message and never leak which check
    /// failed. Blocks the UI thread for up to the timeout (fine for Connect).
    fn mint_relay_token(&self, target: &str, port: u16) -> Result<MintedSession, String> {
        // Mandatory workspace — refuse locally rather than send a request the
        // server would (generically) reject.
        let workspace = self.deploy.workspace_id.trim();
        if workspace.is_empty() {
            return Err("relay isn't configured for this deployment".into());
        }
        // relayEndpointId: the site's chosen relay (null = server default). The
        // field is optional server-side, so an older control plane ignores it.
        let body = serde_json::json!({
            "host": target,
            "port": port,
            "relayEndpointId": self.prefs.relay_endpoint_id,
        })
        .to_string();
        let (status, resp) = https_post_json(
            &self.deploy.mint_url,
            &self.deploy.device_token,
            &[("X-Workspace-Id", workspace)],
            &body,
            std::time::Duration::from_secs(8),
        )?;
        // Uniform, non-committal message for any auth/workspace/policy rejection —
        // mirror the server's "don't reveal our hand" posture on the client side.
        if !(200..300).contains(&status) {
            return Err("not authorized".into());
        }
        let v: serde_json::Value =
            serde_json::from_str(&resp).map_err(|e| format!("bad mint response: {e}"))?;
        let token = v
            .get("token")
            .and_then(|t| t.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .ok_or_else(|| "mint response missing token".to_string())?;
        // Only take a tunnelUrl that is actually a WebSocket URL — a malformed or
        // unexpected value falls back to the configured relay rather than being
        // handed to the connector as-is.
        let tunnel_url = v
            .get("tunnelUrl")
            .and_then(|t| t.as_str())
            .map(str::trim)
            .filter(|s| s.starts_with("wss://") || s.starts_with("ws://"))
            .map(str::to_string);
        let session_id = v
            .get("sessionId")
            .and_then(|t| t.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        Ok(MintedSession {
            token,
            tunnel_url,
            session_id,
        })
    }

    /// Hand a leased pool desktop back, detached (same reasoning as
    /// release_session_async). Takes the lease, so it can't fire twice.
    pub(crate) fn release_lease_async(&mut self) {
        let Some((pool_id, desktop_id)) = self.leased.take() else {
            return;
        };
        let Some(root) = api_root(&self.deploy.mint_url) else {
            return;
        };
        let bearer = self.deploy.device_token.clone();
        let workspace = self.deploy.workspace_id.clone();
        std::thread::spawn(move || {
            let url = format!("{root}/api/pools/{pool_id}/lease");
            let body = serde_json::json!({ "desktopId": desktop_id }).to_string();
            let _ = https_json(
                "DELETE",
                &url,
                &bearer,
                &[("X-Workspace-Id", workspace.as_str())],
                &body,
                std::time::Duration::from_secs(5),
            );
        });
    }

    /// Hand the running session's server-side row back, on a detached thread so
    /// neither the Disconnect click nor the child-reaper stalls the UI on a slow
    /// or unreachable control plane. Takes the id, so it can't fire twice.
    pub(crate) fn release_session_async(&mut self) {
        let Some(session_id) = self.session_id.take() else {
            return;
        };
        let url = self.deploy.disconnect_url.clone();
        let bearer = self.deploy.device_token.clone();
        let workspace = self.deploy.workspace_id.clone();
        std::thread::spawn(move || {
            release_session(
                url,
                bearer,
                workspace,
                session_id,
                std::time::Duration::from_secs(5),
            )
        });
    }

    /// `ctx` is only needed to resolve the Auto resolution against the local
    /// monitor (see monitor_size_px).
    pub(crate) fn connect(&mut self, ctx: &egui::Context) {
        // Re-validate everything like the Windows backend does — the inline UI
        // hints are a nicety, not trust.
        let user = self.username.trim().to_string();
        if user.is_empty() || user.len() > RDP_USERNAME_MAX_LEN || has_control_chars(&user) {
            self.status = "Enter a valid username.".into();
            self.status_err = true;
            return;
        }
        if self.password.is_empty()
            || self.password.len() > RDP_PASSWORD_MAX_LEN
            || has_control_chars(&self.password)
        {
            self.status = "Enter your password.".into();
            self.status_err = true;
            return;
        }
        if direct_only() {
            self.prefs.connection_mode = ConnectionMode::Direct;
        }
        // Pools connect through connect_pool (lease -> probe -> launch); there is
        // no typed target to validate here. Unreachable from the UI — the button
        // is a pool row in that mode — but guarded so the two paths can never
        // cross if a keybind or a restored profile lands here.
        if self.prefs.connection_mode == ConnectionMode::Pools {
            self.status = "Pick one of your desktops to connect.".into();
            self.status_err = true;
            return;
        }
        let direct = self.prefs.connection_mode == ConnectionMode::Direct;
        let host = self.host.trim().to_string();
        // IP only, both modes — hostnames are rejected here exactly as the relay's
        // minter rejects them, so the failure is one clear local message instead of
        // a server 400 the user can't act on. Re-checked here, not trusted from the UI.
        if !is_valid_host(&host) {
            self.status = "Enter a valid IP address (e.g. 192.168.1.50).".into();
            self.status_err = true;
            return;
        }
        // Relay additionally requires an RFC1918 address (the server enforces this
        // again). Direct is LAN-dialled by the client itself, so it needs no such rule.
        if !direct && !is_private_host(&host) {
            self.status = "Relay needs a private IP (10.x, 172.16-31.x, 192.168.x).".into();
            self.status_err = true;
            return;
        }
        // Parse the port field. u16 rejects >65535 and negatives for free; we
        // additionally reject 0 (dialing host:0 never connects). Empty/garbage
        // -> a clear error rather than a silent host:0 dial.
        let port = match self.port_str.trim().parse::<u16>() {
            Ok(p) if p != 0 => p,
            _ => {
                self.status = "Enter a valid port (1-65535).".into();
                self.status_err = true;
                return;
            }
        };
        // Relay mode: authorize the tunnel BEFORE launching so failures surface
        // here (not later as a silent "session ended"). PROD/UMS mints a token via
        // the server from the scoped device token — no HMAC secret on the device.
        // DEV (a conn.env carrying TUNNEL_HMAC_SECRET) self-mints in the connector.
        //
        // First, hand back any session row still held from a previous run — the
        // launcher runs one session at a time, so a leftover id can't still be
        // needed, and dropping it here would strand the slot until server timeout.
        self.release_session_async();
        self.release_lease_async();
        let mut minted: Option<MintedSession> = None;
        if !direct {
            if self.deploy.relay_url.is_empty() {
                self.status = "Relay isn't configured for this deployment.".into();
                self.status_err = true;
                return;
            }
            // Server mint needs the endpoint, the API key, AND a workspace — the
            // workspace is mandatory (no workspace => no relay).
            let can_server_mint = !self.deploy.mint_url.is_empty()
                && !self.deploy.device_token.is_empty()
                && !self.deploy.workspace_id.is_empty();
            let can_dev_mint = !self.deploy.hmac_secret.is_empty();
            if can_server_mint {
                // Prefer the server broker even if a dev secret is also present.
                match self.mint_relay_token(&host, port) {
                    Ok(m) => minted = Some(m),
                    Err(e) => {
                        self.status = format!("Couldn't authorize the session: {e}");
                        self.status_err = true;
                        return;
                    }
                }
            } else if !can_dev_mint {
                self.status = "Relay isn't authorized on this device (no device token).".into();
                self.status_err = true;
                return;
            }
        }

        self.launch_session(
            SessionLaunch {
                user,
                port,
                direct,
                host: host.clone(),
                minted: minted.take(),
                domain: None, // typed targets: the user puts DOMAIN\\ in the username
                label: host,
            },
            ctx,
        );
    }

    /// Everything both connect paths share once a target is settled and (for
    /// relay) a token is minted: build the args, spawn `conn`, own the child.
    /// Quick Connect and pool connects differ only in how they FILL this — so
    /// the env, the library path, and the failure/release handling can't drift
    /// apart between them.
    pub(crate) fn launch_session(&mut self, l: SessionLaunch, ctx: &egui::Context) {
        let SessionLaunch {
            user,
            port,
            direct,
            host,
            mut minted,
            domain,
            label,
        } = l;

        let window_size = self.prefs.resolution.size_str(monitor_size_px(ctx));
        let mut args = build_rdp_args(&self.prefs, &window_size);
        // A pool desktop's domain comes back on the lease, resolved from the
        // pool's join account — the domain those desktops are actually joined
        // to. `/d:` is the only way it reaches sdl-freerdp (see conn.rs).
        if let Some(d) = domain.as_deref().map(str::trim).filter(|d| !d.is_empty()) {
            if !is_valid_rdp_domain(d) {
                // Refuse rather than let a malformed domain smuggle extra flags
                // into RDP_ARGS. Hand back the relay slot and the pool desktop.
                logln("[session] refused: lease domain is not a single safe token");
                if let Some(m) = minted.take() {
                    self.session_id = m.session_id;
                }
                self.release_session_async();
                self.release_lease_async();
                self.status = "Couldn't start that desktop. Ask an admin to check the pool's domain.".into();
                self.status_err = true;
                return;
            }
            args.push_str(&format!(" /d:{d}"));
        }
        let conn = conn_bin();
        let mut cmd = Command::new(&conn);
        cmd.env("RDP_PORT", port.to_string())
            .env("RDP_USER", &user)
            .env("RDP_PASS", &self.password)
            .env("SDL_FREERDP_BIN", default_sdl_bin())
            .env("RDP_ARGS", &args)
            // Tier name for the in-session overlay. Inherited launcher -> conn ->
            // sdl-freerdp (neither child clears its env), so no extra forwarding.
            .env("DESKTOPARK_PERF_TIER", self.prefs.perf.label())
            // Perf HUD (green metrics strip, top-left) — toggled from the UI.
            // Explicit "0" so it overrides any inherited env when the toggle is off.
            .env(
                "DESKTOPARK_PERF_HUD",
                if self.prefs.show_metrics { "1" } else { "0" },
            );
        // Route label for the in-session overlay (sdl_overlay.cpp reads this).
        // Set on BOTH paths so the panel can never show a stale inherited value.
        cmd.env(
            "DESKTOPARK_TRANSPORT",
            if direct { "direct" } else { "relay" },
        );
        if direct {
            // No relay/token — conn dials the host straight on the LAN.
            cmd.env("RDP_DIRECT", "1").env("RDP_HOST", &host);
        } else {
            // Relay endpoint: the one the SERVER picked for this session wins —
            // the token is only valid there, and it lets a workspace add/move
            // relays without repackaging the .ipkg. Deploy::relay_url (conn.env or
            // the baked-in default) is the fallback for a server that doesn't
            // return one, and for the dev self-mint path below.
            let relay_url = minted
                .as_ref()
                .and_then(|m| m.tunnel_url.clone())
                .unwrap_or_else(|| self.deploy.relay_url.clone());
            cmd.env("RELAY_URL", &relay_url);
            // With a server-minted token the target is baked into the signed token;
            // this env is still passed for the connector's log label + dev mint.
            // Pool desktops have no client-known IP at all, hence the empty-safe set.
            if !host.is_empty() {
                cmd.env("RDP_HOST", &host);
            }
            if let Some(m) = minted.take() {
                // Server minted it — this device holds NO HMAC secret. Hold the
                // session row so it can be released when the session ends.
                self.session_id = m.session_id;
                cmd.env("TUNNEL_TOKEN", m.token);
            } else {
                // DEV self-mint (only reachable when a conn.env carried the secret).
                cmd.env("DESKTOPARK_DEV_SELF_MINT", "1")
                    .env("TUNNEL_HMAC_SECRET", &self.deploy.hmac_secret);
            }
        }

        let mut paths = vendored_lib_dirs();
        if let Some(existing) = std::env::var_os("LD_LIBRARY_PATH") {
            paths.extend(std::env::split_paths(&existing));
        }
        if !self.prefs.openh264 || openh264_admin_disabled() {
            // OpenH264 off (user toggle or admin lock): keep Cisco's library off
            // the loader path so FreeRDP never dlopens it. Camera H.264 encode is
            // then unavailable; everything else works.
            paths.retain(|p| !is_openh264_dir(p));
            cmd.env("DESKTOPARK_OPENH264", "0");
            eprintln!("[launcher] OpenH264 disabled: not on the loader path for this session");
        }
        if paths.is_empty() {
            cmd.env_remove("LD_LIBRARY_PATH");
        } else if let Ok(joined) = std::env::join_paths(paths) {
            cmd.env("LD_LIBRARY_PATH", joined);
        }

        match cmd.spawn() {
            Ok(child) => {
                self.child = Some(child);
                self.status = format!("Connected to {label}");
                self.status_err = false;
                // HOLD the credentials instead of wiping them (parity with
                // desktop-windows' one-sign-in-per-app-session model): the
                // reconnect after a dropped tunnel or a closed session is the
                // common case, and retyping a domain password every time is the
                // friction users notice. Bounded by CRED_IDLE_CLEAR_SECS and the
                // explicit Sign out row — see the const for the kiosk rationale.
                self.identity_held = true;
                self.remember_user();
                save_prefs(&self.prefs);
            }
            Err(e) => {
                // Never launched, but the mint call already reserved the slot —
                // give it back now instead of letting it time out (mirrors the
                // Windows connect paths' release-on-failure). A pool desktop is
                // handed back too, or it stays leased to nobody.
                self.release_session_async();
                self.release_lease_async();
                self.status = format!("Couldn't launch {}: {e}", conn.display());
                self.status_err = true;
            }
        }
    }

    fn remember_user(&mut self) {
        let u = self.username.clone();
        self.prefs.recent_users.retain(|x| x != &u);
        self.prefs.recent_users.insert(0, u);
        self.prefs.recent_users.truncate(5);
    }

    pub(crate) fn disconnect(&mut self) {
        if let Some(child) = self.child.as_mut() {
            let _ = child.kill();
            let _ = child.wait();
        }
        self.child = None;
        // Hand the server-side session row back so the desktop stops showing as
        // occupied the moment the user disconnects — and the pool desktop with
        // it, so it's immediately leasable again.
        self.release_session_async();
        self.release_lease_async();
        self.status = "Disconnected.".into();
        self.status_err = false;
    }
}
