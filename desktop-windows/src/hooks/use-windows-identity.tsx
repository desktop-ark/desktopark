import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { SESSION_EXPIRED_EVENT } from "@/lib/api";

// ============================================================================
// The user's WINDOWS desktop identity, held for the life of the app process.
//
// This is a second, separate identity from the OAuth account that authenticates
// API calls: the OAuth email authorizes the caller against the control plane,
// while the Windows account is what pool entitlement is keyed on and what
// actually signs into the desktop. They never map to each other.
//
// Collected ONCE (desktop-signin.tsx) and reused for every pool connect, so the
// user types credentials a single time per app session — the RAS/Horizon
// behaviour — instead of once per connect.
//
// The DOMAIN is not part of the identity at all — it belongs to the POOL. It comes back with
// each lease (from that pool's domain-join account) and is applied at connect, so it is never
// typed, never stored here, and never a setting the user can get wrong.
//
// The PASSWORD IS IN MEMORY ONLY: never written to localStorage, never persisted
// to disk, never sent to the control plane. It travels exactly one path — into
// the local sdl-freerdp process for the NLA handshake. Closing the app or
// signing out drops it. Persisting it would need Windows Credential Manager
// (DPAPI) and an explicit opt-in; that is deliberately NOT done here.
// ============================================================================

export interface WindowsIdentity {
  /** Bare sAMAccountName — the entitlement identity sent to the control plane. */
  username: string;
  /** In-memory only. Goes to the local RDP engine, never to the server. */
  password: string;
}

interface WindowsIdentityContextValue {
  identity: WindowsIdentity | null;
  /**
   * The signed-in Windows account, for DISPLAY only ("Connecting as …").
   *
   * It used to be pre-qualified as `DOMAIN\user` from a build-time domain. It no longer can be:
   * the domain arrives with each LEASE (from that pool's domain-join account), so it is a
   * property of the pool, not of the person — two pools can legitimately differ, and showing one
   * of them next to the account name would be a guess. Qualification happens at connect, where
   * the real domain is known.
   */
  rdpUsername: string;
  signIn: (identity: WindowsIdentity) => void;
  signOut: () => void;
}

const WindowsIdentityContext = createContext<WindowsIdentityContextValue | null>(null);

export function WindowsIdentityProvider({ children }: { children: ReactNode }) {
  const [identity, setIdentity] = useState<WindowsIdentity | null>(null);

  const signIn = useCallback((next: WindowsIdentity) => {
    setIdentity({ username: next.username.trim(), password: next.password });
  }, []);

  const signOut = useCallback(() => setIdentity(null), []);

  // Drop the credentials whenever the control-plane session dies (token expired
  // or revoked). The app returns to the login screen, so leaving a Windows
  // password resident in memory behind it buys nothing and widens the window in
  // which it could be recovered.
  useEffect(() => {
    const clear = () => setIdentity(null);
    window.addEventListener(SESSION_EXPIRED_EVENT, clear);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, clear);
  }, []);

  const value = useMemo<WindowsIdentityContextValue>(() => {
    const rdpUsername = identity?.username ?? "";
    return { identity, rdpUsername, signIn, signOut };
  }, [identity, signIn, signOut]);

  return (
    <WindowsIdentityContext.Provider value={value}>
      {children}
    </WindowsIdentityContext.Provider>
  );
}

export function useWindowsIdentity(): WindowsIdentityContextValue {
  const ctx = useContext(WindowsIdentityContext);
  if (!ctx) {
    throw new Error("useWindowsIdentity must be used inside <WindowsIdentityProvider>");
  }
  return ctx;
}
