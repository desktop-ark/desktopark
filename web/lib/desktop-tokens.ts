// ============================================================================
// Desktop tokens — bearer auth for the native desktop client.
//
// Plaintext tokens are returned ONCE at mint time and never stored on the server.
// Only the sha256 hash is persisted in the desktop_tokens table.
//
// TWO CLASSES (see def.sql):
//   'user'   — a person's laptop, minted by the OAuth popup. Expires, capped,
//              scope 'full' (the token acts as that user across the API).
//   'device' — an appliance (IGEL thin client) provisioned by UMS. NEVER
//              expires; revocation is the kill switch. Scope 'tunnel' — usable
//              ONLY on the relay mint/release routes, and not bound to any
//              person's workspace membership.
// ============================================================================

import { randomBytes, createHash } from "crypto";
import type { Session } from "next-auth";
import {
  systemQuery,
  systemQueryOne,
  systemExecute,
  systemExecuteCounted,
  parseJsonbColumn,
} from "@/lib/db";
import { DESKTOP_TOKEN_LIMITS } from "@/lib/desktop-token-limits";

/** Token class. 'device' rows have no owner and no expiry. */
export type TokenKind = "user" | "device";
/** What a token may do. 'tunnel' is relay mint/release ONLY. */
export type TokenScope = "full" | "tunnel";

/**
 * `expires` stamp handed to NextAuth for a non-expiring device token. Not a
 * real deadline — the DB row is the only authority — just a value that cannot
 * be misread as already expired.
 */
const NEVER_EXPIRES_ISO = new Date("9999-12-31T00:00:00.000Z").toISOString();

export interface MintedToken {
  token: string; // plaintext — only ever returned at mint time
  expiresAt: string | null; // ISO timestamp; null = never expires (device tokens)
}

/** A device token as shown in the admin list — never includes the plaintext. */
export interface DeviceTokenSummary {
  id: string;
  deviceLabel: string;
  createdAt: string;
  createdBy: string | null;
  lastUsedAt: string | null;
}

interface DesktopTokenRow {
  id: string;
  token_hash: string;
  user_email: string;
  workspace_id: string;
  workspace_slug: string;
  db_identifier: string;
  device_label: string | null;
  kind: TokenKind;
  scope: TokenScope;
  created_at: Date;
  last_used_at: Date | null;
  expires_at: Date | null;
  revoked_at: Date | null;
}

interface TokenSessionRow extends DesktopTokenRow {
  mfa_passed: boolean;
  role: string | null;
  settings: unknown;
  totp_enabled: boolean | null;
}

/**
 * Synthetic principal for a device token.
 *
 * A shared kiosk has no single human owner, and binding one would mean the
 * device dies the day that person leaves the workspace. Instead the appliance
 * IS the principal, so `user_activity_log` names the box that acted
 * (`device:igel-lobby-01`) rather than an unrelated admin. The WHO of a session
 * is still captured separately — the RDP username typed at connect is recorded
 * as the session occupant.
 */
export function deviceTokenPrincipal(deviceLabel: string): string {
  return `device:${deviceLabel.trim().toLowerCase()}`;
}

/**
 * sha256 hash of the plaintext token, hex-encoded.
 * The plaintext is never stored anywhere.
 */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Extract a Bearer token from a Request's Authorization header.
 * Returns null if absent or malformed.
 */
export function extractBearerToken(req: Request): string | null {
  const header = req.headers.get("Authorization") ?? req.headers.get("authorization");
  if (!header) return null;
  if (!header.startsWith("Bearer ")) return null;
  const token = header.substring(7).trim();
  return token.length > 0 ? token : null;
}

/**
 * Mint a new desktop token for a user.
 * Enforces MAX_ACTIVE_PER_USER by revoking oldest active token if at the cap.
 */
