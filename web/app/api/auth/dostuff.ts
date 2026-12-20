import {Session} from "next-auth";
import { NextResponse } from "next/server";
import { queryOne, execute, systemQueryOne } from '@/lib/db';

// Re-export all pure validation utilities from lib/validation.ts
// so existing server-side imports from '@/app/api/dostuff' continue to work.
export {
  FIELD_LIMITS,
  type ValidationResult,
  MAX_FILE_SIZE,
  MAX_BATCH_UPLOAD_FILES,
  MAX_PDF_FEATURE_SIZE,
  MAX_PDF_FEATURE_SIZE_MB,
  MAX_EMAIL_ATTACHMENT_SIZE,
  MAX_EMAIL_ATTACHMENT_SIZE_MB,
  ALLOWED_UPLOAD_MIME_TYPES,
  ALLOWED_UPLOAD_EXTENSIONS,
  FILE_INPUT_ACCEPT,
  EXTRACTION_LIMITS,
  SIGNATURE_LIMITS,
  PDF_OPERATION_LIMITS,
  WORKSPACE_LIMITS,
  GENERIC_MODELS,
  isGenericModel,
  isPdfWithinFeatureLimit,
  getPdfSizeError,
  validateFileExtension,
  validateFileMimeType,
  validateFileForEmailAttachment,
  sanitizeInput,
  sanitizeExcelValue,
  validateTextField,
  validatePositiveInteger,
  validateEmail,
  validateEmailField,
  validatePhone,
  validateName,
  validateUuid,
  validateDesktopId,
  validateFilenameTemplate,
  sanitizeFilename,
  validatePostalCode,
  validatePassword,
  validateTags,
  validateWorkspaceName,
  validateTotpCode,
  validateRecoveryCode,
} from '@/lib/validation';

export async function validateApiKey(
  _req: Request,
  session?: Session | null,
  requiredPermissions?: string[]
): Promise<{success: boolean, message: string}> {
  if (!session) {
    return {
      success: false,
      message: 'For your security, we signed you out due to inactivity. Please refresh the page to sign in again.'
    };
  }

  if (!session.user?.email) {
    return {
      success: false,
      message: 'Your session is incomplete. Please refresh the page to sign in again.'
    };
  }

  // User is authenticated, grant access
  return {
    success: true,
    message: 'OK'
  };
}

/**
 * Centralized domain extraction from workspace session context.
 * domain = workspace slug (used as tenant filter in all queries)
 * sanitizedDomain = workspace db_identifier (tenant database name)
 *
 * @param session - Next-auth session object
 * @returns Object containing domain info for multi-tenant queries
 */
export function getDomainFromSession(session?: Session | null): {
  userEmail: string | null;
  domain: string | null;
  sanitizedDomain: string;
  shouldFilter: boolean;
  workspaceId: string | null;
} {
  const userEmail = session?.user?.email || null;

  if (!userEmail) {
    return {
      userEmail: null,
      domain: null,
      sanitizedDomain: 'desktop',
      shouldFilter: true,
      workspaceId: null,
    };
  }

  // Use workspace context from session (populated by auth.ts JWT callback)
  const domain = session?.workspaceSlug || null;
  const sanitizedDomain = session?.dbIdentifier || 'desktop';
  const workspaceId = session?.workspaceId || null;

  if (!domain || !sanitizedDomain || sanitizedDomain === 'unknown') {
    console.error(`[Auth] getDomainFromSession: No workspace context for ${userEmail}`);
  }

  return {
    userEmail,
    domain,
    sanitizedDomain,
    shouldFilter: true,
    workspaceId,
  };
}

/**
 * Sanitize email for use in blob storage paths
 * Removes all special characters, keeps only alphanumeric
 * @param email - User email address
 * @returns Sanitized email string safe for blob paths
 */
export function sanitizeEmailForBlob(email: string): string {
  if (!email) return 'unknown';
  return email.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
}

