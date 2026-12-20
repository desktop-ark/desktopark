use std::path::PathBuf;

use eframe::egui;
use serde::{Deserialize, Serialize};

use crate::config::DEFAULT_RDP_PORT;

// ---- enums for the toggles --------------------------------------------------
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub(crate) enum Codec {
    Progressive,
    Rfx,
    /// DEFAULT since 0.2.0+3: AVC444 via OpenH264/LGPL-FFmpeg. Best motion
    /// quality per bit of the four, and the server silently falls back to
    /// progressive when it can't do AVC — so this is a ceiling, not a demand.
    #[default]
    H264,
    Bitmap,
}

/// Server-side performance tier — a preset of FreeRDP rendering-reduction
/// flags (wallpaper, full-window-drag, themes, font smoothing, desktop
/// composition). Two tiers: Speed (lean) vs Quality (default). Quality keeps
/// the static visuals but drops the motion cost — outline drag, no desktop
/// composition. -aero (disable composition) is what actually kills the remote
/// min/max WINDOW animation (with composition on, DWM plays it), so it stays
/// off on BOTH tiers; menu animations are likewise always off (pushed
/// unconditionally in build_rdp_args).
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub(crate) enum Perf {
    /// Everything off — snappiest, plainest desktop.
    Speed,
    /// Static looks on (wallpaper/themes/fonts), motion cost off. Legacy
    /// "Balanced" prefs from older builds deserialize here too.
    #[default]
    #[serde(alias = "Balanced")]
    Quality,
}

impl Perf {
    /// Human label for the tier, surfaced in the in-session overlay (passed to
    /// sdl-freerdp via DESKTOPARK_PERF_TIER). This is the single source of truth
    /// for the tier name — the client just displays whatever we send.
    pub(crate) fn label(self) -> &'static str {
        match self {
            Perf::Speed => "Speed",
            Perf::Quality => "Quality",
        }
    }

    /// Explicit FreeRDP performance flags for this tier (order: wallpaper,
    /// full-window-drag, themes, font-smoothing, desktop-comp). Menu
    /// animations are disabled unconditionally in build_rdp_args.
    pub(crate) fn flags(self) -> &'static [&'static str] {
        match self {
            Perf::Speed => &["-wallpaper", "-window-drag", "-themes", "-fonts", "-aero"],
            Perf::Quality => &["+wallpaper", "-window-drag", "+themes", "+fonts", "-aero"],
        }
    }
}

/// RDP connection type (`/network:`) — seeds FreeRDP's perf-flag baseline AND
/// the server's bitrate budget. This is NOT just the perf flags in disguise:
/// pinning broadband-low throttled video to ~1fps even with idle CPU and
/// bandwidth. Our explicit perf flags still apply on top (later args override
/// the baseline), so lan's animation-heavy baseline is safe.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize, Default)]
pub(crate) enum Network {
    /// Most conservative bitrate — smoothest on a slow/lossy link, but
    /// throttles video hard.
    BroadbandLow,
    /// Moderate bitrate budget — a balanced step up from BB Low.
    BroadbandHigh,
    /// High-bandwidth, latency-tolerant profile for remote links.
    /// DEFAULT since 0.2.0+3: endpoints reach desktops through the relay as
    /// often as over the LAN, and wan's latency tolerance costs little on a
    /// fast link while lan's assumptions hurt badly on a slow one.
    #[default]
    Wan,
    /// Most headroom / best fps on a low-latency link.
    Lan,
}

impl Network {
    pub(crate) fn arg(self) -> &'static str {
        match self {
            Network::BroadbandLow => "broadband-low",
            Network::BroadbandHigh => "broadband-high",
            Network::Wan => "wan",
            Network::Lan => "lan",
        }
    }
}

/// Display sizing strategy — mutually exclusive. Off is leanest: keep the
/// negotiated resolution, no client-side scaling and no dynamic-resolution
/// channel (Smart = scaling cost; Dynamic = extra channel + adapts on
/// resize). No UI control (matches the Windows launcher) — the pref is still
/// honoured if set in launcher.json.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub(crate) enum Sizing {
    Dynamic,
    Smart,
    #[default]
    Off,
}

/// Requested remote desktop resolution for a WINDOWED session — ignored under
/// Fullscreen / All-monitors, which derive their size from the monitor(s).
/// Auto matches the local monitor; the rest are fixed common sizes. Mirrors
/// desktop-windows' `Resolution` union (same five choices, same labels) and,
/// like there, is resolved to a concrete `WxH` here — no client-supplied string
/// ever reaches the FreeRDP command line verbatim.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize, Default)]
pub(crate) enum Resolution {
    #[default]
    Auto,
    #[serde(rename = "1280x720")]
    R720,
    #[serde(rename = "1920x1080")]
    R1080,
    #[serde(rename = "2560x1440")]
    R1440,
    #[serde(rename = "3840x2160")]
    R2160,
}

