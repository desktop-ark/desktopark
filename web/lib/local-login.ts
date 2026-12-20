/**
 * Local sign-in (NextAuth Credentials provider "local") — SERVER-SIDE ONLY.
 *
 * INTERNAL ADMIN LOGIN. Meant for instances on a private network; never expose
 * an instance with AUTH_LOCAL_LOGIN_ENABLED=true to the public internet.
 *
 * Order matters — cheapest/least-revealing checks first:
 *   1. shape validation          (no I/O)
 *   2. throttle                   (Postgres auth_attempts: per-IP flood guard +
 *                                  per-username lockout; fails CLOSED on DB error)
 *   3. account lookup + scrypt    (dummy scrypt on unknown user → no timing oracle)
 *
 * The throttle is counted in Postgres (auth_attempts), so an on-prem install
 * needs no cloud service. Limits: lib/local-login-limits.ts.
 *
 * EVERY outcome is written to auth_attempts with auth_method='local'. The client
 * only ever learns "sign-in failed": NextAuth turns a null return into a generic
 * CredentialsSignin.
 */
import { clientIp } from "@/lib/rate-limit";
import {
  claimLocalLoginAttempt,
  finishLocalLoginAttempt,
  logAuthAttempt,
  type AuthFailureStage,
} from "@/lib/auth-attempts";
import {
  burnLocalPasswordCheck,
  findLocalAccountForLogin,
  verifyLocalPassword,
} from "@/lib/local-accounts";
import { LOCAL_LOGIN_LIMITS } from "@/lib/local-login-limits";
import { validateLocalUsername, validateLocalLoginPassword } from "@/lib/validation";

export interface LocalAuthorizedUser {
  id: string;
  email: string;
  name: string;
}

export async function authorizeLocalLogin(
  credentials: Partial<Record<string, unknown>>,
  request: Request
): Promise<LocalAuthorizedUser | null> {
  const ip = clientIp(request);
  const userAgent = request.headers.get("user-agent");
  const rawUsername =
    typeof credentials.username === "string" ? credentials.username.trim().toLowerCase() : "";
  const password = credentials.password;

  // Audit identity: only a well-formed username is echoed into the log/table,
  // never arbitrary attacker input.
  const usernameOk = validateLocalUsername(rawUsername).valid;
  const loginKey = `local:${rawUsername}`;
  let auditEmail: string | null = null;
  // Set once the attempt is claimed (step 2); later outcomes settle that row
  // instead of writing a second one.
  let attemptId: string | null = null;

  const fail = async (stage: AuthFailureStage) => {
    if (attemptId) {
      await finishLocalLoginAttempt(attemptId, { outcome: "fail", failureStage: stage, email: auditEmail });
    } else {
      await logAuthAttempt({
        email: auditEmail ?? (usernameOk ? loginKey : null),
        outcome: "fail",
        failureStage: stage,
        ipAddress: ip,
        userAgent,
        authMethod: "local",
      });
    }
    return null;
  };

  try {
    // 1. Shape
    if (!usernameOk || !validateLocalLoginPassword(password).valid) {
      return fail("password");
    }

    // 2. Throttle. No IP = cannot meter = deny.
    if (!ip) {
      console.error(`[API CALL] ${new Date().toISOString()} local login: no client IP — denied`);
      return fail("locked");
    }
    const claim = await claimLocalLoginAttempt({
      loginKey,
      ipAddress: ip,
      userAgent,
      ipWindowSeconds: LOCAL_LOGIN_LIMITS.ipWindowSeconds,
      accountWindowSeconds: LOCAL_LOGIN_LIMITS.accountWindowSeconds,
    });
    attemptId = claim.id;
    if (
      claim.ipFailures > LOCAL_LOGIN_LIMITS.maxFailedAttemptsPerIp ||
      claim.accountFailures > LOCAL_LOGIN_LIMITS.maxFailedAttemptsPerAccount
    ) {
      console.warn(
        `[RATE LIMIT] ${new Date().toISOString()} local login BLOCKED ip=${ip} user=${rawUsername} ` +
          `(ip ${claim.ipFailures}/${LOCAL_LOGIN_LIMITS.maxFailedAttemptsPerIp} per ${LOCAL_LOGIN_LIMITS.ipWindowSeconds}s, ` +
          `account ${claim.accountFailures}/${LOCAL_LOGIN_LIMITS.maxFailedAttemptsPerAccount} per ${LOCAL_LOGIN_LIMITS.accountWindowSeconds}s)`
      );
      return fail("locked");
    }

    // 3. Lookup + constant-ish-time password check
    const account = await findLocalAccountForLogin(rawUsername);
    if (!account) {
      await burnLocalPasswordCheck(password as string);
      return fail("password");
    }
    auditEmail = account.email;
    if (!(await verifyLocalPassword(password as string, account.password_hash))) {
      return fail("password");
    }

    await finishLocalLoginAttempt(attemptId, {
      outcome: "success",
      failureStage: null,
      email: account.email,
    });

    return { id: account.id, email: account.email, name: account.username };
  } catch (err) {
    // Includes a throttle DB failure: fail closed.
    console.error(`[API CALL] ${new Date().toISOString()} local login error: ${String(err)}`);
    return fail("unknown");
  }
}
