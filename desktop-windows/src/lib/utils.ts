import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import { ApiError } from "@/lib/api";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * Convert ANY thrown value (a Tauri `invoke` rejection, a JS `Error`, a network
 * failure) into a SAFE, generic message to show the user.
 *
 * SECURITY: raw errors must NEVER reach the UI. Tauri/webview runtime failures
 * ("failed to receive message from webview"), backend detail, file paths and
 * stack traces all reveal how the app is built. We log the real error to the
 * console for local debugging and return ONLY the caller-supplied generic text.
 *
 * Pass a context-specific `fallback` so the user still gets a useful (but non-
 * revealing) hint, e.g. "Couldn't start the session. Please try again."
 *
 * ONE EXCEPTION: an ApiError carries a message OUR OWN server wrote for a user — the API
 * sanitizes on its side and returns deliberately generic text ("This desktop is currently in
 * use…"). Swallowing those made every distinct server refusal — busy, not entitled, no
 * capacity, over quota — read as the same dead-end "please try again", which is the opposite
 * of helpful when the correct next action differs for each. Nothing else is trusted.
 */
export function tauriErrorMessage(
  e: unknown,
  fallback = "Something went wrong. Please try again."
): string {
  // Local debugging only — this is the ONLY place the raw error is surfaced.
  console.error("[error]", e);
  if (e instanceof ApiError && e.message) return e.message;
  return fallback;
}
