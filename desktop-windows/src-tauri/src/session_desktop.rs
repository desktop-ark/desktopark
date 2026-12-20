// ============================================================================
// Desktop (Windows/Linux) session launcher — spawns the bundled sdl-freerdp
// process. Split out of lib.rs so Android (mobile.rs) can provide the same
// command names over aFreeRDP instead. Behaviour unchanged from lib.rs.
// ============================================================================

use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;

use tauri::path::BaseDirectory;
use tauri::{AppHandle, Manager, State};

use crate::{
    has_control_chars, is_valid_host, logging, openh264, tunnel, Prefs, RDP_HOST_MAX_LEN,
    RDP_PASSWORD_MAX_LEN, RDP_USERNAME_MAX_LEN,
};

#[cfg(windows)]
use std::os::windows::process::CommandExt;
/// Spawn the console-subsystem session without flashing a console window.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Default windowed session size — a normal 16:9 monitor size, used when NOT
/// fullscreen so we don't get FreeRDP's tiny 1024x768 (odd-looking) default.
const DEFAULT_WINDOW_SIZE: &str = "1920x1080";

/// Held child = the running sdl-freerdp session process.
#[derive(Default)]
pub(crate) struct ConnState(Mutex<Option<Child>>);

/// Resolve the bundled `sdl-freerdp` engine. Order: explicit env override (dev)
/// -> bundled resource (`bin/<name>`) -> next to our exe -> PATH.
fn resolve_engine_bin(app: &AppHandle, base: &str, env_override: &str) -> PathBuf {
    if let Ok(p) = std::env::var(env_override) {
        let pb = PathBuf::from(&p);
        if !p.is_empty() && pb.exists() {
            return pb;
        }
    }
    let name = format!("{base}{}", std::env::consts::EXE_SUFFIX);
    if let Ok(p) = app
        .path()
        .resolve(format!("bin/{name}"), BaseDirectory::Resource)
    {
        if p.exists() {
            return p;
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let p = dir.join(&name);
            if p.exists() {
                return p;
            }
        }
    }
    PathBuf::from(name)
}

/// Resolve the windowed-session resolution pref to a concrete `WxH`. The fixed
/// choices are matched against a known set so a client-supplied string can never
/// inject extra command-line args; "auto" (and empty/unknown, for back-compat)
/// queries the primary monitor's real resolution, falling back to
/// DEFAULT_WINDOW_SIZE if it can't be determined.
fn resolve_resolution(app: &AppHandle, resolution: &str) -> String {
    match resolution {
        "1280x720" | "1920x1080" | "2560x1440" | "3840x2160" => resolution.to_string(),
        _ => app
            .get_webview_window("main")
            .and_then(|w| w.primary_monitor().ok().flatten())
            .map(|m| {
                let s = m.size();
                format!("{}x{}", s.width, s.height)
            })
            .filter(|s| s.as_str() != "0x0")
            .unwrap_or_else(|| DEFAULT_WINDOW_SIZE.to_string()),
    }
}

