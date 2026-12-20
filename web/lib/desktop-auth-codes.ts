// ============================================================================
// Native (mobile) sign-in handoff — PKCE one-time codes.
//
// THE THREAT THIS EXISTS FOR
// A mobile client finishes OAuth in a system browser, and the result comes back
// through an OS URL-scheme redirect (desktopark://auth#...). Custom schemes are
// NOT exclusive on iOS or Android: any installed app can register the same one,
// and which app wins is undefined. ASWebAuthenticationSession intercepts the
// scheme in-session and is safe — but the callback URL is just a URL, so nothing
// stops it being loaded in plain Safari, or in some other app's in-app browser,
// where the redirect goes to whatever app claimed the scheme.
//
// So: NOTHING that travels through that redirect may be a credential.
//
// THE EXCHANGE
//   1. app generates a random `verifier`, keeps it IN MEMORY, sends only
//      `challenge = base64url(sha256(verifier))`
//   2. authorize (behind a real web session) mints a one-time `code` bound to
//      that challenge and to the caller's identity
//   3. code goes through the untrusted scheme redirect
//   4. app exchanges { code, verifier } for the bearer token
//
// An app that squatted the scheme holds a code it cannot spend — it never saw
// the verifier, and 32 random bytes are not guessable. The code is also
// single-use and expires in seconds, so a code that leaks in transit is dead
// long before anyone can act on it.
//
// Server-side only — NEVER import from client components.
// ============================================================================

import { randomBytes, createHash, timingSafeEqual } from "crypto";
import { systemQuery, systemQueryOne, systemExecute } from "@/lib/db";
import { DESKTOP_TOKEN_LIMITS } from "@/lib/desktop-token-limits";

// The allowlist lives in its own client-safe module so /desktop-callback and these
// routes can never disagree about which clients exist.
export { NATIVE_CLIENTS, isNativeClient } from "@/lib/native-clients";
import { NATIVE_CLIENTS } from "@/lib/native-clients";

/** Thrown when a user has too many unspent codes in flight. */
export class AuthCodeLimitError extends Error {
  constructor(public readonly current: number) {
    super("Auth code limit reached");
    this.name = "AuthCodeLimitError";
  }
}

interface AuthCodeRow {
  id: string;
  code_challenge: string;
  client_key: string;
  user_email: string;
  workspace_id: string;
  workspace_slug: string;
  db_identifier: string;
  device_label: string | null;
  mfa_passed: boolean;
}

/** Identity a spent code resolves to — everything the token mint needs. */
export interface ExchangedIdentity {
  codeId: string;
  userEmail: string;
  workspaceId: string;
  workspaceSlug: string;
  dbIdentifier: string;
  deviceLabel: string | null;
  mfaPassed: boolean;
}

export type ExchangeFailure = "invalid_code" | "verifier_mismatch";

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** base64url(sha256(verifier)) — the S256 method, unpadded, per RFC 7636 §4.2. */
export function computeS256Challenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

/**
 * Constant-time string compare. A plain `===` on the challenge would leak, byte
 * by byte, how much of a guessed verifier was right — small, but this is the one
 * comparison the whole scheme rests on, so it costs nothing to do properly.
 */
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  // timingSafeEqual throws on length mismatch, which would itself be a leak —
  // compare lengths separately and still run the full compare on equal-length input.
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * Mint a one-time auth code for an already-authenticated user.
 *
 * Everything the resulting token will carry (email, workspace, db) is captured
 * HERE from the live web session and stored on the row, so the exchange step
 * never has to trust a single field from the client.
 *
 * Returns the plaintext code — it is not stored and cannot be recovered.
 */