export async function createDesktopToken(params: {
  userEmail: string;
  workspaceId: string;
  workspaceSlug: string;
  dbIdentifier: string;
  deviceLabel?: string | null;
  /** The minting web session REALLY passed an MFA challenge (session.mfaPassed). */
  mfaPassed: boolean;
}): Promise<MintedToken> {
  const { userEmail, workspaceId, workspaceSlug, dbIdentifier, deviceLabel, mfaPassed } = params;
  const email = userEmail.toLowerCase();

  // Enforce the per-user cap: keep the newest (cap - 1) live tokens and revoke
  // everything older, making room for the one we are about to insert.
  //
  // ONE statement, deliberately. This used to SELECT the live rows and then UPDATE
  // each one in a loop — a query per token — and the gap between the read and the
  // writes let two concurrent mints both see room and both insert, overshooting
  // the cap. Doing the pick and the revoke in a single UPDATE closes both.
  const revoked = await systemExecuteCounted(
    `UPDATE desktop_tokens SET revoked_at = now()
      WHERE id IN (
        SELECT id FROM desktop_tokens
         WHERE user_email = $1 AND revoked_at IS NULL AND expires_at > now()
         ORDER BY created_at DESC
         OFFSET $2
      )
      RETURNING id`,
    [email, DESKTOP_TOKEN_LIMITS.MAX_ACTIVE_PER_USER - 1]
  );
  if (revoked > 0) {
    console.log(
      `[DESKTOP_TOKEN] Auto-revoked ${revoked} oldest token(s) for ${email} (cap=${DESKTOP_TOKEN_LIMITS.MAX_ACTIVE_PER_USER})`
    );
  }

  // Generate plaintext token + hash
  const plaintext = randomBytes(DESKTOP_TOKEN_LIMITS.TOKEN_BYTES).toString("hex");
  const tokenHash = hashToken(plaintext);
  const expiresAt = new Date(Date.now() + DESKTOP_TOKEN_LIMITS.EXPIRY_DAYS * 24 * 60 * 60 * 1000);

  await systemExecute(
    `INSERT INTO desktop_tokens
       (token_hash, user_email, workspace_id, workspace_slug, db_identifier, device_label,
        kind, scope, expires_at, mfa_passed)
     VALUES ($1, $2, $3, $4, $5, $6, 'user', 'full', $7, $8)`,
    [
      tokenHash,
      email,
      workspaceId,
      workspaceSlug,
      dbIdentifier,
      deviceLabel ?? null,
      expiresAt,
      mfaPassed,
    ]
  );

  console.log(
    `[DESKTOP_TOKEN] Minted token for ${email} (workspace=${workspaceSlug}, expires=${expiresAt.toISOString()})`
  );

  return {
    token: plaintext,
    expiresAt: expiresAt.toISOString(),
  };
}

/** Thrown when a workspace is already at MAX_ACTIVE_DEVICE_TOKENS_PER_WORKSPACE. */
export class DeviceTokenLimitError extends Error {
  constructor(public readonly current: number) {
    super("Device token limit reached");
    this.name = "DeviceTokenLimitError";
  }
}

/**
 * Mint a NON-EXPIRING, tunnel-scoped token for an appliance (IGEL thin client).
 *
 * Deliberately different from createDesktopToken in three ways:
 *  - No expiry. A thin-client fleet is provisioned once by UMS and never asked
 *    to re-auth; an expiry clock would mean re-pushing config to every device on
 *    a deadline, and one missed deadline takes the whole fleet offline. Device
 *    compromise is handled where it actually lives — the UMS fleet layer —
 *    plus revocation here.
 *  - No per-user cap. The cap on user tokens silently revokes the OLDEST token
 *    when exceeded, which on a fleet would knock a working device offline every
 *    time a new one is added. Device tokens are bounded per WORKSPACE instead,
 *    and hitting that bound is a loud error, never a silent revoke.
 *  - Scope 'tunnel'. The token can mint/release relay sessions and nothing else.
 *
 * Caller must be an admin AND must have passed a fresh MFA step-up.
 */
