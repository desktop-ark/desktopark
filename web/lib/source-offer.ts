// ============================================================================
// AGPL-3.0 §13 source offer — SERVER-SIDE ONLY.
//
// Everyone who uses DesktopArk over a network must be offered the source of the
// version they are using. DESKTOPARK_SOURCE_URL says where that is, and
// /source (app/source/route.ts) redirects there:
//   - release images bake in the exact tag (https://github.com/…/tree/v1.2.3)
//   - a MODIFIED deployment must point it at its own source (fork, tag, tarball)
//
// REQUIRED, no default: a deployment without it fails at server start
// (instrumentation.ts) instead of silently linking to source that may not match
// what's actually running.
// ============================================================================

export function getSourceUrl(): string {
  const raw = process.env.DESKTOPARK_SOURCE_URL?.trim() ?? "";
  if (!raw) {
    throw new Error(
      "DESKTOPARK_SOURCE_URL is not set — point it at the source of the version you run (release images set it; a modified build must use its own source URL)"
    );
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("DESKTOPARK_SOURCE_URL is not a valid URL");
  }
  if (url.protocol !== "https:") {
    throw new Error("DESKTOPARK_SOURCE_URL must be an https:// URL");
  }
  return url.toString();
}