impl Resolution {
    /// Concrete `WxH` for `/size:`. `monitor` is the local monitor in PHYSICAL
    /// pixels (see monitor_size_px) and is used only by Auto; DEFAULT_WINDOW_SIZE
    /// covers the case where the windowing backend can't report one.
    pub(crate) fn size_str(self, monitor: Option<(u32, u32)>) -> String {
        match self {
            Resolution::R720 => "1280x720".to_string(),
            Resolution::R1080 => "1920x1080".to_string(),
            Resolution::R1440 => "2560x1440".to_string(),
            Resolution::R2160 => "3840x2160".to_string(),
            Resolution::Auto => match monitor {
                Some((w, h)) if w > 0 && h > 0 => format!("{w}x{h}"),
                _ => DEFAULT_WINDOW_SIZE.to_string(),
            },
        }
    }
}

/// Windowed-mode fallback desktop size (fullscreen off) when Auto can't read the
/// monitor: a normal monitor-sized desktop instead of FreeRDP's tiny 1024x768
/// default. See Resolution::size_str.
const DEFAULT_WINDOW_SIZE: &str = "1920x1080";

/// The local monitor's size in PHYSICAL pixels — what the remote desktop should
/// actually be sized to. egui reports `monitor_size` in LOGICAL points, so it's
/// scaled by pixels-per-point here; on a HiDPI panel the two differ and Auto
/// would otherwise request a desktop at a fraction of the real resolution.
/// (desktop-windows gets physical pixels straight from Tauri's `monitor.size()`.)
pub(crate) fn monitor_size_px(ctx: &egui::Context) -> Option<(u32, u32)> {
    let logical = ctx.input(|i| i.viewport().monitor_size)?;
    let ppp = ctx.pixels_per_point();
    let (w, h) = ((logical.x * ppp).round(), (logical.y * ppp).round());
    (w >= 1.0 && h >= 1.0).then_some((w as u32, h as u32))
}

/// Whether a session tunnels through the DMZ relay or dials the target directly
/// on the local network. Relay = the default path (works anywhere the relay is
/// reachable). Direct = no relay/token/loopback — conn dials host:port itself
/// (RDP_DIRECT=1); LAN / internal-IP only (the client needs a route to the
/// host). Mirrors the Windows launcher's connection-mode toggle.
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub(crate) enum ConnectionMode {
    #[default]
    Relay,
    Direct,
    /// Pick from the pools this Windows account is entitled to; the server
    /// assigns the desktop. No target to type — mirrors desktop-windows'
    /// third ConnectMode rather than living in a side panel.
    Pools,
}

/// A saved connection preset: name + target (host/port) + username + display
/// prefs. Passwords are NEVER stored. Mirrors desktop-windows' Profile
/// (localStorage there; part of launcher.json here).
#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Profile {
    pub(crate) id: String,
    pub(crate) alias: String,
    /// Relay vs direct connection path. `#[serde(default)]` on the struct means
    /// profiles saved before direct mode existed load as Relay.
    pub(crate) connection_mode: ConnectionMode,
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: String,
    pub(crate) codec: Codec,
    pub(crate) perf: Perf,
    pub(crate) network: Network,
    pub(crate) fullscreen: bool,
    /// Span the session across ALL local monitors (FreeRDP /multimon). Overrides
    /// fullscreen. `#[serde(default)]` on the struct means profiles saved before
    /// this field existed load as single-monitor.
    pub(crate) multimon: bool,
    /// Windowed remote-desktop resolution; profiles saved before this existed
    /// load as Auto. Ignored under fullscreen/multimon.
    pub(crate) resolution: Resolution,
    pub(crate) show_metrics: bool,
}

impl Default for Profile {
    fn default() -> Self {
        Self {
            id: String::new(),
            alias: String::new(),
            connection_mode: ConnectionMode::default(),
            host: String::new(),
            port: DEFAULT_RDP_PORT,
            username: String::new(),
            codec: Codec::default(),
            perf: Perf::default(),
            network: Network::default(),
            fullscreen: false,
            multimon: false,
            resolution: Resolution::default(),
            show_metrics: false,
        }
    }
}

// ---- persisted user prefs (toggles + recent usernames) ----------------------
#[derive(Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Prefs {
    pub(crate) codec: Codec,
    pub(crate) fullscreen: bool,
    /// Span the session across ALL local monitors (FreeRDP /multimon). Mutually
    /// exclusive with fullscreen/sizing — see build_rdp_args.
    pub(crate) multimon: bool,
    pub(crate) sizing: Sizing,
    /// Windowed remote-desktop resolution (see Resolution). Struct-level
    /// `#[serde(default)]` means prefs saved before this existed load as Auto.
    pub(crate) resolution: Resolution,
    pub(crate) perf: Perf,
    pub(crate) network: Network,
    /// Relay (through the DMZ) vs Direct (dial the target on the LAN).
    pub(crate) connection_mode: ConnectionMode,
    /// Show the perf HUD (green metrics strip, top-left of the session window).
    pub(crate) show_metrics: bool,
    /// Use Cisco's OpenH264 (fetched from Cisco by fetch-openh264.sh / build.sh).
    /// Cisco's binary license requires the user can turn it off and on; the
    /// checkbox sits next to OPENH264_ATTRIBUTION. Device-level: profiles never
    /// change it. Absent (old prefs) = on, via the struct-level serde default.
    pub(crate) openh264: bool,
    /// Schema version of this file — drives the one-time default migration.
    #[serde(default)]
    pref_version: u32,
    /// Chosen relay endpoint id, or None = let the server pick its default.
    /// Kept across restarts: it's a property of WHERE the device sits.
    #[serde(default)]
    pub(crate) relay_endpoint_id: Option<String>,
    pub(crate) recent_users: Vec<String>,
    /// Saved connection presets (never store passwords).
    pub(crate) profiles: Vec<Profile>,
}

