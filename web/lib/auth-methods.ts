// ============================================================================
// Which sign-in methods this instance offers — read once from env.
//
// Each method is switched on by its OWN explicit config. A half-configured
// method throws, and so does an instance with no method at all: we never
// silently fall back to some other way in.
//
//   Microsoft Entra ID: AUTH_MICROSOFT_CLIENT_ID + _CLIENT_SECRET + _TENANT_ID
//                       + ALLOWED_ENTRA_TENANT_IDS
//   Local accounts:     AUTH_LOCAL_LOGIN_ENABLED=true
//
// LOCAL LOGIN IS FOR INTERNAL ADMIN USE ONLY. Never expose an instance with
// AUTH_LOCAL_LOGIN_ENABLED=true to the public internet.
//
// No DB / Node-only imports — safe to import from server components.
// ============================================================================

function resolveMicrosoft(): boolean {
  const id = process.env.AUTH_MICROSOFT_CLIENT_ID;
  if (!id) return false;
  // No silent fallback to the multi-tenant "common" authority: that would let
  // ANY Entra tenant attempt sign-in, with only the domain allowlist in the way.
  if (!process.env.AUTH_MICROSOFT_CLIENT_SECRET || !process.env.AUTH_MICROSOFT_TENANT_ID) {
    throw new Error(
      "Microsoft sign-in is half-configured: AUTH_MICROSOFT_CLIENT_ID is set but AUTH_MICROSOFT_CLIENT_SECRET and/or AUTH_MICROSOFT_TENANT_ID are not"
    );
  }
  // The `tid` allowlist is what actually stops another tenant's admin from
  // minting a user with one of OUR email addresses (nOAuth). Throw at startup
  // rather than deny every sign-in at runtime with no obvious cause.
  if (!process.env.ALLOWED_ENTRA_TENANT_IDS?.trim()) {
    throw new Error(
      "Microsoft sign-in requires ALLOWED_ENTRA_TENANT_IDS (comma-separated trusted Entra tenant GUIDs)"
    );
  }
  return true;
}

function resolveLocal(): boolean {
  const raw = process.env.AUTH_LOCAL_LOGIN_ENABLED;
  if (raw === undefined || raw === "" || raw === "false") return false;
  if (raw !== "true") {
    throw new Error('AUTH_LOCAL_LOGIN_ENABLED must be "true" or "false"');
  }
  return true;
}

export const AUTH_METHODS = {
  microsoft: resolveMicrosoft(),
  local: resolveLocal(),
} as const;

// `next build` imports this module while collecting routes, long before any
// deployment's config exists — CI builds ONE image for every install. Only this
// "nothing configured" check is skipped then, and nothing built is served from
// it: the sign-in page is force-dynamic, and the server evaluates this module
// again at start, where the same check throws.
const isBuildPhase = process.env.NEXT_PHASE === "phase-production-build";

if (!AUTH_METHODS.microsoft && !AUTH_METHODS.local && !isBuildPhase) {
  throw new Error(
    "No sign-in method configured: set AUTH_MICROSOFT_CLIENT_ID/_CLIENT_SECRET/_TENANT_ID and/or AUTH_LOCAL_LOGIN_ENABLED=true"
  );
}

if (AUTH_METHODS.local) {
  console.warn(
    "[AUTH] Local username/password login is ENABLED — internal admin use only. Keep this instance off the public internet."
  );
}