/**
 * Generate blob storage path for a document
 * Structure: {sanitizedDomain}/{sanitizedEmail}/{blobKey}.{ext}
 *
 * @param sanitizedDomain - Cleaned domain (e.g., "acmecorpcom")
 * @param email - User email
 * @param blobKey - UUID blob key
 * @param extension - File extension (e.g., "pdf")
 * @returns Full blob path
 */
export function generateBlobPath(
  sanitizedDomain: string,
  email: string,
  blobKey: string,
  extension: string
): string {
  const sanitizedEmail = sanitizeEmailForBlob(email);
  const cleanExt = extension.replace(/^\./, '').toLowerCase();

  return `${sanitizedDomain}/${sanitizedEmail}/${blobKey}.${cleanExt}`;
}

/**
 * Parse blob path back to components
 * @param blobPath - Full blob path
 * @returns Parsed components or null if invalid
 */
export function parseBlobPath(blobPath: string): {
  domain: string;
  user: string;
  blobKey: string;
  extension: string;
} | null {
  const parts = blobPath.split('/');
  if (parts.length !== 3) return null;

  const [domain, user, filename] = parts;
  const lastDot = filename.lastIndexOf('.');
  if (lastDot === -1) return null;

  const blobKey = filename.substring(0, lastDot);
  const extension = filename.substring(lastDot + 1);

  return { domain, user, blobKey, extension };
}

/**
 * Check if the current session user has a specific org role
 * Uses the cached orgRole from JWT session
 * @param session - NextAuth session object
 * @param requiredRole - Role to check for ('admin' or 'member')
 * @returns boolean
 */
export function userHasRole(session: any, requiredRole: 'admin' | 'member'): boolean {
  if (!session) return false;
  const orgRole = session.orgRole as string | undefined;
  if (!orgRole) return false;
  if (requiredRole === 'member') return orgRole === 'admin' || orgRole === 'member';
  return orgRole === requiredRole;
}

/**
 * Middleware function to require a specific org role for API access
 * Uses the cached orgRole from JWT session
 * @param session - NextAuth session object
 * @param requiredRole - Role to check for ('admin' or 'member')
 * @returns NextResponse with error if unauthorized, null if authorized
 */
export function requireRole(session: any, requiredRole: 'admin' | 'member') {
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  if (!userHasRole(session, requiredRole)) {
    console.error(`[Auth] Role check failed: user ${session.user?.email} needs '${requiredRole}' role, has '${session.orgRole || 'none'}'`);
    return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 });
  }

  return null; // Authorized
}

/**
 * Convenience helper: require admin role
 * @param session - NextAuth session object
 * @returns NextResponse with error if not admin, null if authorized
 */
export function requireAdmin(session: any) {
  return requireRole(session, 'admin');
}

/**
 * Guard: require that the session has a workspace attached.
 * Returns NextResponse with 400 + code: 'NO_WORKSPACE' if workspaceId is null.
 * Returns null if workspace exists (caller can proceed).
 *
 * Usage:
 *   const wsCheck = requireWorkspace(session);
 *   if (wsCheck) return wsCheck;
 */
export function requireWorkspace(session: any): NextResponse | null {
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  if (!session.workspaceId) {
    console.error(`[Auth] requireWorkspace: user ${session.user?.email} has no workspace`);
    return NextResponse.json(
      { error: 'No workspace configured. Please create a workspace first.', code: 'NO_WORKSPACE' },
      { status: 400 }
    );
  }

  return null; // Has workspace
}

/**
 * Get org role from database in real-time (not cached JWT).
 * Queries workspace_members in system DB.
 * Use this for admin-sensitive operations where stale JWT cache is unacceptable.
 *
 * @param email - User email
 * @param workspaceId - Workspace UUID
 * @returns 'admin' | 'member' | null
 */
