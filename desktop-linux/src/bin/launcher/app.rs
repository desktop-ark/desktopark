use std::process::Child;
use std::sync::Arc;

use eframe::{egui, egui_glow, glow};
use egui::{pos2, vec2, Color32, CornerRadius, FontId, Margin, Rect, Stroke};

use crate::api::{api_root, release_session, Pool, RelayEndpoint};
use crate::config::{direct_only, find_conn_env, manual_modes_env, parse_conn_env, Deploy};
use crate::http::https_json;
use crate::logging::logln;
use crate::ocean::{local_hour, OceanGl, Scene};
use crate::pools::MfaPrompt;
use crate::prefs::{load_prefs, ConnectionMode, Prefs};
use crate::session::session_end_reason;
use crate::theme::{
    apply_theme, kicker_job, paint_vgrad, tint, CARD_BORDER, CARD_GLASS, CARD_MARGIN_X,
    CARD_TOPLINE, CARD_W, DEEP_BG, KICKER_COL, TEXT, TEXT_DIM,
};

pub(crate) struct Launcher {
    pub(crate) deploy: Deploy,
    pub(crate) prefs: Prefs,
    /// Connect target from the form — always a literal IPv4. Prefilled from
    /// conn.env's RDP_HOST.
    pub(crate) host: String,
    /// RDP port as an editable text buffer (the form's source of truth), parsed
    /// to a u16 at connect/save time. A string — not a u16 — so the field can be
    /// shown, cleared, and typed into like the host field.
    pub(crate) port_str: String,
    pub(crate) username: String,
    pub(crate) password: String,
    /// Saved-profiles form state: name being edited + which profile is loaded
    /// (Save updates the loaded one; otherwise it creates a new preset).
    pub(crate) profile_alias: String,
    pub(crate) selected_profile: Option<String>,
    pub(crate) child: Option<Child>,
    /// Server-side session row for the RUNNING session, released (once) when it
    /// ends — by the Disconnect button, by the child-reaper in ui(), or by
    /// on_exit if the launcher is closed with a session still up.
    pub(crate) session_id: Option<String>,
    pub(crate) status: String,
    pub(crate) status_err: bool,
    ocean: Option<Arc<OceanGl>>,
    /// While a session is open the scene freezes at this time (no point burning
    /// GPU behind a fullscreen RDP window).
    frozen_time: Option<f32>,
    intro_seeded: bool,
    /// The Quick Connect screen only appears after the "Sign in" link is
    /// clicked (full-bleed ocean otherwise — mirrors the Windows login screen).
    pub(crate) show_form: bool,
    /// Scene: manual pick pins it; None = Auto (follows local time, re-checked
    /// once a minute).
    scene_override: Option<Scene>,
    auto_scene: Scene,
    last_hour_check: f32,
    /// Entitled pools for the typed username, loaded on demand (never polled).
    pub(crate) pools: Vec<Pool>,
    /// Empty when the list is showing normally; otherwise the loading//empty/
    /// error line under the pools header.
    pub(crate) pools_msg: String,
    /// (pool_id, desktop_id) while a leased desktop is held — released when the
    /// session ends, the launch fails, or the launcher exits.
    pub(crate) leased: Option<(String, String)>,
    /// Authenticator code being typed, and which pool is waiting on it.
    pub(crate) totp_code: String,
    pub(crate) mfa_prompt: Option<MfaPrompt>,
    /// Relay endpoints offered by the workspace, and the chosen one. Fetched
    /// with the pools (same sign-in); empty = the server picks.
    pub(crate) relays: Vec<RelayEndpoint>,
    /// Direct/Relay revealed for THIS run (hotspot or env). Never persisted: a
    /// veiled device comes back veiled after a restart.
    pub(crate) show_manual_modes: bool,
    /// Hotspot click accumulator: (count, time of first click in the burst).
    pub(crate) secret_clicks: (u32, f64),
    /// True once credentials have been used for a connect and are being HELD in
    /// memory for reuse (see CRED_IDLE_CLEAR_SECS). Drives the "Sign out" row.
    pub(crate) identity_held: bool,
    /// `ctx.input().time` of the last user interaction — the idle clock for
    /// dropping held credentials on an unattended kiosk.
    last_input_time: f64,
}

