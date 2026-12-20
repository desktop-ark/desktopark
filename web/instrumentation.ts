// Runs once when the server starts (Next.js instrumentation hook; never during
// `next build`). Required runtime config that no request path would otherwise
// touch early is checked here, so a misconfigured deployment fails loudly at
// start instead of on some later click.

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { getSourceUrl } = await import("@/lib/source-offer");
  getSourceUrl(); // throws when DESKTOPARK_SOURCE_URL is missing/invalid
}
