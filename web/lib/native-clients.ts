// ============================================================================
// Allowlisted native clients — the COMPLETE set of places a sign-in result may
// be delivered to.
//
// Pure data, no server imports: /desktop-callback (a client component) and the
// authorize/exchange routes both read this, and they must never disagree about
// which clients exist or where a redirect goes.
//
// A request may only SELECT an entry by key. Nothing a caller sends is ever
// interpolated into `redirectBase` — that is what keeps this from being an open
// redirect. Adding an entry here is a security decision: the scheme you add can
// receive auth codes for any user of this app.
// ============================================================================

export interface NativeClient {
  /** Scheme URL the OAuth result is handed to. Hardcoded — never built from input. */
  redirectBase: string;
  /** Device label recorded on the token this client's codes mint. */
  deviceLabel: string;
}

export const NATIVE_CLIENTS: Record<string, NativeClient> = {
  // Android / Chromebook build of desktop-windows (CLIENT_KEY in
  // src-tauri/src/auth_native.rs); scheme registered by its deep-link config.
  // The iOS and Android ADMIN apps were removed from this repo, and with them
  // their entries — an unused scheme here could still receive auth codes.
  "desktopark-android": { redirectBase: "desktopark://auth", deviceLabel: "android-client" },
};

export function isNativeClient(key: string): boolean {
  return Object.prototype.hasOwnProperty.call(NATIVE_CLIENTS, key);
}

/**
 * Opaque nonce the app uses to bind a response to the request it launched.
 * Echoed back untouched — it is the app's anti-INJECTION check, not ours, so we
 * only constrain it to characters that are safe in a URL fragment.
 */
export const NATIVE_STATE_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
