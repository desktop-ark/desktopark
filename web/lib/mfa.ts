// ============================================================================
// TOTP MFA core — generate secrets, verify codes, recovery codes, QR
// Server-side only — NEVER import from client components.
// ============================================================================

import { createHash, randomBytes } from "crypto";
import * as OTPAuth from "otpauth";
import QRCode from "qrcode";
import { MFA_LIMITS } from "@/lib/mfa-limits";

const ISSUER = "DesktopArk";

/**
 * Generate a new TOTP secret + otpauth URI for enrollment.
 */
export function generateTotpSecret(email: string): {
  secret: string;
  otpauthUri: string;
} {
  const totp = new OTPAuth.TOTP({
    issuer: ISSUER,
    label: email,
    algorithm: "SHA1",
    digits: 6,
    period: 30,
  });
  return {
    secret: totp.secret.base32,
    otpauthUri: totp.toString(),
  };
}

/**
 * Rebuild the otpauth URI for an EXISTING base32 secret. Used to re-display a
 * pending enrollment idempotently — minting a fresh secret on every request
 * would break a scan already sitting in the user's authenticator app.
 */
export function buildOtpauthUri(label: string, secretBase32: string): string {
  const totp = new OTPAuth.TOTP({
    issuer: ISSUER,
    label,
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secretBase32),
  });
  return totp.toString();
}

/**
 * Verify a 6-digit TOTP code against a base32 secret.
 * Allows ±TOTP_WINDOW time steps (default ±1 = 90s window).
 */
export function verifyTotpCode(secret: string, code: string): boolean {
  const totp = new OTPAuth.TOTP({
    issuer: ISSUER,
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secret),
  });
  const delta = totp.validate({ token: code, window: MFA_LIMITS.TOTP_WINDOW });
  return delta !== null;
}

/**
 * Like verifyTotpCode, but returns the absolute TOTP time-step that matched
 * (current step + delta) so callers can reject replays — a code is only
 * accepted if its step strictly exceeds the last accepted step. Returns null
 * if the code is invalid.
 */
export function verifyTotpStep(secret: string, code: string): number | null {
  const totp = new OTPAuth.TOTP({
    issuer: ISSUER,
    algorithm: "SHA1",
    digits: 6,
    period: 30,
    secret: OTPAuth.Secret.fromBase32(secret),
  });
  const delta = totp.validate({ token: code, window: MFA_LIMITS.TOTP_WINDOW });
  if (delta === null) return null;
  return Math.floor(Date.now() / 1000 / 30) + delta;
}

/**
 * Generate `count` recovery codes in XXXX-XXXX format.
 */
export function generateRecoveryCodes(
  count: number = MFA_LIMITS.RECOVERY_CODE_COUNT
): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    const bytes = randomBytes(4); // 4 bytes = 8 hex chars
    const hex = bytes.toString("hex").toUpperCase();
    codes.push(`${hex.slice(0, 4)}-${hex.slice(4, 8)}`);
  }
  return codes;
}

/**
 * SHA-256 hash a recovery code for storage.
 */
export function hashRecoveryCode(code: string): string {
  return createHash("sha256")
    .update(code.toUpperCase().replace(/\s/g, ""))
    .digest("hex");
}

/**
 * Verify a recovery code against stored hashed codes.
 * Returns the matching index if valid (for marking as used), or -1.
 */
export function verifyRecoveryCode(
  code: string,
  storedCodes: { hash: string; used: boolean }[]
): { valid: boolean; index: number } {
  const inputHash = hashRecoveryCode(code);
  for (let i = 0; i < storedCodes.length; i++) {
    if (!storedCodes[i].used && storedCodes[i].hash === inputHash) {
      return { valid: true, index: i };
    }
  }
  return { valid: false, index: -1 };
}

/**
 * Generate a data URL QR code image for the otpauth URI.
 */
export async function generateQrDataUrl(otpauthUri: string): Promise<string> {
  return QRCode.toDataURL(otpauthUri, {
    errorCorrectionLevel: "M",
    margin: 2,
    width: 256,
  });
}