/// Map the form toggles to explicit FreeRDP args — identical semantics to the
/// egui launcher's build_rdp_args. `window_size` is the already-resolved `WxH`
/// used for a windowed session (see resolve_resolution).
fn build_rdp_args(p: &Prefs, window_size: &str) -> String {
    let mut a: Vec<String> = Vec::new();
    // Connection type FIRST (before autodetect can measure), now USER-SELECTABLE
    // via the Network toggle so it can be tuned per link. It seeds both FreeRDP's
    // perf baseline AND the server's bitrate budget:
    //   broadband-low  = most conservative (tiny bitrate — can throttle video to a
    //                    crawl even when CPU/bandwidth are idle); animations off.
    //   broadband-high / wan = progressively more headroom.
    //   lan            = most generous (best fps on a low-latency link) BUT its
    //                    baseline re-enables desktop composition + menu/window
    //                    animations; our explicit -aero / -menu-anims below still
    //                    apply on top (later args override the baseline).
    // Validate against the known set so a client-supplied value can't inject extra
    // command-line args.
    let network = match p.network.as_str() {
        "broadband-high" => "broadband-high",
        "wan" => "wan",
        "lan" => "lan",
        "broadband-low" => "broadband-low",
        _ => "lan",
    };
    a.push(format!("/network:{network}"));
    // Transport stall tolerance (FreeRDP /timeout → TcpAckTimeout). The 9s
    // default is too twitchy for a reconnect-with-video over the relay: the
    // initial full-screen refresh can jam the WAN link for multiple seconds
    // (observed arrival gaps up to 6.6s in the perf log) and the engine declared
    // the session dead while the pipe was merely busy. 30s rides out a jam and
    // still fails reasonably fast on a truly dead link.
    a.push("/timeout:30000".into());
    match p.codec.as_str() {
        "rfx" => a.push("/gfx:RFX".into()),
        // Advertise AVC444. Do NOT "optimize" this to AVC420-only — we tried
        // (2026-08-03) and it is a protocol dead end: FreeRDP only advertises
        // the modern v10+ gfx capsets when AVC444 is on (rdpgfx_main.c caps
        // gate), so a 420-only client negotiates legacy caps 8.1, and modern
        // Windows servers refuse AVC there entirely (event 162: version
        // 0x80105, "AVC available: 0" — no H.264 at all, not even windowed).
        // At v10+, AVC-capable implies 444-capable; the bitrate lever for thin
        // pipes is RESOLUTION (444@1080p ≈ the bits of the 420@high-res we
        // wanted), not the codec flavor.
        "h264" => a.push("/gfx:AVC444".into()),
        "bitmap" => {} // legacy bitmap = no /gfx flag
        _ => a.push("/gfx:progressive".into()), // progressive = default
    }
    if p.multimon {
        // Span the session across ALL local monitors as distinct remote monitors
        // (true multi-mon; implies fullscreen across them). Mutually exclusive
        // with dynamic-resolution/smart-sizing, so the sizing block is skipped.
        a.push("/multimon".into());
    } else if p.fullscreen {
        a.push("/f".into());
    } else {
        // Windowed: request the user-selected resolution (Auto = the local
        // monitor's real size; see resolve_resolution) instead of FreeRDP's tiny
        // 1024x768 default. Dynamic-resolution (below) adapts from here on resize.
        a.push(format!("/size:{window_size}"));
    }
    // Display sizing — Dynamic and Smart are mutually exclusive; Off keeps the
    // remote's negotiated resolution. Default (incl. empty) = dynamic. Skipped
    // under /multimon (FreeRDP rejects that combo).
    if !p.multimon {
        match p.sizing.as_str() {
            "smart" => a.push("/smart-sizing".into()),
            "off" => {}
            _ => a.push("+dynamic-resolution".into()),
        }
    }
    // Performance tier -> explicit FreeRDP rendering flags
    // (wallpaper, window-drag, menu-anims, themes, fonts, aero).
    // NOTE: -aero (disable desktop composition) is what actually kills the
    // minimize/maximize WINDOW animation in-session — with composition on (+aero)
    // DWM plays it. So we keep -aero on ALL tiers to disable the animation
    // everywhere; quality still keeps wallpaper/full-window-drag/themes/fonts.
    // Two tiers: Speed (lean) vs Quality (default). Quality keeps the static
    // visuals but no motion cost — outline drag + no desktop composition (so no
    // min/max animation). `_` also covers legacy "balanced" profiles → Quality.
    let perf_flags: &[&str] = match p.perf.as_str() {
        "speed" => &["-wallpaper", "-window-drag", "-themes", "-fonts", "-aero"],
        _ => &["+wallpaper", "-window-drag", "+themes", "+fonts", "-aero"],
    };
    for f in perf_flags {
        a.push((*f).to_string());
    }
    // Disable MENU animations (fades/slides). This is PERF_DISABLE_MENUANIMATIONS,
    // same as guacd. NOTE: despite mstsc's combined "Menu and window animation"
    // label, on Win10/11 this does NOT disable the min/max WINDOW animation — that
    // is the per-profile "Animate windows when minimizing and maximizing" visual
    // effect (HKCU\...\WindowMetrics\MinAnimate), which has no RDP performance flag.
    // Killing it must be done on the remote (ideally baked into the master image).
    a.push("-menu-anims".into());
    // Speaker (rdpsnd) + mic (audin) are always on. Windows auto-selects the
    // winmm backend with bare `/sound` and `/microphone`; Linux/IGEL uses pulse.
    #[cfg(windows)]
    {
        a.push("/sound".into());
        // Mic re-enabled. AAC is now filtered out of audin's advertised formats on
        // Windows (libfreerdp/codec/dsp_ffmpeg.c) because our FFmpeg's native AAC encoder
        // can't open the profile FreeRDP requests — so the server falls back to PCM, which
        // works. Without that filter the AAC open crashed the whole session.
        a.push("/microphone".into());
    }
    #[cfg(not(windows))]
    {
        a.push("/sound:sys:pulse".into());
        a.push("/microphone:sys:pulse".into());
    }
    // Camera redirection (rdpecam DVC), default ON — the remote app (e.g. Teams) drives it;
    // capture backend auto-selects (Media Foundation on Windows, v4l on Linux).
    //
    // KILL SWITCH: DESKTOPARK_CAMERA=0 disables the channel. Kept because of an UNCONFIRMED
    // suspect from one field report: mf-cam-0 flapped connect/close all session on a
    // camera-less client, each attempt spun a server-side H264 Encoder MFT, and ~37s in a
    // server process abort (LSM reason 1067) killed the connection. The A/B was never
    // completed, so causation is unproven — but if short-lived sessions dying ~37s after
    // logon ever recur, flip this off FIRST; it is the ready-made one-variable test.
    if std::env::var("DESKTOPARK_CAMERA").map(|v| v != "0").unwrap_or(true) {
        a.push("/dvc:rdpecam".into());
    }
    a.join(" ")
}