export async function issueAuthCode(params: {
  clientKey: string;
  codeChallenge: string;
  userEmail: string;
  workspaceId: string;
  workspaceSlug: string;
  dbIdentifier: string;
  deviceLabel: string | null;
  /** The web session REALLY passed an MFA challenge; carried onto the token. */
  mfaPassed: boolean;
}): Promise<{ code: string; expiresAt: string }> {
  const email = params.userEmail.toLowerCase();

  // Bound the table per user. Loud failure, never a silent revoke — a legitimate
  // retry loop should surface as an error the app can show, not as a code that
  // silently killed the one the user is mid-flow on.
  const live = await systemQueryOne<{ n: string }>(
    `SELECT count(*)::text AS n FROM desktop_auth_codes
      WHERE user_email = $1 AND consumed_at IS NULL AND expires_at > now()`,
    [email]
  );
  const liveCount = Number(live?.n ?? 0);
  if (liveCount >= DESKTOP_TOKEN_LIMITS.MAX_LIVE_AUTH_CODES_PER_USER) {
    throw new AuthCodeLimitError(liveCount);
  }

  const plaintext = randomBytes(DESKTOP_TOKEN_LIMITS.AUTH_CODE_BYTES).toString("hex");
  const expiresAt = new Date(
    Date.now() + DESKTOP_TOKEN_LIMITS.AUTH_CODE_TTL_SECONDS * 1000
  );

  await systemExecute(
    `INSERT INTO desktop_auth_codes
       (code_hash, code_challenge, client_key, user_email, workspace_id,
        workspace_slug, db_identifier, device_label, expires_at, mfa_passed)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      sha256Hex(plaintext),
      params.codeChallenge,
      params.clientKey,
      email,
      params.workspaceId,
      params.workspaceSlug,
      params.dbIdentifier,
      params.deviceLabel,
      expiresAt,
      params.mfaPassed,
    ]
  );

  console.log(
    `[DESKTOP_TOKEN] Issued native auth code for ${email} (client=${params.clientKey}, ttl=${DESKTOP_TOKEN_LIMITS.AUTH_CODE_TTL_SECONDS}s) — ${liveCount + 1} live code(s)`
  );

  return { code: plaintext, expiresAt: expiresAt.toISOString() };
}

/**
 * Spend a code. Returns the identity it was minted for, or a failure reason.
 *
 * ORDER MATTERS: the code is consumed ATOMICALLY FIRST, before the verifier is
 * checked. A single UPDATE ... WHERE consumed_at IS NULL RETURNING is the claim,
 * so two concurrent exchanges can never both win, and a stolen code gets exactly
 * ONE attempt at the verifier rather than unlimited retries. The cost is that a
 * thief can burn a code the real app was about to use — that is a restartable
 * sign-in, which is strictly better than a guessable one.
 *
 * Never reveals WHY it failed to the caller; the distinction is for our logs.
 */
export async function exchangeAuthCode(params: {
  code: string;
  verifier: string;
  clientKey: string;
}): Promise<{ ok: true; identity: ExchangedIdentity } | { ok: false; reason: ExchangeFailure }> {
  const codeHash = sha256Hex(params.code);

  // Atomic single-use claim. Expiry and client binding are enforced in the same
  // statement so there is no window between checking and consuming.
  const row = await systemQueryOne<AuthCodeRow>(
    `UPDATE desktop_auth_codes
        SET consumed_at = now()
      WHERE code_hash = $1
        AND client_key = $2
        AND consumed_at IS NULL
        AND expires_at > now()
      RETURNING id, code_challenge, client_key, user_email, workspace_id,
                workspace_slug, db_identifier, device_label, mfa_passed`,
    [codeHash, params.clientKey]
  );

  if (!row) {
    // Unknown, already spent, expired, or minted for a different client. One
    // response for all four — the caller learns nothing about which.
    console.warn(
      `[DESKTOP_TOKEN] Native code exchange REJECTED (hash=${codeHash.slice(0, 8)}…, client=${params.clientKey}) — unknown, spent, expired, or wrong client`
    );
    return { ok: false, reason: "invalid_code" };
  }

  if (!safeEqual(computeS256Challenge(params.verifier), row.code_challenge)) {
    // The code was real but whoever presented it did not hold the verifier —
    // i.e. something OTHER than the app that started this flow. Loud on purpose.
    await systemExecute(
      `UPDATE desktop_auth_codes SET failed_at = now() WHERE id = $1`,
      [row.id]
    ).catch((err) => {
      console.error(`[DESKTOP_TOKEN] Failed to stamp failed_at: ${String(err)}`);
    });
    console.error(
      `[DESKTOP_TOKEN] SECURITY: native code presented with a WRONG verifier for ${row.user_email} (client=${params.clientKey}) — code burned, possible scheme interception`
    );
    return { ok: false, reason: "verifier_mismatch" };
  }

  console.log(
    `[DESKTOP_TOKEN] Native code exchanged for ${row.user_email} (client=${params.clientKey}) — 1 row consumed`
  );

  return {
    ok: true,
    identity: {
      codeId: row.id,
      userEmail: row.user_email,
      workspaceId: row.workspace_id,
      workspaceSlug: row.workspace_slug,
      dbIdentifier: row.db_identifier,
      deviceLabel: row.device_label,
      mfaPassed: row.mfa_passed === true,
    },
  };
}

/**
 * Live codes for a user, for the account-security screen. Never returns the hash
 * or the challenge — nothing here can be used to reconstruct a code.
 */
export async function countLiveAuthCodes(userEmail: string): Promise<number> {
  const rows = await systemQuery<{ n: string }>(
    `SELECT count(*)::text AS n FROM desktop_auth_codes
      WHERE user_email = $1 AND consumed_at IS NULL AND expires_at > now()`,
    [userEmail.toLowerCase()]
  );
  return Number(rows[0]?.n ?? 0);
}
