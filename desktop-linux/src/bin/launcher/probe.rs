// ============================================================================
// Identity-verified reachability probe for pool auto-routing.
//
// Port of desktop-windows/src-tauri/src/probe.rs — same wire format, same
// identity model, same verdicts. Keep the two in step: a difference here is a
// difference in what "provably the leased desktop" means on one platform.
//
// Answers ONE question before a pool session dials direct: is the machine at
// host:port reachable AND provably the desktop we just leased? It speaks just
// enough RDP to get TLS started (X.224 negotiation requesting PROTOCOL_SSL),
// completes the handshake WITHOUT chain verification (pool desktops present
// Windows' self-signed RDP cert — there is no chain), reads the presented
// certificate, and checks its CN against the leased desktop's name. NO
// credentials are ever sent — the probe stops before NLA, so a rogue listener
// learns nothing and harvests nothing.
//
// Identity model: the desktop name is a per-lease random secret (ARK-XXXXX,
// delivered over authenticated HTTPS, destroyed with the ephemeral clone). The
// server must present its cert FIRST, so an impostor gets one blind guess at a
// name it cannot know. That is why CN matching suffices and per-desktop
// thumbprint pinning was rejected.
//
// Every non-verified outcome is a verdict, never an error — the caller's
// contract is "silently fall back to the relay".
// ============================================================================

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

/// Clamp bounds for the probe timeout, mirroring the Windows side.
const PROBE_TIMEOUT_MIN: Duration = Duration::from_millis(100);
const PROBE_TIMEOUT_MAX: Duration = Duration::from_millis(5_000);

/// TPKT + X.224 Connection Request + RDP_NEG_REQ asking for PROTOCOL_SSL (TLS).
/// [MS-RDPBCGR] 2.2.1.1 — the fixed 19-byte client opener; the server answers
/// with RDP_NEG_RSP (type 0x02 at offset 11) or RDP_NEG_FAILURE (type 0x03).
const X224_TLS_NEG_REQ: [u8; 19] = [
    0x03, 0x00, 0x00, 0x13, 0x0E, 0xE0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x08, 0x00, 0x01,
    0x00, 0x00, 0x00,
];

pub struct ProbeOutcome {
    /// true = reachable AND the presented cert names the expected desktop.
    pub verified: bool,
    /// Short diagnostic for the local log — never shown in the UI.
    pub reason: String,
}

fn not_verified(reason: impl Into<String>) -> ProbeOutcome {
    ProbeOutcome {
        verified: false,
        reason: reason.into(),
    }
}

/// CN matches when it IS the expected machine name, or is that name plus any
/// domain suffix ("ARK-X" matches "ARK-X.corp.local"). Label-boundary, so
/// "ARK-X2" can never match "ARK-X". Case-insensitive — DNS and AD names are.
fn name_matches(cn: &str, expected: &str) -> bool {
    let cn = cn.trim();
    let expected = expected.trim();
    if expected.is_empty() || cn.len() < expected.len() || !cn.is_char_boundary(expected.len()) {
        return false;
    }
    let (head, tail) = cn.split_at(expected.len());
    head.eq_ignore_ascii_case(expected) && (tail.is_empty() || tail.starts_with('.'))
}

/// Pull every CN (OID 2.5.4.3) string out of a DER certificate by scanning for
/// the OID's fixed encoding and reading the value TLV that follows. Deliberately
/// tiny instead of a full X.509 parser: we need exactly one attribute, and the
/// scan staying loose (it also sees issuer CNs) costs nothing — a forged ISSUER
/// naming the desktop still requires knowing the random name, which is the
/// entire defense.
fn extract_cns(der: &[u8]) -> Vec<String> {
    const CN_OID: [u8; 5] = [0x06, 0x03, 0x55, 0x04, 0x03];
    let mut out = Vec::new();
    let mut i = 0usize;
    while i + CN_OID.len() < der.len() {
        if der[i..i + CN_OID.len()] != CN_OID {
            i += 1;
            continue;
        }
        let mut j = i + CN_OID.len();
        // Value TLV: UTF8String / PrintableString / TeletexString / IA5String.
        let tag = der[j];
        if matches!(tag, 0x0C | 0x13 | 0x14 | 0x16) {
            j += 1;
            if j < der.len() {
                let (len, adv) = match der[j] {
                    l if l < 0x80 => (l as usize, 1usize),
                    0x81 if j + 1 < der.len() => (der[j + 1] as usize, 2),
                    0x82 if j + 2 < der.len() => {
                        (((der[j + 1] as usize) << 8) | der[j + 2] as usize, 3)
                    }
                    _ => (0, 0),
                };
                if adv > 0 && len > 0 {
                    let start = j + adv;
                    if let Some(bytes) = der.get(start..start + len) {
                        if let Ok(s) = std::str::from_utf8(bytes) {
                            out.push(s.to_string());
                        }
                    }
                }
            }
        }
        i += CN_OID.len();
    }
    out
}

