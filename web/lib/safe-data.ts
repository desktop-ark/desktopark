/**
 * Centralized API data safety utilities.
 *
 * External APIs (Azure, AWS) can return null/undefined for fields we
 * expect to be present. These helpers normalize the data and log warnings
 * server-side so we can trace unexpected shapes without crashing the app.
 *
 * Import from '@/lib/safe-data' in both providers and UI components.
 */

const LOG_PREFIX = "[API DATA]";

// ============================================================================
// Core safe accessors
// ============================================================================

/**
 * Ensure a value is a string. Logs a warning if the value was missing.
 * @param value   - The raw value from API response
 * @param field   - Field name for logging (e.g. "gateway.status")
 * @param fallback - Default value when missing (default: "")
 */
export function safeString(
  value: unknown,
  field?: string,
  fallback: string = ""
): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (field) {
    console.warn(`${LOG_PREFIX} ${field} was ${value === null ? "null" : "undefined"}, using fallback "${fallback}"`);
  }
  return fallback;
}

/**
 * Ensure a value is an array. Logs a warning if the value was missing or wrong type.
 */
export function safeArray<T>(value: unknown, field?: string): T[] {
  if (Array.isArray(value)) return value as T[];
  // Some APIs return a bare object when there's exactly 1 result — wrap it
  if (value && typeof value === "object" && "id" in (value as Record<string, unknown>)) {
    if (field) {
      console.warn(
        `${LOG_PREFIX} ${field} was single object (id=${(value as any).id}) — wrapping in array`
      );
    }
    return [value as T];
  }
  if (field) {
    console.warn(
      `${LOG_PREFIX} ${field} was ${value === null ? "null" : typeof value} instead of array, using []`
    );
  }
  return [];
}

/**
 * Parse a date safely. Returns null if the input is missing or unparseable.
 */
export function safeDate(value: unknown, field?: string): Date | null {
  if (!value) {
    if (field) {
      console.warn(`${LOG_PREFIX} ${field} was ${value === null ? "null" : "undefined"}, returning null`);
    }
    return null;
  }
  const d = new Date(value as string | number);
  if (isNaN(d.getTime())) {
    if (field) {
      console.warn(`${LOG_PREFIX} ${field} = "${value}" is not a valid date`);
    }
    return null;
  }
  return d;
}

/**
 * Parse a number safely. Returns fallback if the value is missing or NaN.
 */
export function safeNumber(
  value: unknown,
  field?: string,
  fallback: number = 0
): number {
  if (typeof value === "number" && !isNaN(value)) return value;
  if (typeof value === "string") {
    const n = Number(value);
    if (!isNaN(n)) return n;
  }
  if (field) {
    console.warn(`${LOG_PREFIX} ${field} was ${JSON.stringify(value)}, using fallback ${fallback}`);
  }
  return fallback;
}

// ============================================================================
// Response shape helpers (for provider-level unwrapping)
// ============================================================================

/**
 * Unwrap a response that may be a bare array or an object wrapping an array.
 * Common with REST endpoints that sometimes return `{ data: [...] }`.
 *
 * Logs the actual shape server-side for debugging.
 */
export function unwrapArray<T>(response: unknown, endpoint: string): T[] {
  if (Array.isArray(response)) return response as T[];

  // null check — typeof null === "object" in JS, but null is falsy so handle explicitly
  if (response === null || response === undefined) {
    console.warn(`${LOG_PREFIX} ${endpoint} returned ${response === null ? "null" : "undefined"} — using empty array`);
    return [];
  }

  if (typeof response === "object") {
    const obj = response as Record<string, unknown>;
    const keys = Object.keys(obj);
    // Log the keys we received so we can see what the API actually returned
    console.warn(
      `${LOG_PREFIX} ${endpoint} returned object with keys: [${keys.join(", ")}] — attempting unwrap`
    );
    // Check for a wrapper object like { data: [...] }
    const values = Object.values(obj);
    const arr = values.find((v) => Array.isArray(v));
    if (arr) return arr as T[];

    // Some APIs return a bare object (not wrapped in array) when there's exactly 1 result.
    // If the object looks like a single entity (has an "id" field), wrap it.
    if ("id" in obj) {
      console.warn(
        `${LOG_PREFIX} ${endpoint} returned single entity (id=${obj.id}) — wrapping in array`
      );
      return [obj as T];
    }
  }

  console.warn(
    `${LOG_PREFIX} ${endpoint} returned unexpected type: ${typeof response} — using empty array`
  );
  return [];
}

// ============================================================================
// API response logging — use in route handlers instead of manual console.log
// ============================================================================

/** Max characters of preview to log per response */
const PREVIEW_MAX = 300;

/** Keys that must NEVER appear in logs */
const REDACTED_KEYS = new Set([
  "apitoken", "api_token", "token", "secret", "password", "passwd",
  "credential", "credentials", "key", "apikey", "api_key",
  "clientsecret", "client_secret", "accesstoken", "access_token",
  "refreshtoken", "refresh_token", "privatekey", "private_key",
]);

/** Shallow-redact sensitive fields before logging */
function redactForLog(obj: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (REDACTED_KEYS.has(k.toLowerCase())) {
      clean[k] = "[REDACTED]";
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      clean[k] = redactForLog(v as Record<string, unknown>);
    } else {
      clean[k] = v;
    }
  }
  return clean;
}

/**
 * Log an API response with row count + a content preview of the first item.
 * Sensitive fields (tokens, passwords, secrets) are automatically redacted.
 *
 * @param label   - e.g. "GET brokers", "GET /api/alerts"
 * @param data    - the array (or object) being returned
 * @param extra   - optional extra context string (e.g. "workspace=abc")
 */
export function logApiResponse(label: string, data: unknown, extra?: string) {
  const suffix = extra ? ` (${extra})` : "";

  if (Array.isArray(data)) {
    const count = data.length;
    if (count === 0) {
      console.log(`[API CALL] ${label} — 0 rows${suffix}`);
      return;
    }
    const first = data[0];
    const safe = typeof first === "object" && first !== null
      ? redactForLog(first as Record<string, unknown>)
      : first;
    const preview = JSON.stringify(safe).slice(0, PREVIEW_MAX);
    console.log(`[API CALL] ${label} — ${count} row(s)${suffix} | sample: ${preview}`);
    return;
  }

  if (data && typeof data === "object") {
    const preview = JSON.stringify(redactForLog(data as Record<string, unknown>)).slice(0, PREVIEW_MAX);
    console.log(`[API CALL] ${label} — 1 row${suffix} | ${preview}`);
  } else {
    console.log(`[API CALL] ${label} — ${typeof data}${suffix}`);
  }
}

// ============================================================================
// Convenience: lowercase that never throws
// ============================================================================

/**
 * Safely lowercase a value. Returns fallback for null/undefined.
 */
export function safeLower(value: unknown, fallback: string = ""): string {
  if (typeof value === "string") return value.toLowerCase();
  return fallback;
}
