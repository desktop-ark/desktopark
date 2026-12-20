// NextAuth v5 module augmentation — DesktopArk.
//
// These custom claims are populated by the JWT/session callbacks in `auth.ts`
// (workspace context + MFA state) and read across the API routes via
// `session.<field>` and `getDbParams(session)`. Declaring them here makes the
// whole codebase type-safe instead of relying on `(session as any)` casts.
//
// `export {}` makes this file a module so `declare module` MERGES with
// NextAuth's own interface rather than shadowing it.
export {};

declare module "next-auth" {
  interface Session {
    workspaceId: string | null;
    workspaceSlug: string | null;
    dbIdentifier: string | null;
    orgRole: string | null;
    mfaVerified: boolean;
    mfaRequired: boolean;
    mfaEnrolled: boolean;
    /** This session actually completed a TOTP/recovery challenge. */
    mfaPassed: boolean;
    /** Per-session id the MFA challenge marker is bound to (null on bearer sessions). */
    mfaSid: string | null;
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    workspaceId?: string | null;
    workspaceSlug?: string | null;
    dbIdentifier?: string | null;
    orgRole?: string | null;
    mfaVerified?: boolean;
    mfaRequired?: boolean;
    mfaEnrolled?: boolean;
    mfaPassed?: boolean;
    mfaSid?: string;
    permissionsRefreshedAt?: number;
    emailVerified?: boolean;
  }
}
