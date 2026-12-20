use eframe::egui;
use egui::{Color32, CornerRadius, FontId, Margin, Stroke};

use crate::app::Launcher;
use crate::config::{
    direct_only, openh264_admin_disabled, OPENH264_ATTRIBUTION, SECRET_TOGGLE_CLICKS,
    SECRET_TOGGLE_WINDOW,
};
use crate::prefs::{Codec, ConnectionMode, Network, Perf, Resolution};
use crate::theme::{
    kicker_job, ACCENT, CARD_BORDER, CARD_GLASS, ERR_COL, KICKER_COL, TEXT, TEXT_DIM,
};

impl Launcher {
    /// Target input. The IP/GUID kind toggle was dropped from the UI (IGEL
    /// users only ever type an IP/host); the GUID plumbing stays in
    /// connect()/conn.rs for profiles or a future toggle.
    fn target_ui(&mut self, ui: &mut egui::Ui) {
        ui.label(kicker_job("TARGET", 10.0, 2.5, KICKER_COL));
        // Host + port side by side: host fills the row, port is a fixed-width
        // text input on the right. Both are plain text fields (the port is NOT a
        // hidden default) so direct-LAN builds — which ship no conn.env to
        // supply RDP_PORT — always show an editable value, never dial host:0.
        ui.horizontal(|ui| {
            let port_w = 88.0;
            ui.add(
                egui::TextEdit::singleline(&mut self.host)
                    .desired_width(ui.available_width() - port_w - 8.0)
                    .margin(Margin::symmetric(14, 12))
                    .font(FontId::monospace(14.0))
                    .hint_text("Host / IP (e.g. 10.0.0.5)"),
            );
            ui.add(
                egui::TextEdit::singleline(&mut self.port_str)
                    .desired_width(port_w)
                    .margin(Margin::symmetric(14, 12))
                    .font(FontId::monospace(14.0))
                    .hint_text("Port"),
            )
            .on_hover_text("RDP port (default 3389)");
        });
        ui.add_space(2.0);
    }