impl Default for Prefs {
    fn default() -> Self {
        Self {
            codec: Codec::default(),
            fullscreen: false,
            // Single-monitor by default; the user opts into spanning all monitors.
            multimon: false,
            // Leanest sizing: keep the negotiated resolution (old prefs'
            // dynamic_resolution/smart_sizing keys are ignored on load).
            sizing: Sizing::default(),
            // Auto = match the local monitor for windowed sessions (replaces the
            // old hardcoded 1920x1080). Ignored under fullscreen/multimon.
            resolution: Resolution::default(),
            perf: Perf::default(),
            // LAN = most bitrate headroom (best fps on a low-latency link).
            // Previously no /network: was passed at all, leaving FreeRDP's
            // mid-connect autodetect to pick the profile.
            network: Network::default(),
            connection_mode: ConnectionMode::default(),
            // Perf HUD off by default (customer-facing since 0.2.0+2) — the
            // toggle in the form re-enables it for diagnosis.
            show_metrics: false,
            // On by default; the user (or admin, DESKTOPARK_OPENH264=0) can turn it off.
            openh264: true,
            pref_version: PREFS_VERSION,
            relay_endpoint_id: None,
            recent_users: Vec::new(),
            profiles: Vec::new(),
        }
    }
}

fn prefs_path() -> PathBuf {
    let dir = dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("desktopark");
    let _ = std::fs::create_dir_all(&dir);
    dir.join("launcher.json")
}

/// Bump when a default changes that SHOULD reach devices already in the field.
/// Saved prefs otherwise win forever, so a device that ran an older build keeps
/// its old codec/network/HUD no matter what the new defaults say — including
/// every IGEL that has already connected once.
const PREFS_VERSION: u32 = 1;

pub(crate) fn load_prefs() -> Prefs {
    let mut p: Prefs = std::fs::read_to_string(prefs_path())
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    if p.pref_version < PREFS_VERSION {
        // v1 (0.2.0+3): H.264 + WAN + HUD off became the defaults. Only these
        // three are reset — anything the user chose deliberately elsewhere
        // (profiles, resolution, recent users) is left alone.
        p.codec = Codec::default();
        p.network = Network::default();
        p.show_metrics = false;
        p.pref_version = PREFS_VERSION;
        save_prefs(&p);
    }
    p
}

pub(crate) fn save_prefs(p: &Prefs) {
    if let Ok(s) = serde_json::to_string_pretty(p) {
        let _ = std::fs::write(prefs_path(), s);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A launcher.json written before `resolution` (and `multimon`) existed must
    /// still load, with the new keys taking their defaults rather than failing the
    /// whole parse and silently resetting every other pref.
    #[test]
    fn old_prefs_load_with_default_resolution() {
        let old = r#"{
            "codec": "Progressive",
            "fullscreen": false,
            "sizing": "Off",
            "perf": "Quality",
            "network": "BroadbandHigh",
            "connection_mode": "Relay",
            "show_metrics": true,
            "recent_users": ["jdoe"],
            "profiles": []
        }"#;
        let p: Prefs = serde_json::from_str(old).expect("old prefs must still parse");
        assert_eq!(p.resolution, Resolution::Auto);
        assert!(!p.multimon);
        // Untouched keys must survive the migration.
        assert_eq!(p.network, Network::BroadbandHigh);
        assert_eq!(p.recent_users, vec!["jdoe".to_string()]);
    }

    /// Resolution round-trips as the human-readable size, so launcher.json stays
    /// readable/hand-editable.
    #[test]
    fn resolution_serializes_as_size() {
        let json = serde_json::to_string(&Resolution::R1440).unwrap();
        assert_eq!(json, "\"2560x1440\"");
        let back: Resolution = serde_json::from_str("\"2560x1440\"").unwrap();
        assert_eq!(back, Resolution::R1440);
    }

    /// Fixed sizes ignore the monitor; Auto follows it and falls back when the
    /// backend reports nothing.
    #[test]
    fn resolution_resolves_to_concrete_size() {
        assert_eq!(Resolution::R720.size_str(Some((3840, 2160))), "1280x720");
        assert_eq!(Resolution::Auto.size_str(Some((2560, 1440))), "2560x1440");
        assert_eq!(Resolution::Auto.size_str(None), DEFAULT_WINDOW_SIZE);
        assert_eq!(Resolution::Auto.size_str(Some((0, 0))), DEFAULT_WINDOW_SIZE);
    }
}
