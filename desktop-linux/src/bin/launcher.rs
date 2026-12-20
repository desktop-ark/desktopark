// ============================================================================
// DesktopArk launcher — native egui front-end for the `conn` connector.
//
// The end user sees ONLY Username + Password + a few display/codec toggles.
// The static deployment config (relay URL, target host/port, HMAC secret) is
// read from conn.env (the admin/deploy artifact) and never shown. On Connect we
// spawn the `conn` binary with the env it needs; conn mints the JWS, opens the
// WSS tunnel and launches sdl-freerdp.
//
// Look: port of the "Sign In" design mock —
// animated WebGL ocean (the design's ocean-waves.js fragment shader, ported to
// a glow paint callback; ark and all) behind a dark glass sign-in card.
// Backdrop blur has no egui equivalent, so the card fill is more opaque than
// the design's rgba(6,17,30,0.52). Fonts fall back to egui's built-ins
// (design wants Manrope / IBM Plex Mono; we have no TTFs in-repo to embed).
// ============================================================================

/// Identity-verified reachability probe for pool auto-routing (see probe.rs).
/// Explicit #[path]: a plain `mod probe;` would resolve to src/bin/probe.rs,
/// which Cargo would then build as a SECOND binary target.
#[path = "launcher/probe.rs"]
mod probe;

#[path = "launcher/api.rs"]
mod api;
#[path = "launcher/app.rs"]
mod app;
#[path = "launcher/config.rs"]
mod config;
#[path = "launcher/connect.rs"]
mod connect;
#[path = "launcher/form.rs"]
mod form;
#[path = "launcher/http.rs"]
mod http;
#[path = "launcher/logging.rs"]
mod logging;
#[path = "launcher/ocean.rs"]
mod ocean;
#[path = "launcher/pools.rs"]
mod pools;
#[path = "launcher/pools_panel.rs"]
mod pools_panel;
#[path = "launcher/prefs.rs"]
mod prefs;
#[path = "launcher/profiles.rs"]
mod profiles;
#[path = "launcher/session.rs"]
mod session;
#[path = "launcher/theme.rs"]
mod theme;
#[path = "launcher/validate.rs"]
mod validate;
#[path = "launcher/widgets.rs"]
mod widgets;

use eframe::egui;

use app::Launcher;
use theme::apply_theme;

fn main() -> eframe::Result<()> {
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_inner_size([1100.0, 720.0])
            .with_min_inner_size([760.0, 560.0])
            .with_title("DesktopArk"),
        renderer: eframe::Renderer::Glow,
        ..Default::default()
    };
    eframe::run_native(
        "DesktopArk",
        options,
        Box::new(|cc| {
            apply_theme(&cc.egui_ctx);
            Ok(Box::new(Launcher::new(cc)) as Box<dyn eframe::App>)
        }),
    )
}