/// How long held credentials survive with NO session running and NO user input
/// before they are wiped from memory.
///
/// desktop-windows holds the desktop identity for the whole app process (a
/// personal laptop: the OS session is the boundary). An IGEL is a SHARED
/// appliance in a lobby or on a shift desk — the launcher stays open between
/// people, so process-lifetime caching would let whoever walks up next press
/// Connect and land in the previous user's desktop. Idle-expiry keeps the
/// reconnect-after-a-drop win (the case the cache exists for) without leaving a
/// live credential sitting on an unattended screen.
const CRED_IDLE_CLEAR_SECS: f64 = 300.0;

impl Launcher {
    pub(crate) fn new(cc: &eframe::CreationContext<'_>) -> Self {
        // Display font for the wordmark: vendored Ubuntu Bold (UFL 1.0 —
        // licence in assets/). Registered ONCE here, not in apply_theme —
        // set_fonts rebuilds the glyph atlas. Body text stays on egui's
        // built-in Ubuntu-Light, so the Bold wordmark reads as intentional
        // display typography.
        let mut fonts = egui::FontDefinitions::default();
        fonts.font_data.insert(
            "ubuntu-bold".into(),
            Arc::new(egui::FontData::from_static(include_bytes!(
                "../../../assets/Ubuntu-B.ttf"
            ))),
        );
        fonts.families.insert(
            egui::FontFamily::Name("display".into()),
            vec!["ubuntu-bold".into()],
        );
        cc.egui_ctx.set_fonts(fonts);

        let conn_env_path = find_conn_env();
        let deploy = conn_env_path
            .as_ref()
            .map(|p| parse_conn_env(p))
            .unwrap_or_default();
        // Startup config summary — the first thing to read when a device "can't
        // do pools" or "isn't authorized". Presence booleans and public URLs
        // only: never the token itself.
        logln(&format!(
            "[config] conn.env={} device_token={} workspace={} mint={} relay={}",
            conn_env_path
                .as_deref()
                .map(|p| p.display().to_string())
                .unwrap_or_else(|| "NOT FOUND".into()),
            if deploy.device_token.is_empty() { "MISSING" } else { "present" },
            if deploy.workspace_id.is_empty() { "MISSING" } else { "present" },
            deploy.mint_url,
            deploy.relay_url,
        ));
        let mut prefs = load_prefs();
        if direct_only() {
            prefs.connection_mode = ConnectionMode::Direct;
        }
        let username = prefs
            .recent_users
            .first()
            .cloned()
            .filter(|u| !u.is_empty())
            .unwrap_or_else(|| deploy.default_user.clone());
        let ocean = cc.gl.as_ref().and_then(|gl| OceanGl::new(gl)).map(Arc::new);
        let host = deploy.host.clone();
        // deploy.port already defaults to DEFAULT_RDP_PORT (3389) when conn.env
        // is absent — the direct-LAN case — so the field is never blank/zero.
        let port_str = deploy.port.to_string();
        Self {
            deploy,
            prefs,
            host,
            port_str,
            username,
            password: String::new(),
            profile_alias: String::new(),
            selected_profile: None,
            child: None,
            session_id: None,
            status: String::new(),
            status_err: false,
            ocean,
            frozen_time: None,
            intro_seeded: false,
            // Kiosk deployments can boot straight into the Quick Connect
            // screen, skipping the ocean landing.
            show_form: std::env::var("DESKTOPARK_START_FORM").ok().as_deref() == Some("1"),
            scene_override: None,
            auto_scene: Scene::for_local_hour(local_hour()),
            last_hour_check: 0.0,
            identity_held: false,
            last_input_time: 0.0,
            pools: Vec::new(),
            pools_msg: String::new(),
            leased: None,
            totp_code: String::new(),
            mfa_prompt: None,
            relays: Vec::new(),
            show_manual_modes: manual_modes_env(),
            secret_clicks: (0, 0.0),
        }
    }

    /// The glass card shown over the frozen ocean while a session is open.
    fn card_contents(&mut self, ui: &mut egui::Ui) {
        ui.set_width(CARD_W - 2.0 * CARD_MARGIN_X);

        Self::wordmark_row(ui);

        ui.add_space(30.0);
        ui.vertical_centered(|ui| {
            ui.label(kicker_job("SESSION ACTIVE", 11.0, 3.5, KICKER_COL));
            ui.add_space(6.0);
            ui.label(egui::RichText::new("Connected").size(32.0).color(TEXT));
            ui.add_space(4.0);
            ui.label(
                egui::RichText::new("The remote desktop window is open.")
                    .size(14.0)
                    .color(TEXT_DIM),
            );
        });
        ui.add_space(26.0);
        let disconnect = egui::Button::new(
            egui::RichText::new("Disconnect").size(15.0).color(TEXT),
        )
        .fill(Color32::TRANSPARENT)
        .stroke(Stroke::new(1.0, CARD_BORDER))
        .corner_radius(CornerRadius::same(24))
        .min_size(vec2(ui.available_width(), 48.0));
        if ui.add(disconnect).clicked() {
            self.disconnect();
        }
    }
}

