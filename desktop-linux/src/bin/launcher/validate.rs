// ---- input limits (mirror desktop-windows src/lib/config.ts) -----------------
pub(crate) const RDP_USERNAME_MAX_LEN: usize = 255;
pub(crate) const RDP_PASSWORD_MAX_LEN: usize = 256;
pub(crate) const MAX_PROFILES: usize = 20;
pub(crate) const PROFILE_ALIAS_MAX_LEN: usize = 50;

pub(crate) const RDP_DOMAIN_MAX_LEN: usize = 255;

pub(crate) fn has_control_chars(s: &str) -> bool {
    s.chars().any(|c| c.is_control())
}

/// A pool's AD domain (from the lease) is appended to RDP_ARGS as ` /d:<domain>`,
/// and conn splits RDP_ARGS on whitespace. So the domain must be exactly ONE
/// token: no whitespace or control chars, and no leading '/' or '-' that would
/// let it pose as an extra FreeRDP flag.
pub(crate) fn is_valid_rdp_domain(d: &str) -> bool {
    !d.is_empty()
        && d.len() <= RDP_DOMAIN_MAX_LEN
        && !d.starts_with(['/', '-'])
        && !d.chars().any(|c| c.is_whitespace() || c.is_control())
}

/// Octets of a literal dotted-quad IPv4, or None if `s` isn't one.
///
/// HOSTNAMES ARE NOT ACCEPTED, in either connection mode. The relay's minter
/// (`validatePrivateHost`, web/lib/validation.ts) takes literal private IPv4
/// only — a name could resolve to a public address and defeat that guard — so a
/// client that accepted names would just hand the user a server-side 400 with a
/// worse error message. Direct mode matches for consistency: one rule, one
/// failure message, no "works in one mode but not the other".
fn ipv4_octets(s: &str) -> Option<[u8; 4]> {
    // 15 = "255.255.255.255", the longest literal there is.
    if s.is_empty() || s.len() > 15 {
        return None;
    }
    let mut out = [0u8; 4];
    let mut parts = s.split('.');
    for slot in out.iter_mut() {
        let p = parts.next()?;
        // 1-3 digits, and no leading zero (blocks octal-looking "010" tricks —
        // mirrors the server's parser so both sides read an address the same way).
        if p.is_empty() || p.len() > 3 || !p.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        if p.len() > 1 && p.starts_with('0') {
            return None;
        }
        *slot = p.parse::<u16>().ok().filter(|n| *n <= 255)? as u8;
    }
    // Reject a 5th component ("1.2.3.4.5").
    if parts.next().is_some() {
        return None;
    }
    Some(out)
}

pub(crate) fn is_valid_host(s: &str) -> bool {
    ipv4_octets(s).is_some()
}

/// RFC1918, mirroring the server's isPrivateIpv4. Loopback is deliberately NOT
/// private here: from the relay's vantage 127.x is the relay box itself.
/// Checked client-side only so a Relay connect fails with a clear local message
/// instead of a generic server rejection.
pub(crate) fn is_private_host(s: &str) -> bool {
    match ipv4_octets(s) {
        Some([10, ..]) => true,
        Some([172, b, ..]) => (16..=31).contains(&b),
        Some([192, 168, ..]) => true,
        _ => false,
    }
}
