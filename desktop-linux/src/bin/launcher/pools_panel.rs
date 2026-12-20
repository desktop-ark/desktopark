use eframe::egui;
use egui::{Color32, FontId, Margin, Stroke};

use crate::app::Launcher;
use crate::prefs::save_prefs;
use crate::theme::{kicker_job, ACCENT, CARD_BORDER, CARD_GLASS, KICKER_COL, TEXT, TEXT_DIM};

impl Launcher {
    /// Saved-profiles panel: click a profile to autofill the whole form
    /// (target + username + display prefs); ✕ deletes. The name field +
    /// Save/Update/New manage the current form as a preset (never a password).
    /// Pools panel: the desktops this Windows account may be assigned, leased on
    /// click. Loaded by an explicit Refresh, never on a timer — entitlement
    /// changes from the OUTSIDE (an admin grants it in the web app), so a poll
    /// would have every device in the fleet re-asking forever to catch a change
    /// that happens twice a year. Mirrors desktop-windows' pool list.
    /// Relay endpoint switcher. "Automatic" (None) lets the server pick its
    /// default — the right answer for a single-site fleet, so it stays first.
    pub(crate) fn relay_picker_ui(&mut self, ui: &mut egui::Ui) {
        ui.label(kicker_job("RELAY", 10.0, 2.5, KICKER_COL));
        ui.add_space(2.0);
        let current = self
            .prefs
            .relay_endpoint_id
            .as_ref()
            .and_then(|id| self.relays.iter().find(|r| &r.id == id))
            .or_else(|| self.relays.iter().find(|r| r.is_default))
            .or_else(|| self.relays.first())
            .map(|r| r.label.clone())
            .unwrap_or_else(|| "None configured".to_string());
        egui::ComboBox::from_id_salt("relay-picker")
            .selected_text(egui::RichText::new(current).size(13.0))
            .width(ui.available_width())
            .show_ui(ui, |ui| {
                let mut pick: Option<Option<String>> = None;
                for r in &self.relays {
                    let selected = self.prefs.relay_endpoint_id.as_deref() == Some(r.id.as_str());
                    let label = match (&r.region, r.is_default) {
                        (Some(reg), true) => format!("{}  ·  {reg}  (default)", r.label),
                        (Some(reg), false) => format!("{}  ·  {reg}", r.label),
                        (None, true) => format!("{}  (default)", r.label),
                        (None, false) => r.label.clone(),
                    };
                    if ui.selectable_label(selected, label).clicked() {
                        pick = Some(Some(r.id.clone()));
                    }
                }
                if let Some(v) = pick {
                    self.prefs.relay_endpoint_id = v;
                    save_prefs(&self.prefs);
                }
            });
    }