impl eframe::App for Launcher {
    /// Window background outside any panel — match the deep sea so resizing
    /// never flashes a mismatched fill.
    fn clear_color(&self, _visuals: &egui::Visuals) -> [f32; 4] {
        DEEP_BG.to_normalized_gamma_f32()
    }

    fn on_exit(&mut self, gl: Option<&glow::Context>) {
        // Launcher closed with a session still open (or its release thread still
        // in flight): release BLOCKING here — a detached thread would be killed
        // with the process and the slot would sit occupied until the server timed
        // it out. Short timeout so a dead control plane can't hang the quit.
        if let Some(session_id) = self.session_id.take() {
            release_session(
                self.deploy.disconnect_url.clone(),
                self.deploy.device_token.clone(),
                self.deploy.workspace_id.clone(),
                session_id,
                std::time::Duration::from_secs(3),
            );
        }
        // Same for a leased pool desktop, and for the same reason: a detached
        // thread dies with the process, leaving the desktop assigned to nobody
        // until the server's lease timeout.
        if let (Some((pool_id, desktop_id)), Some(root)) =
            (self.leased.take(), api_root(&self.deploy.mint_url))
        {
            let _ = https_json(
                "DELETE",
                &format!("{root}/api/pools/{pool_id}/lease"),
                &self.deploy.device_token,
                &[("X-Workspace-Id", self.deploy.workspace_id.as_str())],
                &serde_json::json!({ "desktopId": desktop_id }).to_string(),
                std::time::Duration::from_secs(3),
            );
        }
        if let (Some(gl), Some(ocean)) = (gl, self.ocean.take()) {
            ocean.destroy(gl);
        }
    }

    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        apply_theme(ui.ctx());
        let ctx = ui.ctx().clone();

        // Reap the session if it has exited — including when the user closed the
        // RDP window rather than pressing Disconnect, which is the common case and
        // the one that would otherwise leak the slot until the server timed it out.
        if let Some(child) = self.child.as_mut() {
            if let Ok(Some(st)) = child.try_wait() {
                self.child = None;
                self.release_session_async();
                // A pool desktop goes back to the pool the moment its session
                // ends — otherwise it stays assigned to nobody until the
                // server's lease timeout, and the pool looks full when it isn't.
                self.release_lease_async();
                let code = st.code().unwrap_or(-1);
                let (msg, is_err, bad_creds) = session_end_reason(code);
                logln(&format!("[session] engine exit {code} — {msg}"));
                // A rejected password should leave the field empty and focused
                // on the problem, not silently reusable for the next attempt.
                if bad_creds {
                    self.password.clear();
                    self.identity_held = false;
                }
                self.status = msg;
                self.status_err = is_err;
            }
        }

        // Idle-expiry for held credentials. Only runs with NO session up: a long
        // remote session is not "idle" here (the user is working inside it, and
        // the launcher sees no input by design), and wiping mid-session would
        // break the reconnect this cache exists for.
        if self.identity_held && !self.password.is_empty() && self.child.is_none() {
            let t = ui.input(|i| i.time);
            let active = ui.input(|i| !i.events.is_empty() || i.pointer.velocity() != egui::Vec2::ZERO);
            if active || self.last_input_time == 0.0 {
                self.last_input_time = t;
            } else if t - self.last_input_time > CRED_IDLE_CLEAR_SECS {
                self.clear_identity();
                self.status = "Signed out after inactivity.".into();
                self.status_err = false;
            }
        }

        // Freeze the ocean while a session is open; resume when it ends.
        let now = ui.input(|i| i.time) as f32;
        if self.child.is_some() {
            if self.frozen_time.is_none() {
                self.frozen_time = Some(now);
            }
        } else {
            self.frozen_time = None;
        }
        let anim_t = self.frozen_time.unwrap_or(now);

        // Three views: ocean landing (rest), Quick Connect screen (show_form),
        // connected card over the frozen ocean.
        let connected = self.child.is_some();
        let ocean_view = connected || !self.show_form;