/// Human label for the perf tier (passed to sdl-freerdp for the in-session
/// overlay via DESKTOPARK_PERF_TIER).
fn perf_label(perf: &str) -> &'static str {
    match perf {
        "speed" => "Speed",
        _ => "Quality",
    }
}

// ---- commands ---------------------------------------------------------------

/// Open a session by dialing the target host DIRECTLY — no DMZ relay, no token,
/// no loopback bridge. sdl-freerdp connects straight to `host:port`, so the
/// client must have a route to the target (LAN / internal network). Credentials
/// never leave this process. The caller passes a literal IP. Needs no conn.env.
/// Returns a GENERIC error on failure (details go to the server log only).
#[tauri::command]
pub async fn connect_direct(
    app: AppHandle,
    state: State<'_, ConnState>,
    host: String,
    port: u16,
    username: String,
    password: String,
    prefs: Prefs,
) -> Result<(), String> {
    // --- server-side re-validation (client checks are a UX nicety, not trust) ---
    let user = username.trim().to_string();
    if user.is_empty() || user.len() > RDP_USERNAME_MAX_LEN || has_control_chars(&user) {
        return Err("Invalid username.".into());
    }
    if password.is_empty() || password.len() > RDP_PASSWORD_MAX_LEN || has_control_chars(&password) {
        return Err("Invalid password.".into());
    }
    // IP only (no hostnames) — same rule the relay path uses.
    let host = host.trim().to_string();
    if host.is_empty() || host.len() > RDP_HOST_MAX_LEN || !is_valid_host(&host) {
        return Err("Invalid host.".into());
    }
    if port == 0 {
        return Err("Invalid port.".into());
    }

    let sdl_bin = resolve_engine_bin(&app, "sdl-freerdp", "SDL_FREERDP_BIN");
    let window_size = resolve_resolution(&app, &prefs.resolution);
    let args = build_rdp_args(&prefs, &window_size);
    let openh264_dir = openh264::prepare(prefs.openh264).await;

    // Log the attempt WITHOUT the password. No relay/loopback — sdl-freerdp dials
    // the real target itself.
    eprintln!(
        "[desktop-windows] connect_direct: user={user} target={host}:{port} (no relay) perf={} sdl={}",
        perf_label(&prefs.perf),
        sdl_bin.display()
    );

    let mut cmd = Command::new(&sdl_bin);
    cmd.arg(format!("/v:{host}:{port}"))
        .arg(format!("/u:{user}"))
        .arg(format!("/p:{password}"))
        // The target's RDP TLS is typically self-signed; we can't pre-trust it.
        .arg("/cert:ignore")
        .arg("/t:DesktopArk")
        .env("DESKTOPARK_PERF_TIER", perf_label(&prefs.perf))
        .env("DESKTOPARK_PERF_HUD", if prefs.show_metrics { "1" } else { "0" })
        // Route label for the in-session side panel ("Route: Direct"). Set explicitly
        // on BOTH connect paths so an inherited env value can never lie.
        .env("DESKTOPARK_TRANSPORT", "direct");
    if let Some(dir) = &openh264_dir {
        openh264::apply_to(&mut cmd, dir);
    }

    for a in args.split_whitespace() {
        cmd.arg(a);
    }
    // Rotates the previous session's logs and pins the engine's verbosity; the
    // size caps live in logging.rs.
    logging::attach_session_logging(&mut cmd);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => {
            eprintln!(
                "[desktop-windows] failed to launch {}: {e}",
                sdl_bin.display()
            );
            return Err("Couldn't start the remote desktop session.".into());
        }
    };

    {
        let mut guard = state.0.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(mut old) = guard.take() {
            let _ = old.kill();
            let _ = old.wait();
        }
        *guard = Some(child);
    }

    Ok(())
}