export async function createDeviceToken(params: {
  workspaceId: string;
  workspaceSlug: string;
  dbIdentifier: string;
  deviceLabel: string;
  createdBy: string;
}): Promise<MintedToken> {
  const { workspaceId, workspaceSlug, dbIdentifier, deviceLabel, createdBy } = params;

  // Bound the table. Loud failure — never auto-revoke someone else's live device.
  const live = await systemQueryOne<{ n: string }>(
    `SELECT count(*)::text AS n FROM desktop_tokens
      WHERE workspace_id = $1 AND kind = 'device' AND revoked_at IS NULL`,
    [workspaceId]
  );
  const liveCount = Number(live?.n ?? 0);
  if (liveCount >= DESKTOP_TOKEN_LIMITS.MAX_ACTIVE_DEVICE_TOKENS_PER_WORKSPACE) {
    throw new DeviceTokenLimitError(liveCount);
  }

  const plaintext = randomBytes(DESKTOP_TOKEN_LIMITS.TOKEN_BYTES).toString("hex");
  const tokenHash = hashToken(plaintext);

  await systemExecute(
    `INSERT INTO desktop_tokens
       (token_hash, user_email, workspace_id, workspace_slug, db_identifier, device_label,
        kind, scope, created_by, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'device', 'tunnel', $7, NULL)`,
    [
      tokenHash,
      deviceTokenPrincipal(deviceLabel),
      workspaceId,
      workspaceSlug,
      dbIdentifier,
      deviceLabel.trim(),
      createdBy.toLowerCase(),
    ]
  );

  console.log(
    `[DESKTOP_TOKEN] Minted DEVICE token "${deviceLabel.trim()}" (workspace=${workspaceSlug}, by=${createdBy}, no expiry) — ${liveCount + 1} live device token(s)`
  );

  return { token: plaintext, expiresAt: null };
}

/**
 * Live (non-revoked) device tokens for a workspace, for the admin UI.
 * Never returns the hash or anything that could reconstruct the token.
 */
export async function listDeviceTokens(workspaceId: string): Promise<DeviceTokenSummary[]> {
  const rows = await systemQuery<{
    id: string;
    device_label: string | null;
    created_at: Date;
    created_by: string | null;
    last_used_at: Date | null;
  }>(
    `SELECT id, device_label, created_at, created_by, last_used_at
       FROM desktop_tokens
      WHERE workspace_id = $1 AND kind = 'device' AND revoked_at IS NULL
      ORDER BY created_at DESC`,
    [workspaceId]
  );
  console.log(`[DESKTOP_TOKEN] Listed ${rows.length} device token(s) for workspace ${workspaceId}`);
  return rows.map((r) => ({
    id: r.id,
    deviceLabel: r.device_label ?? "(unnamed)",
    createdAt: new Date(r.created_at).toISOString(),
    createdBy: r.created_by,
    lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
  }));
}

/**
 * Revoke a device token by id. Workspace-scoped so one tenant can never revoke
 * another's device. Soft: sets revoked_at, the row stays for audit.
 */
export async function revokeDeviceToken(id: string, workspaceId: string): Promise<boolean> {
  // RETURNING + executeCounted: a bare UPDATE reports 0 through the gateway no
  // matter how many rows it changed, which would make a SUCCESSFUL revoke look
  // like "device not found" — the worst possible lie about a kill switch.
  const affected = await systemExecuteCounted(
    `UPDATE desktop_tokens SET revoked_at = now()
      WHERE id = $1::uuid AND workspace_id = $2 AND kind = 'device' AND revoked_at IS NULL
      RETURNING id`,
    [id, workspaceId]
  );
  console.log(
    `[DESKTOP_TOKEN] Device token revoke id=${id.slice(0, 8)} workspace=${workspaceId} — ${affected} row(s) updated`
  );
  return affected > 0;
}

/**
 * Validate a plaintext token, return a synthesized Session if valid.
 * Updates last_used_at on success.
 *
 * Joins with workspace_members + workspaces so role/plan changes take effect immediately.
 * Returns null on any failure (no leakage about why).
 */
