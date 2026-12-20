import { useState, useCallback, useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { IS_ANDROID } from "@/lib/platform";
import {
  AUTH_POLL_INTERVAL_MS,
  NATIVE_AUTH_RESUME_GRACE_MS,
  SESSION_CHECK_INTERVAL_MS,
} from "@/lib/config";
import { SESSION_EXPIRED_EVENT } from "@/lib/api";

interface AuthUser {
  name?: string;
  email?: string;
  image?: string;
}

interface SessionResult {
  authenticated: boolean;
  user?: AuthUser;
  closed?: boolean;
}

interface UseAuthReturn {
  isAuthenticated: boolean;
  isLoading: boolean;
  isAuthenticating: boolean;
  user: AuthUser | null;
  apiUrl: string;
  /** `serverUrl` comes from the sign-in screen, already normalized (normalizeServerUrl). */
  login: (serverUrl: string) => Promise<void>;
  logout: () => Promise<void>;
  checkSession: () => Promise<void>;
  error: string | null;
}

export function useAuth(): UseAuthReturn {
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isAuthenticating, setIsAuthenticating] = useState(false);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [apiUrl, setApiUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopPolling = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  const checkSession = useCallback(async () => {
    try {
      const result = await invoke<SessionResult>("check_session");
      setIsAuthenticated(result.authenticated);
      setUser(result.user ?? null);
      if (!result.authenticated) {
        setError(null);
      }
    } catch (err) {
      console.error("[API CALL] Session check error:", String(err));
      setIsAuthenticated(false);
      setUser(null);
    }
  }, []);

  const login = useCallback(async (serverUrl: string) => {
    setError(null);
    setIsAuthenticating(true);

    // The sign-in screen won't call us without a validated address; refuse
    // rather than guess a server if that ever changes.
    const url = serverUrl.trim();
    if (!url) {
      console.error("[API CALL] Sign-in started without a server address");
      setError("Enter your DesktopArk server address.");
      setIsAuthenticating(false);
      return;
    }

    // Android: no popup windows. Rust opens the system browser; the result comes
    // back through the desktopark:// deep link as a "native-auth" event (below).
    if (IS_ANDROID) {
      try {
        await invoke("begin_native_sign_in", { apiUrl: url });
        setApiUrl(url);
      } catch (err) {
        setIsAuthenticating(false);
        setError("Couldn't open the sign-in page. Please try again.");
        console.error("[API CALL] Native sign-in open error:", String(err));
      }
      return;
    }

    try {
      // Open the auth popup window via Rust.
      await invoke("open_auth_window", { apiUrl: url });
      setApiUrl(url);

      // Single-phase polling: keep asking Rust whether the popup has finished.
      // Rust closes the popup itself once it sees the payload in location.hash,
      // so we just react to authenticated / closed / error states here.
      stopPolling();
      pollRef.current = setInterval(async () => {
        try {
          const result = await invoke<SessionResult>("check_auth_window");

          if (result.authenticated && result.user) {
            stopPolling();
            setUser(result.user);
            setIsAuthenticated(true);
            setIsAuthenticating(false);
            return;
          }

          if (result.closed) {
            // User closed the popup before completing sign-in.
            stopPolling();
            setIsAuthenticating(false);
          }
        } catch (err) {
          // A genuine sign-in failure (transient webview reads are swallowed in
          // Rust now). Log the detail; show the user only a generic message.
          stopPolling();
          setIsAuthenticating(false);
          setError("Sign-in failed. Please try again.");
          console.error("[API CALL] Auth poll error:", String(err));
        }
      }, AUTH_POLL_INTERVAL_MS);
    } catch (err) {
      setIsAuthenticating(false);
      setError("Couldn't open the sign-in window. Please try again.");
      console.error("[API CALL] Auth open error:", String(err));
    }
  }, [stopPolling]);

  const logout = useCallback(async () => {
    try {
      await invoke("logout");
      setIsAuthenticated(false);
      setUser(null);
      setError(null);
    } catch (err) {
      console.error("[API CALL] Logout error:", String(err));
    }
  }, []);

  // Initial load: check for existing session
  useEffect(() => {
    async function init() {
      try {
        const storedUrl = await invoke<string>("get_api_url");
        if (storedUrl) {
          setApiUrl(storedUrl);
        }
        await checkSession();
      } catch (err) {
        console.error("[API CALL] Init error:", String(err));
      } finally {
        setIsLoading(false);
      }
    }
    init();
  }, [checkSession]);

  // Periodic session re-check
  useEffect(() => {
    if (!isAuthenticated) return;

    const interval = setInterval(checkSession, SESSION_CHECK_INTERVAL_MS);
    return () => clearInterval(interval);
  }, [isAuthenticated, checkSession]);

  // Auto-logout when any API call reports the bearer token expired/invalid (401).
  // Clears the stale token and drops the user on the login screen with a hint,
  // instead of failing cryptically mid-action.
  useEffect(() => {
    async function handleExpired() {
      stopPolling();
      try {
        await invoke("logout"); // clears the stored desktop token
      } catch (err) {
        console.error("[API CALL] Auto-logout (session expired) error:", String(err));
      }
      setIsAuthenticated(false);
      setUser(null);
      setIsAuthenticating(false);
      setError("Your session expired. Please sign in again.");
    }
    window.addEventListener(SESSION_EXPIRED_EVENT, handleExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, handleExpired);
  }, [stopPolling]);

  // Android: outcome of the browser sign-in (Rust verified state + exchanged the
  // code; the token itself never reaches JS). Also un-sticks the "signing in"
  // state if the user comes back without finishing (no event ever arrives).
  useEffect(() => {
    if (!IS_ANDROID) return;
    const unlisten = listen<{ ok: boolean; user?: AuthUser | null }>("native-auth", (e) => {
      setIsAuthenticating(false);
      if (e.payload.ok && e.payload.user) {
        setError(null);
        setUser(e.payload.user);
        setIsAuthenticated(true);
      } else {
        setError("Sign-in failed. Please try again.");
      }
    });
    let resumeTimer: ReturnType<typeof setTimeout> | null = null;
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (resumeTimer) clearTimeout(resumeTimer);
      resumeTimer = setTimeout(() => setIsAuthenticating(false), NATIVE_AUTH_RESUME_GRACE_MS);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      void unlisten.then((fn) => fn());
      document.removeEventListener("visibilitychange", onVisible);
      if (resumeTimer) clearTimeout(resumeTimer);
    };
  }, []);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      stopPolling();
    };
  }, [stopPolling]);

  return {
    isAuthenticated,
    isLoading,
    isAuthenticating,
    user,
    apiUrl,
    login,
    logout,
    checkSession,
    error,
  };
}