    fn credentials_ui(&mut self, ui: &mut egui::Ui) -> bool {
        let mut submit = false;

        // No RECENT username chips here (dropped — the row bloated the form
        // card into the footer); recent_users is still recorded and prefills
        // the username at startup.
        ui.add(
            egui::TextEdit::singleline(&mut self.username)
                .desired_width(f32::INFINITY)
                .margin(Margin::symmetric(14, 12))
                .font(FontId::proportional(15.0))
                .hint_text("Username"),
        );
        ui.add_space(2.0);
        let pw = ui.add(
            egui::TextEdit::singleline(&mut self.password)
                .password(true)
                .desired_width(f32::INFINITY)
                .margin(Margin::symmetric(14, 12))
                .font(FontId::proportional(15.0))
                .hint_text("Password"),
        );
        if pw.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter)) {
            submit = true;
        }
        // Held-credential row: the ONLY visible sign that a password is still in
        // memory, and the way to drop it before walking away from a shared
        // device. Idle-expiry (CRED_IDLE_CLEAR_SECS) is the backstop, not the
        // primary control.
        if self.identity_held && !self.password.is_empty() {
            ui.add_space(4.0);
            ui.horizontal(|ui| {
                ui.label(
                    egui::RichText::new("Password kept for quick reconnect")
                        .size(11.0)
                        .color(TEXT_DIM),
                );
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    if ui
                        .small_button("Sign out")
                        .on_hover_text("Forget the password on this device now")
                        .clicked()
                    {
                        self.clear_identity();
                    }
                });
            });
        }
        submit
    }

    /// Drop held credentials from memory. Username survives (it prefills and is
    /// already persisted in recent_users); the password does not.
    pub(crate) fn clear_identity(&mut self) {
        self.password.clear();
        self.identity_held = false;
    }

    /// The Quick Connect screen — its own view, no ocean. Mirrors the Windows
    /// app's QuickConnect layout: the form card, and a side card with the
    /// network profile + saved profiles. Everything visible, nothing collapsed.
    /// Laid out in the ROOT ui (window-bounded) — a floating Area here would
    /// auto-size unbounded and blow the cards up to infinite height.
    /// Hidden reveal for the manual Direct/Relay modes.
    ///
    /// A foreground Area pinned to the window's right edge — NOT a widget in the
    /// form's layout: allocating inside the column consumed real vertical space
    /// (a mystery gap under the mode hint) and sat *below* later widgets, so the
    /// clicks never reached it. An Area is on top and costs no layout.
    ///
    /// `DESKTOPARK_DEBUG_HOTSPOT=1` tints it so it can be found during setup;
    /// unset (the shipped default) it is invisible, unfocusable and
    /// cursor-neutral.
    pub(crate) fn secret_hotspot(&mut self, ctx: &egui::Context) {
        // Locked deployments have nothing to reveal. Otherwise the strip stays
        // live once revealed, so the same three clicks put the manual modes
        // away again — no restart to get back to the end-user view.
        if direct_only() {
            return;
        }
        let screen = ctx.content_rect();
        let size = egui::vec2(22.0, 110.0);
        egui::Area::new("manual-modes-hotspot".into())
            .order(egui::Order::Foreground)
            .fixed_pos(egui::pos2(
                screen.right() - size.x,
                screen.center().y - size.y / 2.0,
            ))
            .interactable(true)
            .show(ctx, |ui| {
                let (rect, resp) = ui.allocate_exact_size(size, egui::Sense::click());
                if std::env::var("DESKTOPARK_DEBUG_HOTSPOT").ok().as_deref() == Some("1") {
                    ui.painter().rect_filled(
                        rect,
                        4.0,
                        egui::Color32::from_rgba_unmultiplied(255, 90, 90, 120),
                    );
                }
                if resp.clicked() {
                    let t = ui.input(|i| i.time);
                    let (count, first) = self.secret_clicks;
                    let (count, first) = if t - first > SECRET_TOGGLE_WINDOW {
                        (1, t)
                    } else {
                        (count + 1, first)
                    };
                    self.secret_clicks = (count, first);
                    if count >= SECRET_TOGGLE_CLICKS {
                        self.show_manual_modes = !self.show_manual_modes;
                        self.secret_clicks = (0, 0.0);
                        if !self.show_manual_modes {
                            // Hiding also snaps the selection back, so a veiled
                            // launcher can't sit in a mode its UI no longer shows.
                            self.prefs.connection_mode = ConnectionMode::Pools;
                        }
                    }
                }
            });
    }

    pub(crate) fn form_screen(&mut self, ui: &mut egui::Ui) {
        const FORM_W: f32 = 380.0;
        // Wide enough for all four CODEC pills (the longest row: ~350px with
        // 12px button padding + item spacing) on one line WITH slack — sitting
        // exactly at the wrap threshold makes the row bistable: wrap toggles
        // card height, which toggles the scrollbar, which re-toggles the wrap,
        // and the card visibly jumps on every hover repaint.
        const SIDE_W: f32 = 370.0;
        // Two cards (content + 18px inner margins each side) + the gap between.
        const TOTAL_W: f32 = FORM_W + SIDE_W + 4.0 * 18.0 + 12.0;

        egui::ScrollArea::vertical().show(ui, |ui| {
            // Back to the ocean landing (Esc works too) — top-left, out of the
            // footer's way.
            ui.add_space(10.0);
            ui.horizontal(|ui| {
                ui.add_space(10.0);
                let back = egui::Button::new(
                    egui::RichText::new("‹  Back").size(13.0).color(KICKER_COL),
                )
                .fill(Color32::TRANSPARENT)
                .stroke(Stroke::NONE);
                if ui.add(back).clicked() {
                    self.show_form = false;
                }
            });
            // Text-only wordmark (no logo badge, no heading/subtitle), then
            // straight to the form. Display font = vendored Ubuntu
            // Bold, larger than the old 24px logo row.
            ui.vertical_centered(|ui| {
                let mut job = egui::text::LayoutJob::default();
                let fmt = |color| egui::TextFormat {
                    font_id: FontId::new(34.0, egui::FontFamily::Name("display".into())),
                    color,
                    ..Default::default()
                };
                job.append("Desktop", 0.0, fmt(TEXT));
                job.append("Ark", 0.0, fmt(ACCENT));
                ui.label(job);
            });
            ui.add_space(14.0);

            let glass = || {
                egui::Frame::new()
                    .fill(CARD_GLASS)
                    .stroke(Stroke::new(1.0, CARD_BORDER))
                    .corner_radius(CornerRadius::same(16))
                    .inner_margin(Margin::same(18))
            };

            let pad = ((ui.available_width() - TOTAL_W) * 0.5).max(0.0);
            ui.horizontal_top(|ui| {
                ui.spacing_mut().item_spacing.x = 12.0;
                ui.add_space(pad);

                    // Left: target + credentials + display options + Connect.
                    // (Explicit vertical: the frame's ui inherits horizontal_top's
                    // direction otherwise and the form flows sideways.)
                    glass().show(ui, |ui| {
                        ui.vertical(|ui| {
                        ui.set_width(FORM_W);
                        let mode_locked = direct_only();
                        // Veiled by default: only "My desktops" is offered, and
                        // with a single option the row itself is pointless — so
                        // an end user sees no connection controls at all.
                        if mode_locked {
                            self.prefs.connection_mode = ConnectionMode::Direct;
                        } else if !self.show_manual_modes
                            && self.prefs.connection_mode != ConnectionMode::Pools
                        {
                            // A profile (or an earlier reveal) could have left a
                            // manual mode selected; snap back while veiled.
                            self.prefs.connection_mode = ConnectionMode::Pools;
                        }
                        if mode_locked || self.show_manual_modes {
                            ui.add_enabled_ui(!mode_locked, |ui| {
                                Self::pill_row(
                                    ui,
                                    "CONNECTION",
                                    &mut self.prefs.connection_mode,
                                    &[
                                        (ConnectionMode::Pools, "My desktops"),
                                        (ConnectionMode::Relay, "Relay (DMZ)"),
                                        (ConnectionMode::Direct, "Direct (LAN)"),
                                    ],
                                );
                            });
                        }
                        let pools_mode = self.prefs.connection_mode == ConnectionMode::Pools;
                        if pools_mode {
                            // Kicker + hint, same typography as the side panel's
                            // section heads — a bare sentence floating over the
                            // fields read like an error, not a title.
                            ui.label(kicker_job("SIGN IN", 10.0, 2.5, KICKER_COL));
                            ui.add_space(2.0);
                            ui.label(
                                egui::RichText::new(
                                    "Use your Windows account to see the desktops you can open.",
                                )
                                .size(11.0)
                                .color(TEXT_DIM),
                            );
                        } else {
                            ui.label(
                                egui::RichText::new(if mode_locked {
                                    "Direct (LAN) — set by your deployment."
                                } else {
                                    "Direct dials the target IP on your local network (no relay); Relay works from anywhere."
                                })
                                .size(11.0)
                                .color(TEXT_DIM),
                            );
                        }
                        ui.add_space(6.0);
                        // Pools have no typed target — the server picks the
                        // desktop, so the host/port row would be a lie.
                        if !pools_mode {
                            self.target_ui(ui);
                        }
                        let submit = self.credentials_ui(ui);
                        ui.add_space(8.0);

                        // Relay switcher — applies to Relay and Pools (both take
                        // the tunnel), never to Direct. Shown even for a single
                        // endpoint: seeing WHICH relay a session will take is
                        // worth a row on its own when you're diagnosing one.
                        if !pools_mode
                            && self.prefs.connection_mode == ConnectionMode::Relay
                            && !self.relays.is_empty()
                        {
                            self.relay_picker_ui(ui);
                            ui.add_space(8.0);
                        }

                        if pools_mode {
                            // Entitlement is resolved from the Windows account, so
                            // the list can't exist before the credentials do —
                            // same gate as desktop-windows' DesktopSignIn step.
                            let signed_in = !self.username.trim().is_empty()
                                && !self.password.is_empty();
                            if !signed_in {
                                self.pools.clear();
                                self.pools_msg.clear();
                            }
                            // The Sign-in button exists ONLY until the pools
                            // arrive. After that the pool cards carry the
                            // actions, so there is never a second primary button
                            // competing with Connect or Verify. Re-fetching is
                            // the Refresh in the pools header.
                            let listed = !self.pools.is_empty();
                            if !listed {
                                let clicked = if signed_in {
                                    Self::pill_button(ui, "Sign in", true).clicked() || submit
                                } else {
                                    ui.add_enabled_ui(false, |ui| {
                                        Self::pill_button(ui, "Sign in", true);
                                    });
                                    false
                                };
                                if clicked {
                                    self.refresh_pools();
                                }
                            }
                            if !self.pools.is_empty() || !self.pools_msg.is_empty() {
                                if !self.relays.is_empty() {
                                    ui.add_space(10.0);
                                    self.relay_picker_ui(ui);
                                }
                                ui.add_space(10.0);
                                let ctx = ui.ctx().clone();
                                self.pools_panel_ui(ui, &ctx);
                            }
                        } else {
                            ui.add_space(4.0);
                            if Self::pill_button(ui, "Connect", true).clicked() || submit {
                                let ctx = ui.ctx().clone();
                                self.connect(&ctx);
                            }
                        }
                        if !self.status.is_empty() {
                            ui.add_space(8.0);
                            ui.vertical_centered(|ui| {
                                ui.label(
                                    egui::RichText::new(self.status.as_str()).size(13.0).color(
                                        if self.status_err { ERR_COL } else { TEXT_DIM },
                                    ),
                                );
                            });
                        }
                        });
                    });

                    // Right: display/session options + saved profiles. COLLAPSED by
                    // default (mirrors desktop-windows, where these live behind a
                    // "Display options" disclosure): an end user on a kiosk should
                    // see a sign-in, not a codec matrix. Everything still has a
                    // working default; opening this is for tuning, not for setup.
                    glass().show(ui, |ui| {
                        ui.vertical(|ui| {
                        ui.set_width(SIDE_W);
                        egui::CollapsingHeader::new(
                            egui::RichText::new("Display options").size(13.0).color(TEXT),
                        )
                        .default_open(true)
                        .show_unindented(ui, |ui| {
                        Self::pill_row(
                            ui,
                            "PERFORMANCE",
                            &mut self.prefs.perf,
                            &[(Perf::Speed, "Speed"), (Perf::Quality, "Quality")],
                        );
                        ui.add_space(6.0);
                        ui.horizontal(|ui| {
                            // Multimon overrides fullscreen (it spans + fullscreens
                            // every monitor), so grey the fullscreen box when it's on
                            // rather than let the two look independently toggleable.
                            ui.add_enabled_ui(!self.prefs.multimon, |ui| {
                                ui.checkbox(&mut self.prefs.fullscreen, "Fullscreen");
                            });
                            ui.checkbox(&mut self.prefs.multimon, "All monitors")
                                .on_hover_text(
                                    "Span the session across every local monitor \
                                     (FreeRDP /multimon). Overrides Fullscreen.",
                                );
                        });
                        ui.add_space(10.0);
                        Self::pill_row(
                            ui,
                            "CODEC",
                            &mut self.prefs.codec,
                            &[
                                (Codec::Progressive, "Progressive"),
                                (Codec::Rfx, "RemoteFX"),
                                (Codec::H264, "H.264"),
                                (Codec::Bitmap, "Bitmap"),
                            ],
                        );
                        ui.add_space(4.0);
                        Self::pill_row(
                            ui,
                            "NETWORK",
                            &mut self.prefs.network,
                            &[
                                (Network::BroadbandLow, "BB Low"),
                                (Network::BroadbandHigh, "BB High"),
                                (Network::Wan, "WAN"),
                                (Network::Lan, "LAN"),
                            ],
                        );
                        ui.add_space(4.0);
                        // Windowed-session resolution. Fullscreen/All-monitors
                        // derive their size from the monitor(s), so the row is
                        // greyed there rather than looking independently settable
                        // (same rule desktop-windows applies).
                        let sized_by_monitor = self.prefs.fullscreen || self.prefs.multimon;
                        ui.add_enabled_ui(!sized_by_monitor, |ui| {
                            Self::pill_row(
                                ui,
                                "RESOLUTION",
                                &mut self.prefs.resolution,
                                &[
                                    (Resolution::Auto, "Auto"),
                                    (Resolution::R720, "720p"),
                                    (Resolution::R1080, "1080p"),
                                    (Resolution::R1440, "1440p"),
                                    (Resolution::R2160, "4K"),
                                ],
                            );
                        });
                        ui.label(
                            egui::RichText::new(if sized_by_monitor {
                                "Set by your monitor while Fullscreen / All monitors is on."
                            } else {
                                "Auto matches this monitor."
                            })
                            .size(11.0)
                            .color(TEXT_DIM),
                        );
                        ui.add_space(6.0);
                        ui.checkbox(&mut self.prefs.show_metrics, "Metrics HUD");
                        ui.add_space(6.0);
                        // Cisco binary license: the user must be able to switch the
                        // Cisco binary off and on, with the attribution right here.
                        let h264_locked = openh264_admin_disabled();
                        ui.add_enabled_ui(!h264_locked, |ui| {
                            ui.checkbox(&mut self.prefs.openh264, "H.264 camera codec (OpenH264)");
                        });
                        ui.label(
                            egui::RichText::new(OPENH264_ATTRIBUTION)
                                .size(11.0)
                                .color(TEXT_DIM),
                        );
                        if h264_locked {
                            ui.label(
                                egui::RichText::new("Turned off by your administrator.")
                                    .size(11.0)
                                    .color(TEXT_DIM),
                            );
                        }
                        ui.add_space(10.0);
                        ui.separator();
                        ui.add_space(6.0);
                        self.profiles_panel_ui(ui);
                        });
                        });
                    });
                });

                ui.add_space(46.0); // clearance above the footer line
            });
    }
}