        let screen = ctx.content_rect();
        let bg_painter = ui.painter().with_clip_rect(screen);
        if ocean_view {
            // Auto scene follows local time, re-checked once a minute (mirrors
            // the Windows login screen); a manual pick pins it until Auto.
            if self.last_hour_check == 0.0 || now - self.last_hour_check > 60.0 {
                self.auto_scene = Scene::for_local_hour(local_hour());
                self.last_hour_check = now.max(f32::MIN_POSITIVE);
            }
            let scene = self.scene_override.unwrap_or(self.auto_scene);
            let pal = scene.palette();

            // Animated ocean behind everything (paint callback on the expanded
            // clip, like the old gradient), or a flat gradient if GL said no.
            if let Some(ocean) = self.ocean.clone() {
                bg_painter.add(egui::PaintCallback {
                    rect: screen,
                    callback: Arc::new(egui_glow::CallbackFn::new(move |info, painter| {
                        let vp = info.viewport_in_pixels();
                        ocean.paint(
                            painter.gl(),
                            vp.width_px as f32,
                            vp.height_px as f32,
                            anim_t,
                            &pal,
                        );
                    })),
                });
            } else {
                // The design's ocean-waves.js no-WebGL fallback gradient.
                paint_vgrad(
                    &bg_painter,
                    screen,
                    Color32::from_rgb(125, 179, 216),
                    Color32::from_rgb(10, 42, 68),
                );
            }
        } else {
            // Quick Connect screen: flat deep gradient — no ocean, no GPU burn.
            paint_vgrad(&bg_painter, screen, Color32::from_rgb(10, 26, 43), DEEP_BG);
        }
        // Top scrim for titlebar legibility.
        let scrim = Rect::from_min_max(screen.min, pos2(screen.right(), screen.top() + 90.0));
        paint_vgrad(&bg_painter, scrim, tint(2, 8, 16, 89), tint(2, 8, 16, 0));

        // Scene switch — top-right pill on the landing view only: Auto follows
        // local time, Day/Dusk/Night pin a scene (mirrors the Windows login
        // screen).
        if !connected && !self.show_form {
        egui::Area::new(egui::Id::new("scene-switch"))
            .anchor(egui::Align2::RIGHT_TOP, vec2(-16.0, 16.0))
            .show(&ctx, |ui| {
                egui::Frame::new()
                    .fill(tint(6, 17, 30, 128))
                    .stroke(Stroke::new(1.0, tint(255, 255, 255, 36)))
                    .corner_radius(CornerRadius::same(17))
                    .inner_margin(Margin::symmetric(4, 3))
                    .show(ui, |ui| {
                        ui.horizontal(|ui| {
                            ui.spacing_mut().item_spacing.x = 2.0;
                            let opts: [(Option<Scene>, &str); 4] = [
                                (None, "Auto"),
                                (Some(Scene::Day), "Day"),
                                (Some(Scene::Dusk), "Dusk"),
                                (Some(Scene::Night), "Night"),
                            ];
                            for (val, label) in opts {
                                let active = self.scene_override == val;
                                let text = egui::RichText::new(label).size(12.0).color(
                                    if active {
                                        Color32::WHITE
                                    } else {
                                        tint(255, 255, 255, 153)
                                    },
                                );
                                let btn = egui::Button::new(text)
                                    .fill(if active {
                                        Color32::from_rgb(25, 122, 215)
                                    } else {
                                        Color32::TRANSPARENT
                                    })
                                    .stroke(Stroke::NONE)
                                    .corner_radius(CornerRadius::same(13));
                                if ui.add(btn).clicked() {
                                    self.scene_override = val;
                                }
                            }
                        });
                    });
            });

        // Sign-in — a bare glowing link tucked bottom-right, blended straight
        // into the ocean; clicking it switches to the Quick Connect screen
        // (mirrors the Windows login screen's cursive "Sign in").
            egui::Area::new(egui::Id::new("signin-link"))
                .anchor(egui::Align2::RIGHT_BOTTOM, vec2(-40.0, -34.0))
                .show(&ctx, |ui| {
                    let link = |col: Color32| {
                        let mut job = egui::text::LayoutJob::default();
                        job.append(
                            // "›" not "→": egui's built-in fonts have no U+2192
                            // glyph (renders as a tofu box).
                            "Sign in  ›",
                            0.0,
                            egui::TextFormat {
                                font_id: FontId::proportional(34.0),
                                italics: true,
                                color: col,
                                ..Default::default()
                            },
                        );
                        job
                    };
                    let galley = ui.painter().layout_job(link(Color32::WHITE));
                    let shadow = ui.painter().layout_job(link(tint(0, 10, 20, 153)));
                    let glow = ui.painter().layout_job(link(tint(120, 196, 255, 110)));
                    let (rect, resp) =
                        ui.allocate_exact_size(galley.size(), egui::Sense::click());
                    ui.painter().galley(rect.min + vec2(0.0, 2.0), shadow, TEXT);
                    if resp.hovered() {
                        ui.painter().galley(rect.min + vec2(0.0, 1.0), glow, TEXT);
                    }
                    ui.painter().galley(rect.min, galley, TEXT);
                    if resp.clicked() {
                        self.show_form = true;
                        self.intro_seeded = false; // replay the card entrance
                    }
                    resp.on_hover_cursor(egui::CursorIcon::PointingHand);
                });
        }

