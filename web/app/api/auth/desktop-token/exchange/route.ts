import { NextResponse } from "next/server";
import { logActivity } from "@/app/api/auth/dostuff";
import { validateAuthCode, validatePkceVerifier } from "@/lib/validation";
import { exchangeAuthCode, isNativeClient } from "@/lib/desktop-auth-codes";
import { createDesktopToken } from "@/lib/desktop-tokens";
import { guardPublicRoute } from "@/lib/rate-limit";

/**
 * POST /api/auth/desktop-token/exchange
 *
 * Final step of the native (mobile) sign-in handoff: trade a one-time code plus
 * the ORIGINAL PKCE verifier for a bearer token.
 *
 * DELIBERATELY UNAUTHENTICATED. The native app has no session and no token yet —
 * that is the whole point of the exchange. The credential presented here is the
 * (code, verifier) pair itself: the code proves a real OAuth session completed
 * moments ago, and the verifier proves this is the same app that started it.
 * Identity is read from the CODE ROW, never from the request body, so nothing a
 * caller sends can widen what the resulting token can do.
 *
 * Body: { code, verifier, clientKey }
 * Returns: { token, expiresAt }
 */
export async function POST(req: Request) {
  const ts = new Date().toISOString();

  // FIRST — before parsing a body or touching the DB. This route is open to the
  // internet, so the limiter has to sit in front of the work, not beside it.
  const limited = await guardPublicRoute("nativeTokenExchange", req);
  if (limited) return limited;

  let body: { code?: unknown; verifier?: unknown; clientKey?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid sign-in request" }, { status: 400 });
  }

  const code = typeof body.code === "string" ? body.code.trim() : "";
  const verifier = typeof body.verifier === "string" ? body.verifier.trim() : "";
  const clientKey = typeof body.clientKey === "string" ? body.clientKey : "";

  // Shape checks first — malformed input never reaches a query. All three failures
  // return the SAME message as a bad code, so probing shapes tells an attacker
  // nothing about which half they got wrong.
  if (
    !isNativeClient(clientKey) ||
    !validateAuthCode(code).valid ||
    !validatePkceVerifier(verifier).valid
  ) {
    console.error(`[API CALL] ${ts} desktop-token/exchange: malformed exchange request`);
    return NextResponse.json({ error: "Invalid sign-in request" }, { status: 400 });
  }

  try {
    const result = await exchangeAuthCode({ code, verifier, clientKey });
    if (!result.ok) {
      // One generic 400 for every failure mode. exchangeAuthCode has already
      // logged the real reason server-side (including the loud SECURITY line for
      // a verifier mismatch, which means someone other than the app held the code).
      return NextResponse.json({ error: "Invalid sign-in request" }, { status: 400 });
    }

    const { identity } = result;
    const minted = await createDesktopToken({
      userEmail: identity.userEmail,
      workspaceId: identity.workspaceId,
      workspaceSlug: identity.workspaceSlug,
      dbIdentifier: identity.dbIdentifier,
      deviceLabel: identity.deviceLabel,
      mfaPassed: identity.mfaPassed,
    });

    const ipAddress =
      req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip") ?? null;
    await logActivity(
      identity.dbIdentifier,
      identity.workspaceSlug,
      identity.userEmail,
      "desktop_token_minted",
      "desktop_token",
      null,
      {
        deviceLabel: identity.deviceLabel,
        expiresAt: minted.expiresAt,
        via: "native_pkce_exchange",
        clientKey,
      },
      ipAddress
    );

    console.log(
      `[API CALL] ${ts} desktop-token/exchange: token minted for ${identity.userEmail} (client=${clientKey})`
    );

    // Identity rides back with the token because the native flow, unlike the
    // desktop one, deliberately sends NOTHING through the scheme redirect — so
    // this response is the app's only chance to learn who it just signed in.
    // Every field comes from the CODE ROW (captured from the web session at
    // authorize time), never from the request body, and it tells the caller only
    // what they just proved they are. dbIdentifier is NOT included: it is an
    // internal routing detail the client has no use for.
    return NextResponse.json({
      ...minted,
      userEmail: identity.userEmail,
      workspaceId: identity.workspaceId,
      workspaceSlug: identity.workspaceSlug,
    });
  } catch (error) {
    console.error(`[API CALL] ${ts} desktop-token/exchange error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
