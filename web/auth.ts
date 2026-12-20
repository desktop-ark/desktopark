import NextAuth from "next-auth";
import MicrosoftEntraId from "next-auth/providers/microsoft-entra-id";
import Credentials from "next-auth/providers/credentials";
import PostgresAdapter from "@auth/pg-adapter";
import { createAuthPool } from "@/lib/auth-adapter";
import { randomUUID } from "crypto";
import { systemQueryOne, systemExecuteCounted, parseJsonbColumn } from "@/lib/db";
import { MFA_LIMITS } from "@/lib/mfa-limits";
import { isEmailDomainAllowed, isEntraTenantAllowed } from "@/lib/auth-domains";
import { logAuthAttempt } from "@/lib/auth-attempts";
import { headers } from "next/headers";
import { AUTH_METHODS } from "@/lib/auth-methods";
import { authorizeLocalLogin } from "@/lib/local-login";

const CLAIMS_REFRESH_MS = 5 * 60 * 1000;

/**
 * NextAuth v5 config — DesktopArk
 *
 * Providers (each enabled by its own env config — see lib/auth-methods.ts):
 *   - Microsoft Entra ID (OAuth)
 *   - "local" username/password — INTERNAL ADMIN USE ONLY, never on the
 *     public internet (lib/local-login.ts, accounts via scripts/local-account.mjs)
 * Session strategy: JWT (workspace/role claims refreshed every 5 min)
 */

