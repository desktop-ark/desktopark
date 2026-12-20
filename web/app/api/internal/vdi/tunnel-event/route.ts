import { NextResponse } from "next/server";
import { authenticateInternal } from "@/lib/internal-auth";
import { markSessionOpened, markSessionClosedByJti } from "@/lib/sessions/session-store";

// ============================================================================
// INTERNAL — POST /api/internal/vdi/tunnel-event
//
// The DMZ relay's authoritative connect/disconnect signal (layer 2). The relay
// fires this fire-and-forget when a tunnel pump opens and again when it closes,
// keyed by the token jti. The close event is what clears zombie sessions that a
// client never released (crash / closed lid / dropped beacon) — without it a
// dead session holds a concurrency slot until the inactivity timeout.
//
// Guarded by x-internal-secret, NOT a user session. Two callers:
//   - a per-relay KEY (drk_…, lib/machine-keys.ts): the update is additionally
//     scoped to the key's workspace, so a customer's relay can only stamp its own
//     tenant's sessions even if it learned another tenant's jti.
//   - the legacy global secret (our own relays): match by jti alone (a random UUID).
//
// Body:   { jti: string, event: "open" | "close", bytesUp?, bytesDown? }
// Header: x-internal-secret: <VDI_INTERNAL_SECRET>
// Returns { ok: true }
// ============================================================================

export async function POST(req: Request) {
  const ts = new Date().toISOString();
  // allowLegacyGlobal: legacy-hs256 relays (needed for in-browser sessions)
  // still report with VDI_INTERNAL_SECRET. Narrow blast radius: a global caller
  // can only flip a session it names by its random jti.
  const authn = await authenticateInternal(req, ["relay"], { allowLegacyGlobal: true });
  if (!authn.ok) return authn.response;
  // null = legacy global caller (jti-only match, as before).
  const scopeWorkspace = authn.caller.kind === "machine" ? authn.caller.identity.workspace : null;

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const jti = typeof body.jti === "string" ? body.jti : "";
  const event = body.event === "open" ? "open" : body.event === "close" ? "close" : "";
  if (!jti || !event) {
    return NextResponse.json({ error: "Missing jti or event" }, { status: 400 });
  }

  const bytesUp = typeof body.bytesUp === "number" ? Math.floor(body.bytesUp) : null;
  const bytesDown = typeof body.bytesDown === "number" ? Math.floor(body.bytesDown) : null;

  try {
    if (event === "open") {
      await markSessionOpened(jti, scopeWorkspace);
    } else {
      await markSessionClosedByJti(jti, { bytesUp, bytesDown, reason: "relay", workspace: scopeWorkspace });
    }
    console.log(`[API CALL] ${ts} tunnel-event: ${event} jti=${jti.slice(0, 8)}`);
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error(`[API CALL] ${ts} tunnel-event error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
