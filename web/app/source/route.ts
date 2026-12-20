import { NextResponse } from "next/server";
import { getSourceUrl } from "@/lib/source-offer";

// ============================================================================
// GET /source — the AGPL-3.0 §13 source offer (lib/source-offer.ts).
//
// Public on purpose: the offer is for everyone who interacts with the app,
// including people who haven't signed in. Redirects to the configured source
// URL; no DB, no user input, nothing to rate limit.
// ============================================================================

export const dynamic = "force-dynamic";

export function GET() {
  const ts = new Date().toISOString();
  try {
    const url = getSourceUrl();
    console.log(`[API CALL] ${ts} GET /source -> redirect`);
    return NextResponse.redirect(url, 302);
  } catch (error) {
    console.error(`[API CALL] ${ts} GET /source error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