export async function getOrgRoleFromDb(
  email: string,
  workspaceId: string
): Promise<'admin' | 'member' | null> {
  try {
    const row = await systemQueryOne<{ role: string }>(
      `SELECT role FROM workspace_members WHERE workspace_id = $1 AND user_email = $2 AND status = 'active'`,
      [workspaceId, email.toLowerCase()]
    );
    // Anything other than admin/member (e.g. a retired role) carries no rights.
    if (row?.role !== 'admin' && row?.role !== 'member') return null;
    return row.role;
  } catch (error) {
    console.error('[Auth] Error fetching org role from DB:', String(error));
    return null;
  }
}

/**
 * Real-time admin check from database.
 * Queries workspace_members in system DB.
 * Use for admin-sensitive operations to prevent stale JWT exploits.
 */
export async function requireAdminFromDb(session: any): Promise<NextResponse | null> {
  if (!session?.user?.email) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { workspaceId } = getDomainFromSession(session);
  if (!workspaceId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const role = await getOrgRoleFromDb(session.user.email, workspaceId);
  if (role !== 'admin') {
    console.error(`[Auth] Real-time admin check failed for ${session.user.email}: role=${role}`);
    return NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 });
  }

  return null; // Authorized
}

/**
 * Get database query parameters from session.
 * dbIdentifier = workspace's db_identifier (tenant database name)
 * domain = workspace slug (for WHERE domain = $1 in queries - legacy name)
 * workspace = workspace slug (preferred alias for domain)
 *
 * @param session - Next-auth session object
 * @returns Object containing dbIdentifier, domain/workspace, and userid for query function
 */
export function getDbParams(session?: Session | null): {
  dbIdentifier: string;
  domain: string;
  workspace: string;
  userid: string | null;
} {
  const userid = session?.user?.email || null;
  const slug = session?.workspaceSlug || null;
  const dbIdentifier = session?.dbIdentifier || null;
  const workspaceId = session?.workspaceId || null;

  // FAIL CLOSED. This previously fell back to dbIdentifier='desktop' / slug='unknown'
  // when a user had no workspace — which silently routed EVERY workspaceless user
  // into the same shared 'desktop' tenant DB under `WHERE workspace = 'unknown'`,
  // collapsing all of their rows into one shared bucket (a cross-tenant data bleed
  // waiting to happen once sign-up is open).
  //
  // Instead we return EMPTY routing fields. The DB layer (lib/db.ts query/execute)
  // refuses to run on an empty dbIdentifier, so a missing workspace aborts the
  // tenant query rather than guessing a shared tenant. Audit logging is
  // fire-and-forget (logActivity swallows the refusal), so per-user/auth flows
  // like MFA are unaffected. (Never silently fall back on critical values.)
  if (!workspaceId || !slug || !dbIdentifier) {
    console.error(
      `[Auth] getDbParams: missing workspace context for ${userid ?? "unknown"} ` +
        `(workspaceId=${workspaceId ?? "null"} slug=${slug ?? "null"} db=${dbIdentifier ?? "null"}) — ` +
        `tenant query will be refused`
    );
    return { dbIdentifier: "", domain: "", workspace: "", userid };
  }

  return {
    dbIdentifier,
    domain: slug,
    workspace: slug,
    userid,
  };
}

// ============================================================================
// Activity Logging
// ============================================================================

/**
 * Fire-and-forget activity logger.
 * Errors are logged server-side but never thrown — callers won't block.
 */
export async function logActivity(
  dbIdentifier: string,
  workspace: string,
  userEmail: string,
  action: string,
  resourceType?: string | null,
  resourceId?: string | null,
  details?: Record<string, unknown> | null,
  ipAddress?: string | null,
): Promise<void> {
  try {
    await execute(
      `INSERT INTO user_activity_log (workspace, user_email, action, resource_type, resource_id, details, ip_address)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
      [
        workspace,
        userEmail.toLowerCase(),
        action,
        resourceType ?? null,
        resourceId ?? null,
        details ? JSON.stringify(details) : '{}',
        ipAddress ?? null,
      ],
      dbIdentifier
    );
    console.log(`[Activity] Logged: ${action} by ${userEmail} (workspace: ${workspace})`);
  } catch (error) {
    console.error('[Activity] Failed to log activity:', String(error));
  }
}