// ============================================================================
// API auth wrapper — drop-in replacement for `auth()` from "@/auth"
// that ALSO accepts Authorization: Bearer <token> from the desktop client.
//
// Web routes import auth from here instead of "@/auth", giving them
// transparent dual-auth support (NextAuth session OR desktop bearer token).
//
// The middleware.ts and NextAuth handler routes still import directly
// from "@/auth" because they need the original NextAuth helpers.
// ============================================================================

import type { Session } from "next-auth";
import { headers } from "next/headers";
import { auth as nextAuthSession } from "@/auth";
import { sessionFromToken } from "@/lib/desktop-tokens";
import { systemQueryOne, parseJsonbColumn } from "@/lib/db";

/**
 * Resolve the current request's session.
 *
 * 1. Try the standard NextAuth cookie-based session (web client).
 * 2. Fall back to a Bearer token in the Authorization header (desktop client).
 *
 * Returns null if neither produces a valid session — callers handle the 401.
 *
 * `allowDeviceToken` opts a route in to APPLIANCE tokens (IGEL thin clients).
 * It DEFAULTS TO FALSE, so every existing and future route rejects them until
 * it deliberately says otherwise — a device token is unattended, non-expiring
 * and physically sitting in a lobby, so it must reach only the relay
 * mint/release routes, never the rest of the API. Default-deny rather than
 * inspecting the request path, so a new route can't silently inherit access.
 */
export async function auth(
  opts?: { skipMfaGate?: boolean; allowDeviceToken?: boolean }
): Promise<Session | null> {
  const session = await resolveSession();
  if (!session) return null;

  if (isDeviceToken(session) && !opts?.allowDeviceToken) {
    const s = session as unknown as { tokenDeviceLabel?: string };
    console.warn(
      `[API CALL] api-auth: device token "${s.tokenDeviceLabel ?? "unknown"}" rejected — route is not device-token scoped`
    );
    return null;
  }

  // Per-request workspace override (desktop client switcher). Honored ONLY when
  // the caller is an ACTIVE member of the requested workspace — otherwise ignored
  // (the session keeps its default workspace). Web cookie requests never send this
  // header, so they're unaffected.
  //
  // Skipped entirely for device tokens: they have no membership rows to check
  // against, and an appliance is pinned to the one workspace it was minted for.
  if (!isDeviceToken(session)) {
    await applyWorkspaceOverride(session);
  }

  // MFA gate (server-side, mirrors the page middleware so it can't be skipped by
  // calling the API directly). The MFA enroll/verify routes pass skipMfaGate so
  // users can actually complete the challenge.
  if (!opts?.skipMfaGate && mfaGateBlocks(session)) {
    console.warn(
      `[API CALL] MFA gate blocked ${session.user?.email ?? "unknown"} — subject to MFA, not verified`
    );
    return null;
  }

  return session;
}

/**
 * True when this session came from an appliance (device) bearer token rather
 * than a person. Checks BOTH markers so a row that somehow carries one without
 * the other still fails closed.
 */
function isDeviceToken(session: Session): boolean {
  const s = session as unknown as { tokenKind?: string; tokenScope?: string };
  return s.tokenKind === "device" || s.tokenScope === "tunnel";
}

/**
 * Public device check for routes that ARE device-scoped and must branch on it
 * (e.g. pool leasing requires the TOTP step only for appliance callers, because
 * a fleet-shared token authenticates a lobby, not a person).
 */
export function isDeviceSession(session: Session): boolean {
  return isDeviceToken(session);
}

async function resolveSession(): Promise<Session | null> {
  // 1. NextAuth cookie session
  const session = await nextAuthSession();
  if (session) return session;

  // 2. Bearer token fallback (desktop client)
  try {
    const headersList = await headers();
    const authHeader =
      headersList.get("Authorization") ?? headersList.get("authorization");
    if (authHeader?.startsWith("Bearer ")) {
      const token = authHeader.substring(7).trim();
      if (token.length > 0) {
        const tokenSession = await sessionFromToken(token);
        if (tokenSession) return tokenSession;
      }
    }
  } catch (err) {
    console.error(`[API CALL] api-auth bearer fallback failed: ${String(err)}`);
  }

  return null;
}

/**
 * Apply a per-request workspace override from the `X-Workspace-Id` header, in
 * place, when the caller is an active member of that workspace. This lets the
 * native client switch workspaces without re-minting its bearer token: the
 * override swaps workspaceId/slug/dbIdentifier/role/plan so every downstream
 * route (pools, desktops, connect, relays) operates in the chosen workspace.
 *
 * SECURITY: the membership check (workspace_members, status='active') guards the
 * tenant — an id the user isn't a member of is IGNORED (never trusted), so a
 * client can't reach another tenant's DB by spoofing the header. MFA is then
 * recomputed for the TARGET workspace: a session that never passed a challenge
 * (fine where it started) must not carry "verified" into a workspace that
 * requires MFA.
 */
async function applyWorkspaceOverride(session: Session): Promise<void> {
  const email = session.user?.email;
  if (!email) return;

  let requested: string | null = null;
  try {
    const h = await headers();
    requested = (h.get("X-Workspace-Id") ?? h.get("x-workspace-id"))?.trim() || null;
  } catch {
    return;
  }
  if (!requested) return;

  const s = session as unknown as Record<string, unknown>;
  if (requested === s.workspaceId) return; // already on it — skip the lookup

  const row = await systemQueryOne<{
    workspace_id: string;
    slug: string;
    db_identifier: string;
    role: string;
    settings: unknown;
  }>(
    `SELECT w.id AS workspace_id, w.slug, w.db_identifier, wm.role, w.settings
       FROM workspace_members wm
       JOIN workspaces w ON w.id = wm.workspace_id
      WHERE wm.user_email = $1 AND wm.workspace_id = $2::uuid AND wm.status = 'active'`,
    [email.toLowerCase(), requested]
  ).catch(() => null);

  if (!row) {
    console.warn(
      `[API CALL] api-auth: X-Workspace-Id override denied for ${email} — not an active member of ${requested}`
    );
    return; // ignore: keep the session's default workspace
  }

  s.workspaceId = row.workspace_id;
  s.workspaceSlug = row.slug;
  s.dbIdentifier = row.db_identifier;
  s.orgRole = row.role;

  const settings = parseJsonbColumn<Record<string, unknown>>(row.settings, {});
  const mfaRequired = settings.mfaRequired === true;
  s.mfaRequired = mfaRequired;
  s.mfaVerified = s.mfaPassed === true || (!mfaRequired && s.mfaEnrolled !== true);
}

/**
 * True when the session belongs to a user who must complete MFA but hasn't.
 * Cookie sessions get these claims from auth.ts, bearer (desktop) sessions from
 * lib/desktop-tokens.ts — both computed the same way.
 */
function mfaGateBlocks(session: Session): boolean {
  const s = session as unknown as {
    mfaRequired?: boolean;
    mfaEnrolled?: boolean;
    mfaVerified?: boolean;
  };
  const subjectToMfa = s.mfaRequired === true || s.mfaEnrolled === true;
  return subjectToMfa && s.mfaVerified !== true;
}