export const { handlers, auth, signIn, signOut } = NextAuth({
  adapter: PostgresAdapter(createAuthPool() as any),
  providers: [
    ...(AUTH_METHODS.microsoft
      ? [
          MicrosoftEntraId({
            clientId: process.env.AUTH_MICROSOFT_CLIENT_ID,
            clientSecret: process.env.AUTH_MICROSOFT_CLIENT_SECRET,
            issuer: `https://login.microsoftonline.com/${process.env.AUTH_MICROSOFT_TENANT_ID}/v2.0`,
          }),
        ]
      : []),
    // Local accounts → lib/local-login.ts (rate limits, scrypt, audit).
    // Returning null yields a GENERIC CredentialsSignin to the client.
    ...(AUTH_METHODS.local
      ? [
          Credentials({
            id: "local",
            name: "Local account",
            credentials: {
              username: { label: "Username", type: "text" },
              password: { label: "Password", type: "password" },
            },
            authorize: (credentials, request) => authorizeLocalLogin(credentials, request),
          }),
        ]
      : []),
  ],
  session: { strategy: "jwt" },
  pages: {
    signIn: "/auth/signin",
  },
  callbacks: {
    // FIRST gate: only allow-listed email domains may sign in at all. Runs before
    // a session/JWT is ever issued; returning false aborts the sign-in and bounces
    // the user back to /auth/signin?error=AccessDenied. Fail-closed if the env var
    // is unset (see lib/auth-domains.ts).
    async signIn({ user, profile, account }) {
      // Local accounts: authorizeLocalLogin already ran every check AND wrote the
      // audit row; only a real authorize() result reaches here with provider
      // 'local'. The domain allowlist below is for OAuth identities — local
      // accounts are created deliberately by an admin.
      if (account?.provider === "local") {
        return !!user?.email;
      }

      const p = profile as Record<string, unknown> | undefined;
      const email =
        user?.email ??
        (p?.email as string | undefined) ??
        (p?.preferred_username as string | undefined) ??
        null;

      // Best-effort client context for the audit row (headers() only works within
      // the request scope — swallow if unavailable rather than break sign-in).
      let ipAddress: string | null = null;
      let userAgent: string | null = null;
      try {
        const h = await headers();
        ipAddress = h.get("x-forwarded-for") ?? h.get("x-real-ip") ?? null;
        userAgent = h.get("user-agent") ?? null;
      } catch {
        /* headers unavailable — log without them */
      }

      // Tenant BEFORE domain: the email claim is only meaningful once we know a
      // tenant we trust issued it. Any OAuth provider other than Entra is refused
      // outright — none is configured, so reaching here with one is a bug.
      if (account?.provider !== "microsoft-entra-id" || !isEntraTenantAllowed(p?.tid)) {
        console.warn(
          `[AUTH] Sign-in blocked — untrusted tenant/provider: provider=${account?.provider ?? "unknown"} tid=${String(p?.tid ?? "none")} email=${email ?? "unknown"}`
        );
        await logAuthAttempt({ email, outcome: "fail", failureStage: "tenant", ipAddress, userAgent });
        return false;
      }

      if (!isEmailDomainAllowed(email)) {
        console.warn(`[AUTH] Sign-in blocked — domain not allow-listed: ${email ?? "unknown"}`);
        await logAuthAttempt({ email, outcome: "fail", failureStage: "domain", ipAddress, userAgent });
        return false;
      }

      await logAuthAttempt({ email, outcome: "success", ipAddress, userAgent });
      return true;
    },

    authorized({ auth, request: { nextUrl } }) {
      const isLoggedIn = !!auth?.user;
      const pathname = nextUrl.pathname;

      const isProtected =
        pathname.startsWith("/dashboard") ||
        pathname.startsWith("/admin") ||
        pathname.startsWith("/connect");
      const isMfaPage =
        pathname === "/auth/mfa-verify" || pathname === "/auth/mfa-setup";

      // 1. Not logged in + protected route → sign in
      if (isProtected && !isLoggedIn) {
        return Response.redirect(new URL("/auth/signin", nextUrl));
      }

      // 2. Not logged in + MFA page → sign in
      if (isMfaPage && !isLoggedIn) {
        return Response.redirect(new URL("/auth/signin", nextUrl));
      }

      if (isLoggedIn && (isProtected || isMfaPage)) {
        const session = auth as any;
        const mfaRequired = session?.mfaRequired === true;
        const mfaEnrolled = session?.mfaEnrolled === true;
        const mfaVerified = session?.mfaVerified === true;

        // 3. Already verified + on MFA page → redirect to dashboard
        if (mfaVerified && isMfaPage) {
          return Response.redirect(new URL("/dashboard", nextUrl));
        }

        // 4. MFA required (or user enrolled) + enrolled + not verified → verify page
        if ((mfaRequired || mfaEnrolled) && mfaEnrolled && !mfaVerified && !isMfaPage) {
          return Response.redirect(new URL("/auth/mfa-verify", nextUrl));
        }

        // 5. MFA required + not enrolled + not verified → setup page
        if (mfaRequired && !mfaEnrolled && !mfaVerified && !isMfaPage) {
          return Response.redirect(new URL("/auth/mfa-setup", nextUrl));
        }
      }

      return true;
    },

    async jwt({ token, user, account, trigger, session }) {
      // Capture email from OAuth profile on first sign-in (persists across refreshes)
      if (user?.email) {
        token.email = user.email;
      }

      // Per-session id the MFA challenge marker is bound to (see below). New on
      // every sign-in; minted lazily for a cookie issued before this existed.
      // mfaPassed = this session REALLY completed a TOTP/recovery challenge.
      if (user) {
        token.mfaSid = randomUUID();
        token.mfaPassed = false;
      } else if (!token.mfaSid) {
        token.mfaSid = randomUUID();
      }

      // Local accounts: remember which account + when it signed in, so the
      // claims refresh below can end the session if it's disabled or its
      // password is reset. (Auth.js re-stamps `iat` on every refresh, so it
      // can't be used for this.)
      if (user && account?.provider === "local") {
        token.localAccountId = user.id;
        token.signedInAt = Date.now();
      }

      // Workspace switch request — the client calls update({ switchWorkspaceId })
      // from the workspace switcher. SECURITY: the client's chosen workspace is
      // NEVER trusted on its own. We only honor it if the user has an ACTIVE
      // membership in that workspace (checked here, and re-checked on every claims
      // refresh below). On success we pin token.selectedWorkspaceId and force an
      // immediate claims reload so role/plan/name reflect the new workspace.
      if (trigger === "update" && (session as any)?.switchWorkspaceId) {
        const targetId = String((session as any).switchWorkspaceId);
        const email = (token.email as string | undefined)?.toLowerCase();
        if (email) {
          try {
            const member = await systemQueryOne<{ workspace_id: string }>(
              `SELECT workspace_id FROM workspace_members
               WHERE user_email = $1 AND workspace_id = $2::uuid AND status = 'active'
               LIMIT 1`,
              [email, targetId]
            );
            if (member) {
              token.selectedWorkspaceId = member.workspace_id;
              token.permissionsRefreshedAt = 0; // force the claims reload below
              console.log(`[AUTH] Workspace switch: ${email} -> ${member.workspace_id}`);
            } else {
              console.warn(
                `[AUTH] Workspace switch DENIED (not an active member): ${email} -> ${targetId}`
              );
            }
          } catch (err) {
            console.error(`[AUTH] Workspace switch check failed: ${String(err)}`);
          }
        }
      }

      // Grant mfaPassed ONLY from a server-authoritative challenge marker.
      // The verify / recovery / verify-setup routes set user_mfa.challenge_passed_at
      // after checking a real TOTP/recovery code; the client's update() payload is
      // NEVER trusted (trusting it was a full MFA bypass). The marker is single-use,
      // short-lived and bound to the session that passed it (challenge_sid): another
      // session of the same account — e.g. one opened with a phished password —
      // can't pick it up. One UPDATE both checks and consumes, so two sessions
      // racing for the same marker can't both win.
      if (trigger === "update" && !token.mfaPassed) {
        try {
          const email = (token.email as string | undefined)?.toLowerCase();
          if (email && token.mfaSid) {
            const consumed = await systemExecuteCounted(
              `UPDATE user_mfa SET challenge_passed_at = NULL, challenge_sid = NULL, updated_at = now()
                WHERE user_email = $1 AND challenge_sid = $2::uuid
                  AND challenge_passed_at >= now() - ($3::bigint * interval '1 millisecond')
                RETURNING user_email`,
              [email, String(token.mfaSid), MFA_LIMITS.CHALLENGE_TTL_MS]
            );
            console.log(`[API CALL] ${new Date().toISOString()} [AUTH] MFA challenge consume rows=${consumed}`);
            if (consumed > 0) {
              token.mfaPassed = true;
              token.mfaVerified = true;
              console.log(`[AUTH] MFA challenge consumed for ${email}`);
            }
          }
        } catch (err) {
          console.error(`[AUTH] MFA challenge check failed: ${String(err)}`);
        }
      }

      // Refresh workspace/role claims on sign-in, explicit trigger, or every 5 min
      const now = Date.now();
      const lastRefresh = (token.permissionsRefreshedAt as number) || 0;
      const shouldRefresh =
        user || trigger === "update" || now - lastRefresh > CLAIMS_REFRESH_MS;

      if (shouldRefresh && token.email) {
        try {
          // Local accounts: disabled, or password changed after this sign-in →
          // end the session (null makes Auth.js clear the cookie). Skipped on the
          // sign-in request itself — authorize() just verified the account.
          if (token.localAccountId && !user) {
            const local = await systemQueryOne<{ live: boolean; pwd_changed_ms: string }>(
              `SELECT (deleted_at IS NULL) AS live,
                      (EXTRACT(EPOCH FROM password_changed_at) * 1000)::bigint AS pwd_changed_ms
                 FROM local_accounts
                WHERE id = $1::uuid
                LIMIT 1`,
              [String(token.localAccountId)]
            );
            console.log(`[API CALL] ${new Date().toISOString()} [AUTH] local account recheck rows=${local ? 1 : 0}`);
            const signedInAt = Number(token.signedInAt) || 0;
            const live = local?.live === true || String(local?.live) === "true";
            if (!local || !live || Number(local.pwd_changed_ms) > signedInAt) {
              console.warn(`[AUTH] Local session ended (account disabled or password reset): ${String(token.email)}`);
              return null;
            }
          }

          // Active workspace membership + workspace details + settings.
          // Prefer the user's SELECTED workspace ($2, set by the switcher); fall
          // back to a DETERMINISTIC first (oldest workspace) when no selection or
          // when the selected membership was revoked — never an arbitrary row.
          const selectedId = (token.selectedWorkspaceId as string | undefined) ?? null;
          const m = await systemQueryOne<{
            workspace_id: string;
            role: string;
            name: string;
            slug: string;
            db_identifier: string;
            settings: Record<string, unknown>;
            totp_enabled: boolean | null;
          }>(
            // ONE query: workspace membership + details + MFA enrollment (LEFT JOIN
            // user_mfa). Was two round-trips; merged so a refresh is a single hit.
            `SELECT wm.workspace_id, wm.role,
                    w.name, w.slug, w.db_identifier, w.settings,
                    um.totp_enabled
             FROM workspace_members wm
             JOIN workspaces w ON w.id = wm.workspace_id
             LEFT JOIN user_mfa um ON um.user_email = wm.user_email
             WHERE wm.user_email = $1 AND wm.status = 'active'
             ORDER BY (wm.workspace_id = $2::uuid) DESC, w.created_at ASC, w.id ASC
             LIMIT 1`,
            [(token.email as string).toLowerCase(), selectedId]
          );
          console.log(`[API CALL] ${new Date().toISOString()} [AUTH] claims query rows=${m ? 1 : 0}`);

          token.workspaceId = m?.workspace_id ?? null;
          // Reconcile selection to what actually loaded — self-heals if the chosen
          // workspace membership was revoked (falls back and re-pins to the fallback).
          token.selectedWorkspaceId = m?.workspace_id ?? null;
          token.workspaceName = m?.name ?? null;
          token.workspaceSlug = m?.slug ?? null;
          token.dbIdentifier = m?.db_identifier ?? null;
          token.orgRole = m?.role ?? null;

          // MFA claims — the gateway returns the `settings` JSONB as a string,
          // so it MUST be parsed before reading keys. Reading `.mfaRequired` off
          // the raw string yields undefined → MFA enforcement silently disabled.
          const wsSettings = parseJsonbColumn<Record<string, unknown>>(m?.settings, {});
          const mfaRequired = wsSettings.mfaRequired === true;
          token.mfaRequired = mfaRequired;

          // MFA enrollment came back on the same row (LEFT JOIN above).
          token.mfaEnrolled = m?.totp_enabled ?? false;

          // Recomputed on EVERY refresh, not just at sign-in: verified means this
          // session passed a challenge, or MFA doesn't apply to it. Switching into a
          // workspace that requires MFA (or an admin turning it on) therefore drops
          // a session that never passed one back to the challenge, instead of
          // carrying over a "verified" earned where MFA wasn't needed.
          token.mfaVerified = token.mfaPassed === true || (!mfaRequired && !token.mfaEnrolled);

          // OAuth providers already verify email — auto-mark on first sign-in
          if (!token.emailVerified && account?.type !== "credentials") {
            token.emailVerified = true;
          }

          token.permissionsRefreshedAt = now;
          console.log(
            `[AUTH] JWT refreshed: email=${token.email} workspace=${token.workspaceId} role=${token.orgRole} mfaReq=${token.mfaRequired} mfaEnr=${token.mfaEnrolled} mfaVer=${token.mfaVerified}`
          );
        } catch (err) {
          console.error(`[AUTH] Permission refresh failed: ${String(err)}`);
          const hadClaims = !!token.permissionsRefreshedAt;
          // CRITICAL: back off on failure. The timestamp was previously only set on
          // SUCCESS, so a slow/429ing gateway meant shouldRefresh stayed true and we
          // re-ran the 2 permission queries on EVERY request — hammering the gateway
          // and preventing it from recovering. Advance the timestamp so the next
          // attempt is ~30s out, not every request. Existing claims persist (fail-open).
          token.permissionsRefreshedAt = now - 5 * 60 * 1000 + 30 * 1000;
          // Only null claims on the very first sign-in (no prior successful refresh).
          if (!hadClaims) {
            token.workspaceId = null;
            token.workspaceName = null;
            token.workspaceSlug = null;
            token.dbIdentifier = null;
            token.orgRole = null;
            token.mfaRequired = false;
            token.mfaEnrolled = false;
            token.mfaVerified = false; // fail CLOSED — never auto-grant MFA on DB error
          }
        }
      }

      return token;
    },

    session({ session, token }) {
      if (session.user) {
        // Attach workspace context so dostuff.ts getDomainFromSession() works
        (session as any).workspaceId = token.workspaceId as string | null;
        (session as any).workspaceName = token.workspaceName as string | null;
        (session as any).workspaceSlug = token.workspaceSlug as string | null;
        (session as any).dbIdentifier = token.dbIdentifier as string | null;
        (session as any).orgRole = token.orgRole as string | null;
        // MFA claims
        (session as any).mfaVerified = token.mfaVerified ?? false;
        (session as any).mfaRequired = token.mfaRequired ?? false;
        (session as any).mfaEnrolled = token.mfaEnrolled ?? false;
        (session as any).mfaPassed = token.mfaPassed ?? false;
        // Opaque, powerless on its own: the verify routes bind the challenge
        // marker to it server-side.
        (session as any).mfaSid = token.mfaSid ?? null;
      }
      return session;
    },
  },
});
