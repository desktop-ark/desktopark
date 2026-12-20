use std::path::{Path, PathBuf};

use crate::api::MintedSession;
use crate::config::audio_available;
use crate::prefs::{Codec, Prefs, Sizing};

/// A loader-path dir that serves Cisco's OpenH264 (the IGEL rw `openh264/` dir or
/// the dev `third_party/openh264/lib`). Dropped from LD_LIBRARY_PATH when OpenH264
/// is off so FreeRDP's dlopen("libopenh264.so.7") can't find it.
pub(crate) fn is_openh264_dir(p: &Path) -> bool {
    p.components().any(|c| c.as_os_str() == "openh264") || p.join("libopenh264.so.7").exists()
}

pub(crate) fn conn_bin() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|e| e.parent().map(|d| d.join("conn")))
        .filter(|p| p.exists())
        .unwrap_or_else(|| PathBuf::from("conn"))
}

pub(crate) fn default_sdl_bin() -> String {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let next = dir.join("sdl-freerdp");
            if next.exists() {
                return next.to_string_lossy().into_owned();
            }
            let built = dir.join("../../build/freerdp/client/SDL/SDL3/sdl-freerdp");
            if built.exists() {
                return built.canonicalize().unwrap_or(built).to_string_lossy().into_owned();
            }
        }
    }
    "sdl-freerdp".to_string()
}

// Dirs holding the vendored runtime libs sdl-freerdp needs on the loader path:
//  - Cisco's libopenh264.so.7 (fetched by build.sh / the installer, never bundled
//    by us — the patent grant only covers Cisco's CDN binary). dlopen'd by soname;
//    if absent the camera H.264 encode fails (deliberately loud — FFmpeg has no
//    LGPL H.264 encoder to silently regress to).
//  - our LGPL-only FFmpeg (libavcodec/libavutil/libswscale, build.sh step 2d).
//    sdl-freerdp links these sonames, which differ from Ubuntu's system build, so
//    a missing dir fails loud instead of silently loading the GPL system libs.
// Deployed: everything sits next to the binaries. Dev: vendored by build.sh under
// third_party/ (exe is target/release/launcher).
pub(crate) fn vendored_lib_dirs() -> Vec<PathBuf> {
    let Some(exe_dir) = std::env::current_exe()
        .ok()
        .and_then(|e| e.parent().map(|d| d.to_path_buf()))
    else {
        return Vec::new();
    };
    let mut dirs = vec![exe_dir.clone()];
    for rel in [
        "../../third_party/openh264/lib",
        "../../third_party/ffmpeg/lib",
    ] {
        let c = exe_dir.join(rel);
        if c.is_dir() {
            dirs.push(c.canonicalize().unwrap_or(c));
        }
    }
    dirs
}

/// `window_size` is the already-resolved `WxH` for a windowed session (see
/// Resolution::size_str) — matches desktop-windows' build_rdp_args signature.
pub(crate) fn build_rdp_args(p: &Prefs, window_size: &str) -> String {
    let mut a: Vec<String> = Vec::new();
    // Connection type FIRST, so FreeRDP's network autodetect doesn't measure
    // the link mid-connect and re-derive the performance flags — see Network.
    a.push(format!("/network:{}", p.network.arg()));
    match p.codec {
        Codec::Progressive => a.push("/gfx:progressive".into()),
        Codec::Rfx => a.push("/gfx:RFX".into()),
        // Advertise AVC444 (implies AVC420 too). The CLIENT just says "I can
        // decode H.264"; full-screen AVC444 vs selective AVC420 (mixed with
        // progressive) is the server's call, with automatic progressive
        // fallback if it can't do AVC.
        Codec::H264 => a.push("/gfx:AVC444".into()),
        Codec::Bitmap => {} // legacy bitmap = no /gfx flag
    }
    if p.multimon {
        // Span the session across ALL local monitors as distinct remote monitors
        // (true multi-mon; implies fullscreen across them). Mutually exclusive
        // with /f, /size, and dynamic/smart sizing — FreeRDP rejects those combos —
        // so the sizing block below is skipped. Mirrors desktop-windows.
        a.push("/multimon".into());
    } else if p.fullscreen {
        a.push("/f".into());
    } else {
        // Windowed: the user-selected resolution (Auto = the local monitor's real
        // size) instead of FreeRDP's tiny 1024x768 default.
        a.push(format!("/size:{window_size}"));
    }
    if !p.multimon {
        match p.sizing {
            Sizing::Dynamic => a.push("+dynamic-resolution".into()),
            Sizing::Smart => a.push("/smart-sizing".into()),
            Sizing::Off => {}
        }
    }
    // Performance tier -> explicit FreeRDP rendering flags.
    for f in p.perf.flags() {
        a.push((*f).to_string());
    }
    // Disable MENU animations (fades/slides) on every tier — this is
    // PERF_DISABLE_MENUANIMATIONS, same as guacd. NOTE: despite mstsc's
    // combined "Menu and window animation" label, on Win10/11 this does NOT
    // disable the min/max WINDOW animation — that's DWM composition, killed by
    // -aero above (the leftover per-profile MinAnimate visual effect has no
    // RDP flag and must be handled on the remote / master image).
    a.push("-menu-anims".into());
    // Speaker (rdpsnd) + mic (audin) over pulse — but ONLY when a pulse server
    // is actually reachable. On endpoints without one the channels fail to open
    // and FreeRDP kills the whole session as a fatal channel error, so we skip
    // them rather than block the connect. See audio_available().
    if audio_available() {
        a.push("/sound:sys:pulse".into());
        a.push("/microphone:sys:pulse".into());
    }
    // Camera redirection (rdpecam DVC, v4l backend) is independent of pulse and
    // driven by the remote app (e.g. Teams) — we just expose the local webcam.
    a.push("/dvc:rdpecam".into());
    // Lab/debug hook: extra FreeRDP args appended LAST so they can override any
    // flag above (FreeRDP's parser applies later occurrences on top). Tokens
    // are whitespace-split (conn.rs splits RDP_ARGS the same way), so values
    // with spaces can't be passed here.
    //   DESKTOPARK_EXTRA_ARGS="/network:auto /log-level:DEBUG"
    if let Ok(extra) = std::env::var("DESKTOPARK_EXTRA_ARGS") {
        for tok in extra.split_whitespace() {
            a.push(tok.to_string());
        }
    }
    a.join(" ")
}

