// ============================================================================
// Centralized input validation. Client-side checks are a UX nicety only — the
// backend re-validates everything before opening the tunnel (never trust the
// client).
// ============================================================================
import {
  RDP_USERNAME_MAX_LENGTH,
  RDP_PASSWORD_MAX_LENGTH,
  RDP_PASSWORD_MIN_LENGTH,
  RDP_PORT_MIN,
  RDP_PORT_MAX,
  PROFILE_ALIAS_MAX_LENGTH,
  API_URL_MAX_LENGTH,
} from "./config";

export interface ValidationResult {
  valid: boolean;
  error?: string;
}

/** True for the hosts where plain http is acceptable (traffic never leaves the box). */
function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/**
 * Server address typed on the sign-in screen → the normalized base URL, or why
 * not. Accepts a bare host ("desktopark.corp.example.com") and assumes https.
 * Same rules as auth.rs validate_api_url, which re-checks it (the real gate):
 * https only (http just for localhost), no user:password@, no query/fragment.
 */
export function normalizeServerUrl(input: string): ValidationResult & { url?: string } {
  const raw = input.trim();
  if (!raw) return { valid: false, error: "Enter your DesktopArk server address." };
  if (raw.length > API_URL_MAX_LENGTH) return { valid: false, error: "That address is too long." };
  if (hasControlChars(raw)) return { valid: false, error: "That address contains invalid characters." };

  let url: URL;
  try {
    url = new URL(raw.includes("://") ? raw : `https://${raw}`);
  } catch {
    return { valid: false, error: "That doesn't look like a server address." };
  }
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) {
    return { valid: false, error: "Use an https:// address." };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { valid: false, error: "Use an https:// address." };
  }
  if (url.username || url.password) {
    return { valid: false, error: "Leave out any username or password." };
  }
  if (url.search || url.hash) {
    return { valid: false, error: "Use just the server address, without ? or #." };
  }
  const path = url.pathname.replace(/\/+$/, "");
  return { valid: true, url: `${url.origin}${path}` };
}

/**
 * Literal dotted-quad IPv4. Each octet is range-checked below; the regex only
 * fixes the shape. Leading zeros are rejected so "010" can't read as octal on
 * one side of the wire and decimal on the other.
 */
const IPV4_REGEX = /^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/;

/** True if the string contains any C0 control char or DEL (0x00–0x1F, 0x7F).
 *  Done by char code (not a regex literal) to keep the source clean. */
function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Target address — a literal IPv4 and nothing else.
 *
 * HOSTNAMES ARE REJECTED. The relay's minter (validatePrivateHost, web) takes
 * private IPv4 only, because a name could resolve to a public address and defeat
 * that guard. Accepting names here would just move the failure to a server 400
 * with a worse message. Direct-LAN mode follows the same rule so there is one
 * target format across both paths.
 */
export function validateHost(host: string): ValidationResult {
  const h = host.trim();
  if (h.length === 0) {
    return { valid: false, error: "IP address is required" };
  }
  if (!IPV4_REGEX.test(h) || h.split(".").some((o) => Number(o) > 255)) {
    return { valid: false, error: "Enter a valid IP address (e.g. 192.168.1.50)" };
  }
  return { valid: true };
}

export function validatePort(port: number): ValidationResult {
  if (!Number.isInteger(port) || port < RDP_PORT_MIN || port > RDP_PORT_MAX) {
    return { valid: false, error: `Port must be between ${RDP_PORT_MIN} and ${RDP_PORT_MAX}` };
  }
  return { valid: true };
}

export function validateRdpUsername(username: string): ValidationResult {
  const u = username.trim();
  if (u.length === 0) {
    return { valid: false, error: "Username is required" };
  }
  if (u.length > RDP_USERNAME_MAX_LENGTH) {
    return {
      valid: false,
      error: `Username must be at most ${RDP_USERNAME_MAX_LENGTH} characters`,
    };
  }
  if (hasControlChars(u)) {
    return { valid: false, error: "Username contains invalid characters" };
  }
  return { valid: true };
}

export function validateRdpPassword(password: string): ValidationResult {
  if (password.length === 0) {
    return { valid: false, error: "Password is required" };
  }
  if (password.length < RDP_PASSWORD_MIN_LENGTH) {
    return {
      valid: false,
      error: `Password must be at least ${RDP_PASSWORD_MIN_LENGTH} characters`,
    };
  }
  if (password.length > RDP_PASSWORD_MAX_LENGTH) {
    return {
      valid: false,
      error: `Password must be at most ${RDP_PASSWORD_MAX_LENGTH} characters`,
    };
  }
  if (hasControlChars(password)) {
    return { valid: false, error: "Password contains invalid characters" };
  }
  return { valid: true };
}

/** Profile name/alias. Optional (empty falls back to host/username), but when set
 *  must be within length and free of control characters. */
export function validateProfileAlias(alias: string): ValidationResult {
  const a = alias.trim();
  if (a.length > PROFILE_ALIAS_MAX_LENGTH) {
    return { valid: false, error: `Name must be at most ${PROFILE_ALIAS_MAX_LENGTH} characters` };
  }
  if (hasControlChars(a)) {
    return { valid: false, error: "Name contains invalid characters" };
  }
  return { valid: true };
}
