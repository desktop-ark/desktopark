import { NextRequest, NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";

// ---------------------------------------------------------------------------
// Route protection runs in middleware, which Vercel executes on the EDGE
// runtime. It therefore MUST NOT import "@/auth": that pulls the NextAuth
// PostgresAdapter + DB-touching callbacks (and @auth/core's server internals)
// into the edge bundle, which Vercel rejects with:
//   The Edge Function "middleware" is referencing unsupported modules: @/auth
//
// Instead we decode the session JWT directly with getToken() — edge-safe, it
// only verifies the cookie with AUTH_SECRET. This mirrors the `authorized`
// callback that used to live in auth.ts; the heavy adapter/DB config there is
// only needed by the Node-runtime API routes + NextAuth handlers, never here.
// (This is the same middleware pattern we use across our other apps.)
// ---------------------------------------------------------------------------

// ── IP allowlist for the machine-to-machine INTERNAL routes ──
// /api/internal/* authenticates machine keys (x-internal-secret). Restrict who
// can even REACH it to the agents' known egress IP(s) — defense in depth.
// FAIL CLOSED: an empty list blocks every caller (loud log); allowing everyone
// takes an explicit "0.0.0.0/0". Configure VDI_INTERNAL_ALLOWED_IPS
// (comma-separated exact IPv4s and/or CIDRs, e.g. "203.0.113.0/24").
function normalizeIp(ip: string): string {
  return ip.replace(/^::ffff:/i, "").trim(); // strip IPv4-mapped-IPv6 prefix
}
function clientIp(req: NextRequest): string {
  const xff = req.headers.get("x-forwarded-for");
  if (xff) return normalizeIp(xff.split(",")[0]);
  return normalizeIp(req.headers.get("x-real-ip") ?? "");
}
function ipToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    const o = Number(part);
    if (!Number.isInteger(o) || o < 0 || o > 255) return null;
    n = (n << 8) | o;
  }
  return n >>> 0;
}
function ipAllowed(ip: string, list: string[]): boolean {
  const ipInt = ipToInt(ip);
  if (ipInt === null) return false;
  for (const raw of list) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry.includes("/")) {
      const [net, bitsStr] = entry.split("/");
      const netInt = ipToInt(net);
      const bits = Number(bitsStr);
      if (netInt === null || !Number.isInteger(bits) || bits < 0 || bits > 32) continue;
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      if ((ipInt & mask) === (netInt & mask)) return true;
    } else {
      const entryInt = ipToInt(entry);
      if (entryInt !== null && entryInt === ipInt) return true;
    }
  }
  return false;
}
/** Returns a 403 response when the caller's IP isn't allowlisted, else null. */
function guardInternalRoute(req: NextRequest): NextResponse | null {
  const allow = (process.env.VDI_INTERNAL_ALLOWED_IPS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (allow.length === 0) {
    // FAIL CLOSED: an unset allowlist used to mean "anyone". To really allow
    // every address, say so explicitly with 0.0.0.0/0.
    console.error(
      `[MIDDLEWARE] [BLOCKED] VDI_INTERNAL_ALLOWED_IPS not set — refusing internal route ${req.nextUrl.pathname} (set your agents'/relays' egress IPs, or 0.0.0.0/0 to allow all)`
    );
    return new NextResponse(JSON.stringify({ error: "Forbidden" }), {
      status: 403,
      headers: { "content-type": "application/json" },
    });
  }
  const ip = clientIp(req);
  if (ipAllowed(ip, allow)) return null;
  console.warn(`[MIDDLEWARE] [BLOCKED] internal route ip=${ip || "unknown"} path=${req.nextUrl.pathname}`);
  return new NextResponse(JSON.stringify({ error: "Forbidden" }), {
    status: 403,
    headers: { "content-type": "application/json" },
  });
}

const isProtected = (p: string) =>
  p.startsWith("/dashboard") || p.startsWith("/admin") || p.startsWith("/connect");

const isMfaPage = (p: string) =>
  p === "/auth/mfa-verify" || p === "/auth/mfa-setup";

function sessionCookieName(): string {
  return process.env.NODE_ENV === "production"
    ? "__Secure-authjs.session-token"
    : "authjs.session-token";
}

export async function middleware(req: NextRequest) {
  const { nextUrl } = req;
  const path = nextUrl.pathname;

  // Machine-to-machine internal routes: IP allowlist only (no session — the agent
  // isn't a user). Runs BEFORE the route's shared-secret check = layered defense.
  if (path.startsWith("/api/internal/")) {
    return guardInternalRoute(req) ?? NextResponse.next();
  }

  const protectedRoute = isProtected(path);
  const mfaPage = isMfaPage(path);

  // Nothing to gate on this path.
  if (!protectedRoute && !mfaPage) return NextResponse.next();

  // AUTH_SECRET is the NextAuth v5 signing secret (NEXTAUTH_SECRET kept as the
  // legacy alias). No dummy fallback: if it's missing we fail CLOSED and log
  // loudly rather than silently treating the request as authenticated.
  const secret = process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET;
  if (!secret) {
    console.error(
      "[Auth Middleware] AUTH_SECRET is not set — cannot verify session; failing closed"
    );
    return NextResponse.redirect(new URL("/auth/signin", nextUrl));
  }

  const token = await getToken({ req, secret, cookieName: sessionCookieName() });

  // 1. Not signed in (or token unreadable) → sign-in page.
  if (!token) {
    return NextResponse.redirect(new URL("/auth/signin", nextUrl));
  }

  const mfaRequired = token.mfaRequired === true;
  const mfaEnrolled = token.mfaEnrolled === true;
  const mfaVerified = token.mfaVerified === true;

  // 2. Already verified but sitting on an MFA page → desktops (the home view).
  if (mfaVerified && mfaPage) {
    return NextResponse.redirect(new URL("/dashboard/desktops", nextUrl));
  }

  // 3. Enrolled but not yet verified, off the MFA page → verify.
  if ((mfaRequired || mfaEnrolled) && mfaEnrolled && !mfaVerified && !mfaPage) {
    return NextResponse.redirect(new URL("/auth/mfa-verify", nextUrl));
  }

  // 4. MFA required but not enrolled, off the MFA page → setup.
  if (mfaRequired && !mfaEnrolled && !mfaVerified && !mfaPage) {
    return NextResponse.redirect(new URL("/auth/mfa-setup", nextUrl));
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    "/dashboard/:path*",
    "/admin/:path*",
    "/connect/:path*",
    "/auth/mfa-verify",
    "/auth/mfa-setup",
    // Machine-to-machine routes get the IP allowlist. Every other API route does
    // its own auth (lib/api-auth.ts), so middleware doesn't need to see it.
    "/api/internal/:path*",
  ],
};
