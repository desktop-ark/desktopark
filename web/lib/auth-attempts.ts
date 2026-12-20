/**
 * Auth-attempt audit — SERVER-SIDE ONLY.
 *
 * Records login / MFA attempts (success + failure) to `auth_attempts` in the
 * shared desktop_auth DB, for security review + brute-force detection. Best
 * effort: a logging failure NEVER blocks or changes the auth outcome.
 *
 * SECURITY: `failureStage` is diagnostic and must NEVER be returned to the
 * client — the client only ever sees a generic error.
 */
import { systemExecute, systemQueryOne } from "@/lib/db";

export type AuthOutcome = "success" | "fail";
// domain = email domain not allow-listed; password = credential mismatch (local
// login); mfa = bad/replayed TOTP; locked = rate-limited.
export type AuthFailureStage =
  | "tenant"
  | "domain"
  | "password"
  | "mfa"
  | "locked"
  | "unknown";
// Which sign-in path produced the row. 'oauth' = Entra, 'local' = username/password.
export type AuthMethod = "oauth" | "local";

export async function logAuthAttempt(params: {
  email?: string | null;
  workspace?: string | null;
  outcome: AuthOutcome;
  failureStage?: AuthFailureStage | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  authMethod?: AuthMethod;
}): Promise<void> {
  const authMethod = params.authMethod ?? "oauth";
  try {
    await systemExecute(
      `INSERT INTO auth_attempts (email, workspace, outcome, failure_stage, ip_address, user_agent, auth_method)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        params.email?.toLowerCase() ?? null,
        params.workspace ?? null,
        params.outcome,
        params.failureStage ?? null,
        params.ipAddress?.slice(0, 45) ?? null,
        params.userAgent?.slice(0, 512) ?? null,
        authMethod,
      ]
    );
    console.log(
      `[API CALL] ${new Date().toISOString()} [AUTH ATTEMPT] ${authMethod} ${params.outcome}${
        params.failureStage ? `/${params.failureStage}` : ""
      } email=${params.email ?? "unknown"} (rows=1)`
    );
  } catch (error) {
    // Never let audit logging break auth.
    console.error(`[AUTH ATTEMPT] Failed to log: ${String(error)}`);
  }
}

// ---------------------------------------------------------------------------
// Local sign-in throttle — Postgres-backed, see local-login.ts
// ---------------------------------------------------------------------------

export interface LocalLoginClaim {
  id: string;
  /** Failed local attempts from this IP inside ipWindowSeconds, INCLUDING this one. */
  ipFailures: number;
  /** Failed attempts on this login key inside accountWindowSeconds, INCLUDING this one. */
  accountFailures: number;
}

/**
 * Record a local sign-in attempt BEFORE the credentials are checked, then count
 * recent failures for its IP and username.
 *
 * Insert-then-count: the row exists (as a pending failure) before anyone counts,
 * so concurrent attempts all see each other and parallel requests can't slip past
 * the limit. Unlike logAuthAttempt this THROWS on a DB error — the throttle must
 * fail closed, never open.
 */
export async function claimLocalLoginAttempt(params: {
  loginKey: string;
  ipAddress: string;
  userAgent: string | null;
  ipWindowSeconds: number;
  accountWindowSeconds: number;
}): Promise<LocalLoginClaim> {
  const ts = new Date().toISOString();
  const row = await systemQueryOne<{ id: string }>(
    `INSERT INTO auth_attempts (email, outcome, failure_stage, ip_address, user_agent, auth_method, login_key)
     VALUES ($1, 'fail', 'pending', $2, $3, 'local', $1)
     RETURNING id`,
    [params.loginKey, params.ipAddress.slice(0, 45), params.userAgent?.slice(0, 512) ?? null]
  );
  if (!row) throw new Error("auth_attempts claim returned no row");

  const counts = await systemQueryOne<{ ip_failures: number; account_failures: number }>(
    `SELECT
       COUNT(*) FILTER (WHERE ip_address = $1 AND created_at > now() - make_interval(secs => $2))::int AS ip_failures,
       COUNT(*) FILTER (WHERE login_key  = $3 AND created_at > now() - make_interval(secs => $4))::int AS account_failures
     FROM auth_attempts
     WHERE auth_method = 'local'
       AND outcome = 'fail'
       AND (ip_address = $1 OR login_key = $3)
       AND created_at > now() - make_interval(secs => GREATEST($2, $4))`,
    [params.ipAddress.slice(0, 45), params.ipWindowSeconds, params.loginKey, params.accountWindowSeconds]
  );
  if (!counts) throw new Error("auth_attempts throttle count returned no row");

  console.log(
    `[API CALL] ${ts} [AUTH ATTEMPT] local claim (rows written=1) ip_failures=${counts.ip_failures} account_failures=${counts.account_failures}`
  );
  return { id: row.id, ipFailures: counts.ip_failures, accountFailures: counts.account_failures };
}

/**
 * Settle a claimed attempt with its real outcome. Best effort: the claim row has
 * already been counted, so a failure here only costs audit detail.
 */
export async function finishLocalLoginAttempt(
  id: string,
  params: { outcome: AuthOutcome; failureStage: AuthFailureStage | null; email: string | null }
): Promise<void> {
  try {
    const rows = await systemExecute(
      `UPDATE auth_attempts
          SET outcome = $2, failure_stage = $3, email = COALESCE($4, email)
        WHERE id = $1`,
      [id, params.outcome, params.failureStage, params.email?.toLowerCase() ?? null]
    );
    console.log(
      `[API CALL] ${new Date().toISOString()} [AUTH ATTEMPT] local ${params.outcome}${
        params.failureStage ? `/${params.failureStage}` : ""
      } (rows updated=${rows})`
    );
  } catch (error) {
    console.error(`[AUTH ATTEMPT] Failed to settle local attempt: ${String(error)}`);
  }
}