    pub(crate) fn pools_panel_ui(&mut self, ui: &mut egui::Ui, ctx: &egui::Context) {
        ui.horizontal(|ui| {
            ui.label(kicker_job("POOLS", 10.0, 2.5, KICKER_COL));
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                if ui
                    .small_button("Refresh")
                    .on_hover_text("Load the pools your account can use")
                    .clicked()
                {
                    self.refresh_pools();
                }
            });
        });
        ui.add_space(2.0);

        // Connecting while a session is up would strand the running one; the
        // rest of the form guards the same way.
        let busy = self.child.is_some();
        let mut lease: Option<String> = None; // pool to (re)attempt this frame
        for p in &self.pools {
            // A returning user's own desktop is connectable even at 0 free —
            // the pool has nothing spare, but theirs is already set aside.
            let reconnect = p.your_desktop.is_some();
            let can_go = (p.available > 0 || reconnect) && !busy;
            egui::Frame::new()
                .fill(CARD_GLASS)
                .stroke(Stroke::new(1.0, CARD_BORDER))
                .corner_radius(10.0)
                .inner_margin(Margin::symmetric(12, 10))
                .show(ui, |ui| {
                    ui.horizontal(|ui| {
                        ui.vertical(|ui| {
                            ui.label(
                                egui::RichText::new(p.name.as_str())
                                    .size(14.0)
                                    .strong()
                                    .color(TEXT),
                            );
                            let sub = match (&p.your_desktop, p.available) {
                                (Some(d), _) => format!("Your desktop: {d}"),
                                (None, n) if n > 0 => format!("{n} available"),
                                _ => "None available".to_string(),
                            };
                            let sub = match &p.assignment_model {
                                Some(m) if !m.is_empty() => format!("{sub}  ·  {m}"),
                                _ => sub,
                            };
                            ui.label(egui::RichText::new(sub).size(11.0).color(TEXT_DIM));
                        });
                        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                            let label = if reconnect { "Reconnect" } else { "Connect" };
                            let resp = ui.add_enabled(
                                can_go,
                                egui::Button::new(
                                    egui::RichText::new(label).size(13.0).color(TEXT).strong(),
                                )
                                .fill(ACCENT.gamma_multiply(0.85))
                                .corner_radius(8.0)
                                .min_size(egui::vec2(100.0, 30.0)),
                            );
                            if resp.clicked() {
                                lease = Some(p.id.clone());
                            }
                            if !can_go {
                                resp.on_disabled_hover_text(if busy {
                                    "A session is already open"
                                } else {
                                    "No desktops free in this pool right now"
                                });
                            }
                        });
                    });
                });
            ui.add_space(6.0);
        }
        if !self.pools_msg.is_empty() {
            ui.label(
                egui::RichText::new(self.pools_msg.as_str())
                    .size(11.0)
                    .color(TEXT_DIM),
            );
        }
        // Authenticator challenge from the last lease attempt, rendered as a
        // step card under the pool that raised it. ONE primary action (Verify)
        // — the Sign-in button is gone by this point, so there is never a
        // choice of two buttons to press. No Cancel: leaving the code empty and
        // clicking another pool is the cancel, and a button that only clears a
        // field earned no space on a kiosk screen.
        if let Some(prompt) = self.mfa_prompt.take() {
            let mut submit = false;
            ui.add_space(2.0);
            egui::Frame::new()
                .fill(CARD_GLASS)
                .stroke(Stroke::new(1.0, ACCENT.gamma_multiply(0.5)))
                .corner_radius(10.0)
                .inner_margin(Margin::symmetric(12, 12))
                .show(ui, |ui| {
                    ui.label(kicker_job("VERIFICATION", 10.0, 2.5, KICKER_COL));
                    ui.add_space(4.0);
                    if let Some(secret) = prompt.enroll_secret.as_deref() {
                        ui.label(
                            egui::RichText::new(if prompt.enroll_qr.is_some() {
                                "Scan with your authenticator app, then enter the code it shows."
                            } else {
                                "Add this key to your authenticator app, then enter the code it shows."
                            })
                            .size(11.0)
                            .color(TEXT_DIM),
                        );
                        ui.add_space(8.0);
                        if let Some(tex) = prompt.enroll_qr.as_ref() {
                            // Centered, on a white plate: QR readers want a light
                            // quiet zone, and the card behind this is near-black.
                            ui.vertical_centered(|ui| {
                                egui::Frame::new()
                                    .fill(Color32::WHITE)
                                    .corner_radius(6.0)
                                    .inner_margin(Margin::same(8))
                                    .show(ui, |ui| {
                                        ui.add(
                                            egui::Image::new(tex)
                                                .fit_to_exact_size(egui::vec2(150.0, 150.0)),
                                        );
                                    });
                            });
                        } else {
                            // FALLBACK ONLY — no QR came back. Grouped in fours:
                            // a 32-char run of base32 has to be typed by hand.
                            let grouped: String = secret
                                .as_bytes()
                                .chunks(4)
                                .map(|c| String::from_utf8_lossy(c).to_string())
                                .collect::<Vec<_>>()
                                .join(" ");
                            ui.add(
                                egui::Label::new(
                                    egui::RichText::new(grouped)
                                        .size(13.0)
                                        .monospace()
                                        .color(TEXT),
                                )
                                .wrap(),
                            );
                        }
                    } else {
                        ui.label(
                            egui::RichText::new("Enter the code from your authenticator app.")
                                .size(11.0)
                                .color(TEXT_DIM),
                        );
                    }
                    ui.add_space(10.0);
                    ui.horizontal(|ui| {
                        let field = ui.add(
                            egui::TextEdit::singleline(&mut self.totp_code)
                                .desired_width(110.0)
                                .margin(Margin::symmetric(12, 9))
                                .font(FontId::monospace(16.0))
                                .char_limit(8)
                                .hint_text("000000"),
                        );
                        // Focus the code field the moment the step appears —
                        // the user's next act is always typing six digits.
                        if !field.has_focus() && self.totp_code.is_empty() {
                            field.request_focus();
                        }
                        if field.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter)) {
                            submit = true;
                        }
                        ui.add_space(6.0);
                        let ready = self.totp_code.trim().len() >= 6;
                        if ui
                            .add_enabled(
                                ready,
                                egui::Button::new(
                                    egui::RichText::new("Verify").size(13.0).strong().color(TEXT),
                                )
                                .fill(ACCENT.gamma_multiply(0.85))
                                .corner_radius(8.0)
                                .min_size(egui::vec2(100.0, 34.0)),
                            )
                            .clicked()
                        {
                            submit = true;
                        }
                    });
                });
            ui.add_space(6.0);
            if submit {
                lease = Some(prompt.pool_id.clone());
            }
            // The challenge stays up until the server stops asking: connect_pool
            // clears it on a successful lease and re-sets it on another 401.
            self.mfa_prompt = Some(prompt);
        }

        if let Some(pool_id) = lease {
            self.connect_pool(&pool_id, ctx);
        }
    }
}