/// What the server hands back for an authorized relay session — the useful parts
/// of desktop-windows' `RdpConnectionInfo`.
/// Everything `launch_session` needs once a target is settled. Built one way by
/// Quick Connect (typed IP) and another by a pool connect (leased desktop).
pub(crate) struct SessionLaunch {
    pub(crate) user: String,
    pub(crate) port: u16,
    pub(crate) direct: bool,
    /// Dial target in direct mode; a log label in relay mode; EMPTY for a pool
    /// desktop, whose address only the server knows.
    pub(crate) host: String,
    pub(crate) minted: Option<MintedSession>,
    /// Server-resolved AD domain for a pool desktop (`None` for typed targets,
    /// where the user writes `DOMAIN\user` in the username field).
    pub(crate) domain: Option<String>,
    /// What the status line calls this session.
    pub(crate) label: String,
}

/// Turn FreeRDP's exit code into something a user can act on.
///
/// The engine encodes WHY a session ended (client/SDL/SDL3/sdl_utils.hpp), and
/// without this every failure looked identical: a window that appeared and
/// vanished, then "Session ended." Returns (message, is_error, clear_password).
///
/// Kept deliberately coarse — the user can act on "wrong password", "locked
/// out", "can't reach it"; the 20 protocol-level distinctions behind those are
/// for the log, which always gets the raw code.
pub(crate) fn session_end_reason(code: i32) -> (String, bool, bool) {
    let m = |s: &str, e: bool, c: bool| (s.to_string(), e, c);
    match code {
        // Normal ends: success, user disconnect/logoff, closed window.
        0 | 1 | 2 | 11 => m("Session ended.", false, false),
        // Credentials the user can fix by retyping.
        132 | 134 | 154 => m("Wrong username or password.", true, true),
        135 => m("That account is locked out.", true, true),
        151 => m("That account is disabled.", true, false),
        148 | 149 | 152 => m(
            "Your Windows password has expired — change it, then try again.",
            true,
            true,
        ),
        144 => m("That account isn't allowed to sign in remotely.", true, false),
        3 | 4 => m("The desktop timed out waiting for sign-in.", true, false),
        5 => m("Your session was taken over by another connection.", false, false),
        // Reachability / transport: nothing about the credentials is wrong.
        131 | 139 | 140 | 141 | 142 | 143 | 147 | 150 => m(
            "Couldn't reach that desktop. Check the network, then try again.",
            true,
            false,
        ),
        // 128 = our own argument bug, not the user's problem — but say something.
        128 | 129 | 130 | 136 | 137 | 138 => {
            m("The session couldn't start. Please try again.", true, false)
        }
        _ => m("The session ended unexpectedly.", true, false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A wrong password must be nameable — the whole point of propagating the
    /// engine's exit code — and a normal disconnect must NOT wipe credentials.
    #[test]
    fn session_end_reasons_are_actionable() {
        for code in [132, 134, 154] {
            let (msg, err, clear) = session_end_reason(code);
            assert!(msg.contains("Wrong username or password"), "code {code}");
            assert!(err && clear, "code {code} should be an error that clears the password");
        }
        // User closed the window / logged off: not an error, keeps the password
        // so an immediate reconnect doesn't mean retyping it.
        for code in [0, 1, 2, 11] {
            let (_, err, clear) = session_end_reason(code);
            assert!(!err && !clear, "code {code} should be a clean end");
        }
        // Unreachable is not a credential problem.
        let (msg, err, clear) = session_end_reason(141);
        assert!(msg.contains("reach"));
        assert!(err && !clear);
    }

    /// Only a windowed session gets /size:; fullscreen and multimon must not.
    #[test]
    fn size_arg_only_when_windowed() {
        let mut p = Prefs::default();
        assert!(build_rdp_args(&p, "2560x1440").contains("/size:2560x1440"));
        p.fullscreen = true;
        assert!(!build_rdp_args(&p, "2560x1440").contains("/size:"));
        p.fullscreen = false;
        p.multimon = true;
        let args = build_rdp_args(&p, "2560x1440");
        assert!(!args.contains("/size:"));
        assert!(args.contains("/multimon"));
    }
}