        // Esc backs out of the form to the plain ocean; Enter opens it from
        // the ocean (keyboard-first thin-client setups).
        if self.child.is_none() {
            if self.show_form {
                if ctx.input(|i| i.key_pressed(egui::Key::Escape)) {
                    self.show_form = false;
                }
            } else if ctx.input(|i| i.key_pressed(egui::Key::Enter)) {
                self.show_form = true;
                self.intro_seeded = false;
            }
        }

        if connected {
            // Card entrance: fade + 14px rise over 0.7s (the design's cardIn).
            let intro_id = egui::Id::new("card-in");
            if !self.intro_seeded {
                ctx.animate_value_with_time(intro_id, 0.0, 0.0);
                self.intro_seeded = true;
            }
            let ti = ctx.animate_value_with_time(intro_id, 1.0, 0.7);
            let ease = 1.0 - (1.0 - ti).powi(3);
            let y_off = 14.0 * (1.0 - ease);

            egui::Area::new(egui::Id::new("signin-card"))
                .anchor(egui::Align2::CENTER_CENTER, vec2(0.0, y_off))
                .show(&ctx, |ui| {
                    ui.set_opacity(ti.clamp(0.0, 1.0));
                    let inner = egui::Frame::new()
                        .fill(CARD_GLASS)
                        .stroke(Stroke::new(1.0, CARD_BORDER))
                        .corner_radius(CornerRadius::same(20))
                        .inner_margin(Margin {
                            left: CARD_MARGIN_X as i8,
                            right: CARD_MARGIN_X as i8,
                            top: 44,
                            bottom: 36,
                        })
                        .shadow(egui::epaint::Shadow {
                            offset: [0, 18],
                            blur: 48,
                            spread: 0,
                            color: Color32::from_rgba_unmultiplied(0, 8, 20, 115),
                        })
                        .show(ui, |ui| self.card_contents(ui));
                    // inset 0 1px 0 rgba(255,255,255,0.10)
                    let fr = inner.response.rect;
                    ui.painter().line_segment(
                        [
                            pos2(fr.left() + 20.0, fr.top() + 1.0),
                            pos2(fr.right() - 20.0, fr.top() + 1.0),
                        ],
                        Stroke::new(1.0, CARD_TOPLINE),
                    );
                });
        } else if self.show_form {
            self.form_screen(ui);
            // After the form: an Area is z-ordered above it either way, but
            // registering it here keeps the reveal off the landing screen.
            let ctx = ui.ctx().clone();
            self.secret_hotspot(&ctx);
        }

        // Footer — galley painted twice: dark offset pass first (the design's
        // text-shadow), else the letters vanish into bright wave foam.
        egui::Area::new(egui::Id::new("footer"))
            .anchor(egui::Align2::CENTER_BOTTOM, vec2(0.0, -26.0))
            .show(&ctx, |ui| {
                let text = "PROTECTED BY ENTERPRISE-GRADE SECURITY";
                let galley = ui.painter().layout_job(kicker_job(text, 10.0, 3.0, KICKER_COL));
                let shadow = ui
                    .painter()
                    .layout_job(kicker_job(text, 10.0, 3.0, tint(0, 10, 20, 153)));
                let (rect, _) = ui.allocate_exact_size(galley.size(), egui::Sense::hover());
                ui.painter().galley(rect.min + vec2(0.0, 1.0), shadow, TEXT);
                ui.painter().galley(rect.min, galley, TEXT);
            });

        // ~30 fps while the scene is live; slow ticks (child reaping) when a
        // session has the scene frozen.
        ctx.request_repaint_after(std::time::Duration::from_millis(
            if self.frozen_time.is_some() { 400 } else { 33 },
        ));
    }
}
