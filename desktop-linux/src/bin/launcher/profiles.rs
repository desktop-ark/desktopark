use eframe::egui;
use egui::{vec2, FontId, Margin};

use crate::app::Launcher;
use crate::config::{direct_only, DEFAULT_RDP_PORT};
use crate::prefs::{save_prefs, ConnectionMode, Profile};
use crate::theme::{kicker_job, KICKER_COL, TEXT_DIM};
use crate::validate::{MAX_PROFILES, PROFILE_ALIAS_MAX_LEN};

impl Launcher {
    /// Fill the connect form from a preset (mirrors the Windows handleLoad).
    fn load_profile(&mut self, p: &Profile) {
        self.prefs.connection_mode = if direct_only() {
            ConnectionMode::Direct
        } else {
            p.connection_mode
        };
        // A profile saved when GUID targets existed carries a GUID in `host`; it
        // fails connect()'s IPv4 check with a clear message rather than silently
        // dialling something meaningless.
        self.host = p.host.clone();
        // A profile saved before ports existed / with a bad value falls back to
        // the default so the field never loads blank or 0.
        self.port_str = if p.port == 0 {
            DEFAULT_RDP_PORT.to_string()
        } else {
            p.port.to_string()
        };
        self.username = p.username.clone();
        self.prefs.codec = p.codec;
        self.prefs.perf = p.perf;
        self.prefs.network = p.network;
        self.prefs.fullscreen = p.fullscreen;
        self.prefs.multimon = p.multimon;
        self.prefs.resolution = p.resolution;
        self.prefs.show_metrics = p.show_metrics;
        self.selected_profile = Some(p.id.clone());
        self.profile_alias = p.alias.clone();
    }

    /// Save the current form as a preset — updates the loaded profile, else
    /// creates a new one. Alias falls back to host, then username (Windows
    /// handleSave semantics). Never stores the password.
    fn save_profile(&mut self) {
        let mut alias = self.profile_alias.trim().to_string();
        if alias.is_empty() {
            alias = self.host.trim().to_string();
        }
        if alias.is_empty() {
            alias = self.username.trim().to_string();
        }
        if alias.is_empty() {
            alias = "Profile".into();
        }
        if alias.chars().count() > PROFILE_ALIAS_MAX_LEN {
            alias = alias.chars().take(PROFILE_ALIAS_MAX_LEN).collect();
        }
        let fields = Profile {
            id: String::new(), // filled in below
            alias,
            connection_mode: self.prefs.connection_mode,
            host: self.host.trim().to_string(),
            // Persist the parsed port, falling back to the default rather than
            // saving a 0 the field would reject on the next connect.
            port: self
                .port_str
                .trim()
                .parse::<u16>()
                .ok()
                .filter(|&p| p != 0)
                .unwrap_or(DEFAULT_RDP_PORT),
            username: self.username.trim().to_string(),
            codec: self.prefs.codec,
            perf: self.prefs.perf,
            network: self.prefs.network,
            fullscreen: self.prefs.fullscreen,
            multimon: self.prefs.multimon,
            resolution: self.prefs.resolution,
            show_metrics: self.prefs.show_metrics,
        };
        if let Some(id) = self.selected_profile.clone() {
            if let Some(p) = self.prefs.profiles.iter_mut().find(|p| p.id == id) {
                *p = Profile { id, ..fields };
                save_prefs(&self.prefs);
                return;
            }
        }
        if self.prefs.profiles.len() >= MAX_PROFILES {
            return;
        }
        let id = uuid::Uuid::new_v4().to_string();
        self.selected_profile = Some(id.clone());
        self.profile_alias = fields.alias.clone();
        self.prefs.profiles.push(Profile { id, ..fields });
        save_prefs(&self.prefs);
    }

    fn delete_profile(&mut self, id: &str) {
        if self.selected_profile.as_deref() == Some(id) {
            self.selected_profile = None;
        }
        self.prefs.profiles.retain(|p| p.id != id);
        save_prefs(&self.prefs);
    }

    pub(crate) fn profiles_panel_ui(&mut self, ui: &mut egui::Ui) {
        ui.label(kicker_job("SAVED PROFILES", 10.0, 2.5, KICKER_COL));
        ui.add_space(2.0);
        let mut load: Option<Profile> = None;
        let mut delete: Option<String> = None;
        for p in &self.prefs.profiles {
            ui.horizontal(|ui| {
                let selected = self.selected_profile.as_deref() == Some(p.id.as_str());
                let resp = ui
                    .selectable_label(selected, egui::RichText::new(p.alias.as_str()).size(13.0))
                    .on_hover_text(format!("{}  ·  {}", p.host, p.username));
                if resp.clicked() {
                    load = Some(p.clone());
                }
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    if ui.small_button("✕").clicked() {
                        delete = Some(p.id.clone());
                    }
                });
            });
        }
        if self.prefs.profiles.is_empty() {
            ui.label(
                egui::RichText::new("No profiles yet — fill the form and press Save.")
                    .size(12.0)
                    .color(TEXT_DIM),
            );
        }
        if let Some(p) = load {
            self.load_profile(&p);
        }
        if let Some(id) = delete {
            self.delete_profile(&id);
        }
        ui.add_space(8.0);
        // Buttons hug the right edge; the name field fills the remaining width
        // (a fixed 120px field sat smaller than its own caret/hint — looked odd).
        ui.horizontal(|ui| {
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                let can_save =
                    !self.host.trim().is_empty() || !self.username.trim().is_empty();
                let at_cap = self.selected_profile.is_none()
                    && self.prefs.profiles.len() >= MAX_PROFILES;
                let save_label =
                    if self.selected_profile.is_some() { "Update" } else { "Save" };
                // right_to_left: first added = rightmost.
                // "New" detaches from the loaded profile so Save creates a fresh one.
                if self.selected_profile.is_some() && ui.button("New").clicked() {
                    self.selected_profile = None;
                    self.profile_alias.clear();
                }
                let save_clicked = ui
                    .add_enabled(can_save && !at_cap, egui::Button::new(save_label))
                    .clicked();
                ui.add_sized(
                    vec2(ui.available_width(), 32.0),
                    egui::TextEdit::singleline(&mut self.profile_alias)
                        .margin(Margin::symmetric(10, 8))
                        .font(FontId::proportional(13.0))
                        .hint_text("Profile name"),
                );
                if save_clicked {
                    self.save_profile();
                }
            });
        });
    }
}