/// Open a session against a SERVER-MINTED tunnel. The web control plane
/// (`/api/desktops/:id/rdp-info` or `/api/tunnel/connect`) enforces entitlement
/// and returns the relay `tunnel_url` + a short-lived `token`; we bind the
/// loopback, launch sdl-freerdp, and bridge — exactly like `connect`, but with
/// NO conn.env self-mint (this is the auth'd, entitlement-gated path).
/// Launch/bridge body mirrors `connect`; kept separate to avoid touching the
/// working self-mint path (TODO: factor the shared launch into a helper).
#[tauri::command]
pub async fn connect_tunnel(
    app: AppHandle,
    state: State<'_, ConnState>,
    tunnel_url: String,
    token: String,
    username: String,
    password: String,
    prefs: Prefs,
) -> Result<(), String> {
    // Re-validate credential inputs server-side (client checks are UX only).
    let user = username.trim().to_string();
    if user.is_empty() || user.len() > RDP_USERNAME_MAX_LEN || has_control_chars(&user) {
        return Err("Invalid username.".into());
    }
    if password.is_empty() || password.len() > RDP_PASSWORD_MAX_LEN || has_control_chars(&password) {
        return Err("Invalid password.".into());
    }
    if tunnel_url.trim().is_empty() || token.trim().is_empty() {
        return Err("Missing tunnel authorization.".into());
    }

    // The relay URL + JWT come from the server; append the token exactly like the
    // self-mint path. No HMAC secret is needed on the client for this flow.
    let ws_url = tunnel::build_ws_url(tunnel_url.trim(), token.trim());

    let sdl_bin = resolve_engine_bin(&app, "sdl-freerdp", "SDL_FREERDP_BIN");
    let window_size = resolve_resolution(&app, &prefs.resolution);
    let args = build_rdp_args(&prefs, &window_size);
    let openh264_dir = openh264::prepare(prefs.openh264).await;
    let (listener, local_port) = tunnel::bind_local().await?;

    eprintln!(
        "[desktop-windows] connect_tunnel: user={user} via server relay; loopback 127.0.0.1:{local_port} perf={} sdl={}",
        perf_label(&prefs.perf),
        sdl_bin.display()
    );

    let mut cmd = Command::new(&sdl_bin);
    cmd.arg(format!("/v:127.0.0.1:{local_port}"))
        .arg(format!("/u:{user}"))
        .arg(format!("/p:{password}"))
        .arg("/cert:ignore")
        .arg("/t:DesktopArk")
        .env("DESKTOPARK_PERF_TIER", perf_label(&prefs.perf))
        // Perf HUD (green metrics strip, top-left) — toggled from the UI. Explicit
        // "0" so it overrides any inherited env when the toggle is off.
        .env("DESKTOPARK_PERF_HUD", if prefs.show_metrics { "1" } else { "0" })
        // Route label for the in-session side panel ("Route: Relay"). Set explicitly
        // on BOTH connect paths so an inherited env value can never lie.
        .env("DESKTOPARK_TRANSPORT", "relay");
    if let Some(dir) = &openh264_dir {
        openh264::apply_to(&mut cmd, dir);
    }

    for a in args.split_whitespace() {
        cmd.arg(a);
    }
    logging::attach_session_logging(&mut cmd);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => {
            eprintln!(
                "[desktop-windows] failed to launch {}: {e}",
                sdl_bin.display()
            );
            return Err("Couldn't start the remote desktop session.".into());
        }
    };

    {
        let mut guard = state.0.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(mut old) = guard.take() {
            let _ = old.kill();
            let _ = old.wait();
        }
        *guard = Some(child);
    }

    tokio::spawn(tunnel::accept_and_bridge(listener, ws_url));

    Ok(())
}

/// Tear down the running session (kills sdl-freerdp; the bridge task then ends).
#[tauri::command]
pub fn disconnect(state: State<'_, ConnState>) -> Result<(), String> {
    let mut guard = state.0.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(mut child) = guard.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
    Ok(())
}

/// Poll whether the native session is still alive; reaps it if it has exited.
#[tauri::command]
pub fn is_connected(state: State<'_, ConnState>) -> bool {
    let mut guard = state.0.lock().unwrap_or_else(|p| p.into_inner());
    match guard.as_mut() {
        Some(child) => match child.try_wait() {
            Ok(Some(_)) => {
                *guard = None;
                false
            }
            Ok(None) => true,
            Err(_) => {
                *guard = None;
                false
            }
        },
        None => false,
    }
}
