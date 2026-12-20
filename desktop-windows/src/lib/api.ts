import { invoke } from "@tauri-apps/api/core";
import { loadActiveWorkspace } from "./storage";

interface ApiResponse {
  status: number;
  body: string;
}

/**
 * Window event fired whenever an API call comes back 401 (the bearer token is
 * expired/invalid). `use-auth` listens for this and forces a clean re-login
 * instead of leaving the user stranded with a cryptic error mid-action.
 */
export const SESSION_EXPIRED_EVENT = "desktop:session-expired";

function notifySessionExpired(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(SESSION_EXPIRED_EVENT));
  }
}

/**
 * Internal: route an authenticated HTTP call through the Rust backend.
 * Rust adds the Bearer token, performs the request via reqwest (no CORS),
 * and returns { status, body } back to JS.
 */
/**
 * A non-2xx response from OUR API, carrying the server's own message.
 *
 * Distinct from a generic Error on purpose: the UI may show an ApiError's message (the server
 * already wrote it for a user), while any other thrown value is still treated as untrusted and
 * replaced with generic text. See tauriErrorMessage.
 */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function _apiCall<T>(
  method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH",
  path: string,
  body?: unknown
): Promise<T> {
  const ts = new Date().toISOString();
  console.log(`[API CALL] ${ts} ${method} ${path}`);

  const response = await invoke<ApiResponse>("api_request", {
    method,
    path,
    body: body !== undefined ? JSON.stringify(body) : null,
    // Active workspace (from the header switcher). null → server uses the token's
    // default workspace. Sent on every call so all data is workspace-scoped.
    workspaceId: loadActiveWorkspace(),
  });

  if (response.status === 401) {
    console.error(`[API CALL] ${ts} 401 Unauthorized: ${path}`);
    // Token expired/invalid → tell the app to clear auth and show login.
    notifySessionExpired();
    throw new Error("Session expired");
  }

  if (response.status < 200 || response.status >= 300) {
    // Carry the SERVER's message through instead of flattening every failure to
    // "Request failed with status 409". Those messages are written to be shown — the API
    // sanitizes on its side (generic text to clients, real causes server-side
    // only), so "This desktop is currently in use" is safe to display and is the difference
    // between a user knowing to try another desktop and a dead end.
    //
    // Only the server's own `error` field is trusted. If the body isn't our JSON shape we
    // fall back to the status — never echo an arbitrary body into the UI.
    let serverMessage = "";
    try {
      const parsed = response.body ? (JSON.parse(response.body) as { error?: unknown }) : null;
      if (parsed && typeof parsed.error === "string" && parsed.error.length <= 300) {
        serverMessage = parsed.error;
      }
    } catch {
      // Non-JSON body — nothing safe to surface.
    }
    console.error(
      `[API CALL] ${ts} Error ${response.status}: ${path}${serverMessage ? ` — ${serverMessage}` : ""}`
    );
    throw new ApiError(
      response.status,
      serverMessage || `Request failed with status ${response.status}`
    );
  }

  const data = response.body ? (JSON.parse(response.body) as T) : (undefined as T);

  if (Array.isArray(data)) {
    console.log(`[API CALL] ${ts} ${path} — ${data.length} rows returned`);
  }

  return data;
}

/**
 * Make an authenticated GET to the DesktopArk server via the Rust backend.
 * Bearer token is added by Rust; no CORS because reqwest is not a browser.
 */
export async function apiFetch<T>(path: string): Promise<T> {
  return _apiCall<T>("GET", path);
}

/**
 * Make an authenticated POST/PUT/DELETE/PATCH call via the Rust backend.
 */
export async function apiMutate<T>(
  path: string,
  method: "POST" | "PUT" | "DELETE" | "PATCH",
  body?: unknown
): Promise<T> {
  return _apiCall<T>(method, path, body);
}
