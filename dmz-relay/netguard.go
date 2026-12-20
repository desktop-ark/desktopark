// ============================================================================
// Target guard — the relay's own answer to "am I allowed to dial this?"
//
// This replaced a PREFIX REGEX (`^(10\.|192\.168\.|...)`), which was not an
// allowlist at all: `10.attacker.com` and `192.168.1.1.evil.com` both match it,
// and the dialer would then resolve them to whatever public IP the attacker's
// DNS returned. web/lib/validation.ts already range-checks Quick Connect hosts
// properly and its comment claims "the relay enforces the same rule" — this file
// is what finally makes that true.
//
// Two things are enforced here, and the second matters as much as the first:
//
//  1. RANGE CHECK. The destination address must fall inside one of the
//     configured CIDRs. Real parsing, not string prefixes.
//
//  2. PIN THE RESULT. Callers dial the netip.Addr returned here, never the
//     original host string. Validating a name and then handing that name to
//     the dialer (or to guacd, or to FreeRDP) re-resolves it — a second lookup
//     the attacker's DNS can answer differently. That is DNS rebinding, and
//     pinning is the only thing that closes it.
//
// Hostnames stay supported on purpose: RAS/AWS/Azure desktops legitimately
// carry `computerName` / `fqdn` / `serverHost` (see web/lib/providers/
// hostname.ts), so a literal-IP-only rule would break those providers. A name
// is resolved, every answer is range-checked, and the surviving address is what
// we dial.
// ============================================================================

package main

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"time"
)

// defaultAllowlistCIDRs mirrors what the old regex was TRYING to express:
// RFC1918 plus loopback. Loopback stays in for parity with the deployed
// default — the port allowlist is what keeps it uninteresting (nothing the
// relay would want to reach listens on 3389 locally).
const defaultAllowlistCIDRs = "10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,127.0.0.0/8"

// dnsResolveTimeout bounds a single hostname lookup. Short: a target whose DNS
// is slow is a target we are not going to connect to in time anyway.
const dnsResolveTimeout = 5 * time.Second

// targetGuard validates and pins connection destinations.
type targetGuard struct {
	nets     []netip.Prefix
	resolver *net.Resolver
}

func newTargetGuard(nets []netip.Prefix) *targetGuard {
	return &targetGuard{nets: nets, resolver: net.DefaultResolver}
}

// parseAllowlistCIDRs parses a comma-separated CIDR list. Every entry must be a
// valid prefix — a typo silently dropping a range would either lock out real
// desktops or, worse, quietly widen what we accept.
func parseAllowlistCIDRs(s string) ([]netip.Prefix, error) {
	var out []netip.Prefix
	for _, raw := range strings.Split(s, ",") {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		p, err := netip.ParsePrefix(raw)
		if err != nil {
			return nil, fmt.Errorf("invalid CIDR %q: %w", raw, err)
		}
		out = append(out, p.Masked())
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("must contain at least one CIDR")
	}
	return out, nil
}

// allows reports whether addr sits inside any configured prefix.
func (g *targetGuard) allows(addr netip.Addr) bool {
	addr = addr.Unmap() // ::ffff:10.0.0.5 must range-check as 10.0.0.5
	for _, p := range g.nets {
		if p.Contains(addr) {
			return true
		}
	}
	return false
}

// resolveTarget turns a token's host claim into a single vetted address.
//
// A literal IP is range-checked directly. A hostname is resolved and every
// answer is range-checked; the first allowed one wins and any others are
// reported so a half-public DNS answer is visible in the log rather than
// silently tolerated.
//
// The returned Addr is what the caller MUST dial. Returning the host string
// would reopen the rebinding hole this function exists to close.
func (g *targetGuard) resolveTarget(ctx context.Context, host string) (netip.Addr, error) {
	host = strings.TrimSpace(host)
	if host == "" {
		return netip.Addr{}, fmt.Errorf("empty host")
	}

	// Literal IP: no DNS involved, so there is nothing to pin — just range-check.
	if addr, err := netip.ParseAddr(host); err == nil {
		addr = addr.Unmap()
		if !g.allows(addr) {
			return netip.Addr{}, fmt.Errorf("address %s is outside the allowed ranges", addr)
		}
		return addr, nil
	}

	// Hostname. Reject anything that isn't plausibly a DNS name before we hand
	// it to the resolver.
	if err := validateDNSName(host); err != nil {
		return netip.Addr{}, err
	}

	lookupCtx, cancel := context.WithTimeout(ctx, dnsResolveTimeout)
	defer cancel()

	addrs, err := g.resolver.LookupNetIP(lookupCtx, "ip", host)
	if err != nil {
		return netip.Addr{}, fmt.Errorf("lookup failed: %w", err)
	}
	if len(addrs) == 0 {
		return netip.Addr{}, fmt.Errorf("lookup returned no addresses")
	}

	var chosen netip.Addr
	var rejected []string
	for _, a := range addrs {
		a = a.Unmap()
		if g.allows(a) {
			if !chosen.IsValid() {
				chosen = a
			}
			continue
		}
		rejected = append(rejected, a.String())
	}

	if !chosen.IsValid() {
		return netip.Addr{}, fmt.Errorf("resolved only to disallowed addresses: %s", strings.Join(rejected, ","))
	}
	if len(rejected) > 0 {
		// Not fatal — we pinned an allowed address and that is what gets dialed —
		// but a name answering with both private and public records is worth
		// seeing, because it is exactly what a rebinding attempt looks like.
		logLine("warn", fmt.Sprintf("host %q resolved to disallowed addresses alongside %s: %s", host, chosen, strings.Join(rejected, ",")), nil)
	}
	return chosen, nil
}

// validateDNSName applies conservative syntax rules to a name before it reaches
// the resolver. Keeps obviously-hostile values (spaces, embedded scheme, path,
// credentials) out of the lookup path.
func validateDNSName(host string) error {
	if len(host) > 253 {
		return fmt.Errorf("hostname too long")
	}
	for _, r := range host {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9':
		case r == '-' || r == '.' || r == '_':
		default:
			return fmt.Errorf("hostname contains an illegal character")
		}
	}
	if strings.HasPrefix(host, ".") || strings.HasSuffix(host, ".") || strings.Contains(host, "..") {
		return fmt.Errorf("malformed hostname")
	}
	return nil
}

// prefixesString renders the allowlist for the startup banner.
func prefixesString(nets []netip.Prefix) string {
	out := make([]string, 0, len(nets))
	for _, p := range nets {
		out = append(out, p.String())
	}
	return strings.Join(out, ",")
}
