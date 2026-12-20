// ============================================================================
// Raw-tunnel token signing — ONE place that knows how each relay verifies.
//
//   eddsa        — Ed25519 (alg EdDSA) with `aud` = the relay endpoint id.
//                  Private key: TUNNEL_SIGNING_KEY, Vercel-only. Each relay gets
//                  only the public key (TUNNEL_VERIFY_PUBKEY) + its RELAY_ID, so a
//                  customer-hosted relay can verify but never mint, and a token
//                  minted for relay A is refused by relay B (aud).
//   legacy-hs256 — the old shared TUNNEL_HMAC_SECRET (our own relays only).
//
// Server-only. Fails loud on missing/invalid key config — never mints with a
// different scheme than the relay row says.
// ============================================================================

import { createPrivateKey, createPublicKey, type KeyObject } from "crypto";
import { SignJWT, type JWTPayload } from "jose";
import type { RelayTokenMode } from "@/lib/relay-resolver";
import { TUNNEL_HMAC_SECRET_MIN_LENGTH } from "@/lib/tunnel-limits";

export class TunnelSigningConfigError extends Error {}

let cachedSigningKey: KeyObject | null = null;

/** Ed25519 private key from TUNNEL_SIGNING_KEY (base64 of PKCS#8 DER). */
function signingKey(): KeyObject {
  if (cachedSigningKey) return cachedSigningKey;
  const b64 = process.env.TUNNEL_SIGNING_KEY;
  if (!b64) throw new TunnelSigningConfigError("TUNNEL_SIGNING_KEY is not set");
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: Buffer.from(b64, "base64"), format: "der", type: "pkcs8" });
  } catch (e) {
    throw new TunnelSigningConfigError(`TUNNEL_SIGNING_KEY is not a valid PKCS#8 DER key: ${String(e)}`);
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new TunnelSigningConfigError(`TUNNEL_SIGNING_KEY must be Ed25519, got ${key.asymmetricKeyType}`);
  }
  cachedSigningKey = key;
  return key;
}

/**
 * The relay-side TUNNEL_VERIFY_PUBKEY: standard base64 of the RAW 32-byte Ed25519
 * public key. Public by definition — shown to admins in the relay setup panel.
 */
export function relayVerifyPublicKey(): string {
  const jwk = createPublicKey(signingKey()).export({ format: "jwk" }) as { x?: string };
  if (!jwk.x) throw new TunnelSigningConfigError("could not derive the public key");
  return Buffer.from(jwk.x, "base64url").toString("base64");
}

/**
 * Sign a raw-tunnel JWS for a specific relay. `claims` is the payload the relay
 * reads (host, port, wsp, desktopId, desktopName); sub/jti/iat/exp are set here.
 */
export async function signRawTunnelToken(
  relay: { id: string; tokenMode: RelayTokenMode },
  claims: JWTPayload,
  opts: { subject: string; jti: string; ttlSeconds: number }
): Promise<string> {
  const base = new SignJWT(claims)
    .setSubject(opts.subject)
    .setJti(opts.jti)
    .setIssuedAt()
    .setExpirationTime(`${opts.ttlSeconds}s`);

  if (relay.tokenMode === "eddsa") {
    return base.setProtectedHeader({ alg: "EdDSA" }).setAudience(relay.id).sign(signingKey());
  }

  const hmacSecret = process.env.TUNNEL_HMAC_SECRET;
  if (!hmacSecret || hmacSecret.length < TUNNEL_HMAC_SECRET_MIN_LENGTH) {
    throw new TunnelSigningConfigError(
      `TUNNEL_HMAC_SECRET missing or too short (min ${TUNNEL_HMAC_SECRET_MIN_LENGTH} chars) for legacy relay ${relay.id}`
    );
  }
  return base.setProtectedHeader({ alg: "HS256" }).sign(new TextEncoder().encode(hmacSecret));
}