/// Probe `host:port` and report whether it is provably the leased desktop.
/// Blocking and bounded by `timeout` per I/O step; every runtime outcome —
/// unreachable, refused, wrong machine — is a `verified: false` verdict so the
/// pool flow can fall back to the relay without special-casing.
pub fn rdp_identity(host: &str, port: u16, expected_name: &str, timeout: Duration) -> ProbeOutcome {
    let timeout = timeout.clamp(PROBE_TIMEOUT_MIN, PROBE_TIMEOUT_MAX);
    let addr: SocketAddr = match host.parse::<std::net::IpAddr>() {
        Ok(ip) => SocketAddr::new(ip, port),
        Err(_) => return not_verified("invalid address"),
    };
    let mut stream = match TcpStream::connect_timeout(&addr, timeout) {
        Ok(s) => s,
        Err(e) => return not_verified(format!("tcp: {e}")),
    };
    // Bound every subsequent read/write so a black-holing middlebox can't hang
    // the connect flow much past the probe budget.
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let _ = stream.set_nodelay(true);

    if let Err(e) = stream.write_all(&X224_TLS_NEG_REQ) {
        return not_verified(format!("neg send: {e}"));
    }
    // 19-byte RDP_NEG_RSP expected; anything under 12 can't carry the type byte
    // and means "not RDP" (or a server too old to negotiate TLS at all).
    let mut resp = [0u8; 19];
    let mut got = 0usize;
    while got < resp.len() {
        match stream.read(&mut resp[got..]) {
            Ok(0) => break,
            Ok(n) => got += n,
            Err(_) => break,
        }
    }
    if got < 12 {
        return not_verified("no rdp negotiation response");
    }
    if resp[11] == 0x03 {
        return not_verified("server refused TLS negotiation");
    }

    let connector = match native_tls::TlsConnector::builder()
        // The RDP listener presents Windows' self-signed machine cert; there is
        // no chain to verify. Identity is established by the CN check below.
        .danger_accept_invalid_certs(true)
        .danger_accept_invalid_hostnames(true)
        .build()
    {
        Ok(c) => c,
        Err(e) => return not_verified(format!("tls init: {e}")),
    };
    let tls = match connector.connect(host, stream) {
        Ok(t) => t,
        Err(e) => return not_verified(format!("tls handshake: {e}")),
    };
    let der = match tls.peer_certificate() {
        Ok(Some(cert)) => match cert.to_der() {
            Ok(d) => d,
            Err(e) => return not_verified(format!("cert read: {e}")),
        },
        Ok(None) => return not_verified("no certificate presented"),
        Err(e) => return not_verified(format!("cert read: {e}")),
    };
    // Dropping the TLS stream closes the socket pre-NLA; the guest just sees an
    // abandoned handshake, which RDP listeners shrug off silently.
    drop(tls);

    let cns = extract_cns(&der);
    if cns.is_empty() {
        return not_verified("certificate has no CN");
    }
    match cns.iter().find(|cn| name_matches(cn, expected_name)) {
        Some(cn) => ProbeOutcome {
            verified: true,
            reason: format!("CN {cn}"),
        },
        None => not_verified(format!("CN mismatch (got {})", cns.join(", "))),
    }
}

#[cfg(test)]
mod tests {
    use super::name_matches;

    #[test]
    fn matches_exact_and_domain_suffix_only() {
        assert!(name_matches("ARK-7F3K2", "ARK-7F3K2"));
        assert!(name_matches("ark-7f3k2.corp.local", "ARK-7F3K2")); // case-insensitive
        assert!(!name_matches("ARK-7F3K22", "ARK-7F3K2")); // label boundary
        assert!(!name_matches("EVIL-ARK-7F3K2", "ARK-7F3K2")); // no prefix match
        assert!(!name_matches("ARK-7F3K2", "")); // empty expectation never matches
    }
}
