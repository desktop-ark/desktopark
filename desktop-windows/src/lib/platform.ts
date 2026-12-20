// ============================================================================
// Runtime platform. The same React UI ships in the Windows (desktop) and Android
// builds; the few behaviours that differ branch on this.
// ============================================================================

/** True inside the Android build (Tauri's Android WebView). */
export const IS_ANDROID: boolean =
  typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);
