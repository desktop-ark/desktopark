// @ts-nocheck — BENCHED: AWS desktops are not being pursued right now
// Type-checking is disabled for this file until we revisit it;
// remove this directive and restore the @aws-sdk/client-workspaces dependency
// when AWS WorkSpaces is back on the roadmap.
// ============================================================================
// AWS WorkSpaces Provider — PARKED (feature on hold)
//
// The `@aws-sdk/client-workspaces` dependency was removed from package.json
// because the pinned version no longer resolves on npm and AWS desktops are not
// in use yet.
//
// WARNING — the implementation is NOT recoverable from git. Verified 2026-08-06:
// this file's first commit already contained only this stub, so there is no
// earlier revision to restore. Reviving AWS means writing the provider fresh.
//
// Note also that WorkSpaces speaks PCoIP/DCV, not RDP, so our FreeRDP client
// cannot connect to it — AWS support would be management-only unless we pursue
// the WorkSpaces Core partner program.
//
// To revive: re-add `@aws-sdk/client-workspaces` to package.json, write the
// provider, and restore the `aws-workspaces` case in ../factory.ts.
// ============================================================================

/**
 * Parked stub. Constructing this throws so we fail loudly rather than silently
 * no-op (per project conventions). The factory short-circuits before reaching
 * here, but this guards against any direct instantiation.
 */
export class AwsWorkspacesProvider {
  constructor() {
    throw new Error("AWS WorkSpaces provider is parked / not available");
  }
}
