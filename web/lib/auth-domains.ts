// ============================================================================
// Email-domain allowlist for sign-in (SERVER-SIDE gate).
//
// Only identities whose email domain is in ALLOWED_EMAIL_DOMAINS may sign in.
// Comma-separated, case-insensitive, leading "@" optional:
//   ALLOWED_EMAIL_DOMAINS="acme.com, contoso.co.uk"
//
// Policy: FAIL CLOSED + LOUD. If the var is missing/empty we deny EVERY sign-in
// and log why — we never silently fall back to "allow everyone".
// Subdomains of an allowed domain are accepted (mail.acme.com ⊂ acme.com) via a
// dot-boundary check, so "evil-acme.com" never matches "acme.com".
// ============================================================================

let _cached: string[] | null = null;

/** Parse + normalize ALLOWED_EMAIL_DOMAINS once per runtime instance. */
function allowedDomains(): string[] {
  if (_cached) return _cached;
  const raw = process.env.ALLOWED_EMAIL_DOMAINS ?? "";
  _cached = raw
    .split(",")
    .map((d) => d.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);
  return _cached;
}

/**
 * True if the email's domain is on the allowlist. Fails closed on missing
 * config, malformed email, or non-matching domain.
 */
export function isEmailDomainAllowed(email: string | null | undefined): boolean {
  const domains = allowedDomains();
  if (domains.length === 0) {
    console.error(
      "[AUTH] ALLOWED_EMAIL_DOMAINS is not configured — denying all sign-ins (fail-closed). " +
        "Set it to a comma-separated domain list to enable login."
    );
    return false;
  }

  const addr = String(email ?? "").trim().toLowerCase();
  const at = addr.lastIndexOf("@");
  if (at < 0 || at === addr.length - 1) return false;
  const domain = addr.slice(at + 1);

  return domains.some((d) => domain === d || domain.endsWith(`.${d}`));
}

// ============================================================================
// Entra tenant allowlist (SERVER-SIDE gate, checked BEFORE the email domain).
//
// The email claim is NOT proof of ownership: any Entra tenant admin can give a
// user ANY email address ("nOAuth"). So a multi-tenant sign-in must also come
// from a tenant we trust. Only identities whose `tid` claim is listed in
// ALLOWED_ENTRA_TENANT_IDS may sign in with Microsoft:
//   ALLOWED_ENTRA_TENANT_IDS="<tenant-guid>, <tenant-guid>"
//
// FAIL CLOSED + LOUD: missing/empty var → every Microsoft sign-in is denied.
// ============================================================================

let _tenantCache: string[] | null = null;

function allowedTenantIds(): string[] {
  if (_tenantCache) return _tenantCache;
  const raw = process.env.ALLOWED_ENTRA_TENANT_IDS ?? "";
  _tenantCache = raw
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  return _tenantCache;
}

/** True if the Entra tenant id (`tid` claim) is on the allowlist. Fails closed. */
export function isEntraTenantAllowed(tid: unknown): boolean {
  const tenants = allowedTenantIds();
  if (tenants.length === 0) {
    console.error(
      "[AUTH] ALLOWED_ENTRA_TENANT_IDS is not configured — denying all Microsoft sign-ins (fail-closed). " +
        "Set it to a comma-separated list of trusted Entra tenant IDs."
    );
    return false;
  }
  if (typeof tid !== "string" || !tid.trim()) return false;
  return tenants.includes(tid.trim().toLowerCase());
}