export async function sessionFromToken(token: string): Promise<Session | null> {
  if (!token) return null;

  let tokenHash: string;
  try {
    tokenHash = hashToken(token);
  } catch {
    return null;
  }

  const row = await systemQueryOne<TokenSessionRow>(
    `SELECT dt.id, dt.token_hash, dt.user_email, dt.workspace_id, dt.workspace_slug,
            dt.db_identifier, dt.device_label, dt.kind, dt.scope,
            dt.created_at, dt.last_used_at, dt.expires_at, dt.revoked_at, dt.mfa_passed,
            wm.role,
            w.settings,
            um.totp_enabled
     FROM desktop_tokens dt
     LEFT JOIN workspace_members wm
       ON wm.workspace_id = dt.workspace_id
       AND wm.user_email = dt.user_email
       AND wm.status = 'active'
     LEFT JOIN workspaces w ON w.id = dt.workspace_id
     LEFT JOIN user_mfa um ON um.user_email = dt.user_email
     WHERE dt.token_hash = $1`,
    [tokenHash]
  );

  if (!row) {
    console.log(`[DESKTOP_TOKEN] Token hash not found`);
    return null;
  }

  if (row.revoked_at) {
    console.log(`[DESKTOP_TOKEN] Token ${row.id} has been revoked`);
    return null;
  }

  const isDevice = row.kind === "device";

  // expires_at IS NULL means "never expires" and is legal ONLY for a device
  // token. A NULL on a user row would otherwise read as an unexpiring account
  // credential, so treat it as invalid rather than quietly honouring it.
  if (row.expires_at === null) {
    if (!isDevice) {
      console.error(`[DESKTOP_TOKEN] Token ${row.id} is kind='${row.kind}' with no expiry — rejected`);
      return null;
    }
  } else if (new Date(row.expires_at) < new Date()) {
    console.log(`[DESKTOP_TOKEN] Token ${row.id} expired at ${row.expires_at}`);
    return null;
  }

  // A device token has no human owner by design, so there is no membership to
  // check — its authority is the row itself, killed by revoke. A user token
  // still must map to a live membership so role/plan changes take effect at once.
  if (!isDevice && !row.role) {
    console.log(`[DESKTOP_TOKEN] Token ${row.id} user has no active workspace membership`);
    return null;
  }

  // Touch last_used_at (best-effort, do not block on failure)
  systemExecute(
    `UPDATE desktop_tokens SET last_used_at = now() WHERE id = $1`,
    [row.id]
  ).catch((err) => {
    console.error(`[DESKTOP_TOKEN] Failed to update last_used_at: ${String(err)}`);
  });

  // MFA claims, computed exactly like auth.ts does for a cookie session, so
  // lib/api-auth.ts gates both the same way. A user token carries whether the
  // web session that minted it passed a challenge; whether MFA APPLIES is read
  // live, so a workspace turning MFA on (or an X-Workspace-Id switch into one
  // that has it) stops a token minted without a challenge. Device tokens are
  // minted behind an admin TOTP step-up and have no human to challenge.
  const mfaRequired = isDevice
    ? false
    : parseJsonbColumn<Record<string, unknown>>(row.settings, {}).mfaRequired === true;
  const mfaEnrolled = isDevice ? false : row.totp_enabled === true;
  const mfaPassed = isDevice || row.mfa_passed === true;
  const mfaVerified = mfaPassed || (!mfaRequired && !mfaEnrolled);

  // Synthesize a Session that mirrors what auth.ts session callback produces.
  const session = {
    user: {
      email: row.user_email,
      name: null,
      image: null,
    },
    // NextAuth wants a string here. A device token never expires, so hand it a
    // far-future stamp rather than an empty value some consumer might read as
    // "already expired". Authority still comes from the DB row on every request.
    expires: row.expires_at
      ? new Date(row.expires_at).toISOString()
      : NEVER_EXPIRES_ISO,
    workspaceId: row.workspace_id,
    workspaceSlug: row.workspace_slug,
    dbIdentifier: row.db_identifier,
    // A device is the LEAST-privileged principal we have — it must never inherit
    // an admin role, and its scope blocks the admin routes anyway.
    orgRole: isDevice ? "member" : row.role,
    mfaVerified,
    mfaRequired,
    mfaEnrolled,
    mfaPassed,
    mfaSid: null,
    // Consumed by lib/api-auth.ts to enforce the scope gate. `scope` defaults to
    // 'full' for every pre-existing row, so user tokens are unaffected.
    tokenKind: row.kind,
    tokenScope: row.scope,
    tokenDeviceLabel: row.device_label,
  } as unknown as Session;

  return session;
}

/**
 * Revoke a token by plaintext value (sets revoked_at = now()).
 * Returns true if a row was updated.
 */
export async function revokeDesktopToken(token: string): Promise<boolean> {
  if (!token) return false;
  const tokenHash = hashToken(token);
  const affected = await systemExecuteCounted(
    `UPDATE desktop_tokens SET revoked_at = now()
     WHERE token_hash = $1 AND revoked_at IS NULL
     RETURNING id`,
    [tokenHash]
  );
  if (affected > 0) {
    console.log(`[DESKTOP_TOKEN] Revoked token (hash=${tokenHash.substring(0, 8)}...)`);
  }
  return affected > 0;
}
