import { NextResponse } from "next/server";
// The ORIGINAL NextAuth auth() — issuing a native auth code requires a real web
// session, exactly like minting a token does. A bearer token must never be able
// to bootstrap another credential (no token chains).
import { auth } from "@/auth";
import { getDbParams, requireWorkspace, logActivity } from "@/app/api/auth/dostuff";
import { validatePkceChallenge } from "@/lib/validation";
import {
  issueAuthCode,
  isNativeClient,
  NATIVE_CLIENTS,
  AuthCodeLimitError,
} from "@/lib/desktop-auth-codes";

/**
 * POST /api/auth/desktop-token/authorize
 *
 * Step 2 of the native (mobile) sign-in handoff. Mints a SHORT-LIVED, SINGLE-USE
 * code bound to the caller's PKCE challenge. Called by /desktop-callback from
 * inside the OAuth browser session — never by the native app directly.
 *
 * Returns a code, NOT a token. The code is what travels through the untrusted
 * URL-scheme redirect; it is worthless without the verifier the app kept in
 * memory. See lib/desktop-auth-codes.ts for the full threat model.
 *
 * Body: { clientKey: string, codeChallenge: string }
 * Returns: { code, expiresAt }
 */
export async function POST(req: Request) {
  const ts = new Date().toISOString();

  const session = await auth();
  if (!session) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  // Same gate as the token mint — a code becomes a token, so it inherits the bar.
  if ((session as any).mfaVerified !== true) {
    return NextResponse.json({ error: "MFA verification required" }, { status: 403 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  let body: { clientKey?: unknown; codeChallenge?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid sign-in request" }, { status: 400 });
  }

  const clientKey = typeof body.clientKey === "string" ? body.clientKey : "";
  if (!isNativeClient(clientKey)) {
    console.error(
      `[API CALL] ${ts} desktop-token/authorize: unknown native client "${clientKey.slice(0, 32)}"`
    );
    return NextResponse.json({ error: "Invalid sign-in request" }, { status: 400 });
  }

  const codeChallenge = typeof body.codeChallenge === "string" ? body.codeChallenge.trim() : "";
  const challengeCheck = validatePkceChallenge(codeChallenge);
  if (!challengeCheck.valid) {
    console.error(`[API CALL] ${ts} desktop-token/authorize: malformed code challenge`);
    return NextResponse.json({ error: "Invalid sign-in request" }, { status: 400 });
  }

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  const userEmail = userid ?? "unknown";
  const sess = session as unknown as { workspaceId: string };

  try {
    const issued = await issueAuthCode({
      clientKey,
      codeChallenge,
      userEmail,
      workspaceId: sess.workspaceId,
      workspaceSlug: workspace,
      dbIdentifier,
      deviceLabel: NATIVE_CLIENTS[clientKey].deviceLabel,
      mfaPassed: (session as any).mfaPassed === true,
    });

    const ipAddress =
      req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip") ?? null;
    await logActivity(
      dbIdentifier,
      workspace,
      userEmail,
      "native_auth_code_issued",
      "desktop_auth_code",
      null,
      { clientKey, expiresAt: issued.expiresAt },
      ipAddress
    );

    console.log(
      `[API CALL] ${ts} desktop-token/authorize: code issued for ${userEmail} (client=${clientKey})`
    );

    return NextResponse.json(issued);
  } catch (error) {
    if (error instanceof AuthCodeLimitError) {
      console.error(
        `[API CALL] ${ts} desktop-token/authorize: live code cap hit for ${userEmail} (${error.current})`
      );
      return NextResponse.json(
        { error: "Too many sign-in attempts in progress. Try again shortly." },
        { status: 429 }
      );
    }
    console.error(`[API CALL] ${ts} desktop-token/authorize error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
