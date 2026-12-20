// ============================================================================
// Typed wrappers over the Tauri backend commands (src-tauri/src/lib.rs).
// ============================================================================
import { invoke } from "@tauri-apps/api/core";
import type { LauncherPrefs } from "./config";

/** Open a session by dialing the target DIRECTLY on the local network — no DMZ
 *  relay, no token, no loopback bridge. sdl-freerdp connects straight to
 *  `host:port`, so the client must have a route to `host` (LAN / internal IP).
 *  RDP creds stay local. GUID targets aren't supported here (the relay's live-IP
 *  resolver is bypassed) — pass an IP/hostname. Needs no conn.env. */
export function connectDirect(
  host: string,
  port: number,
  username: string,
  password: string,
  prefs: LauncherPrefs
): Promise<void> {
  return invoke<void>("connect_direct", { host, port, username, password, prefs });
}

/** Open a session using a SERVER-minted tunnel (the auth'd, entitlement-gated
 *  path). The web control plane returns `tunnelUrl` + `token`; the RDP creds
 *  stay local and never reach the server. Mirrors `connect` but skips conn.env. */
export function connectTunnel(
  tunnelUrl: string,
  token: string,
  username: string,
  password: string,
  prefs: LauncherPrefs
): Promise<void> {
  return invoke<void>("connect_tunnel", {
    tunnelUrl,
    token,
    username,
    password,
    prefs,
  });
}

/** Outcome of the pre-connect direct-path probe (src-tauri/src/probe.rs). */
export interface ProbeOutcome {
  /** true = target reachable AND its RDP cert names the expected desktop. */
  verified: boolean;
  /** Short diagnostic for the console log (local only, not UI copy). */
  reason: string;
}

/** Ask the backend whether `host:port` is reachable AND provably the leased
 *  desktop: a credential-free RDP TLS handshake whose presented cert CN must
 *  name `expectedName` (label-boundary, any domain suffix). A normal "no" comes
 *  back as `{verified:false}` — never a throw — so the caller can fall back to
 *  the relay without special-casing. */
export function probeRdpIdentity(
  host: string,
  port: number,
  expectedName: string,
  timeoutMs: number
): Promise<ProbeOutcome> {
  return invoke<ProbeOutcome>("probe_rdp_identity", { host, port, expectedName, timeoutMs });
}

/** Tear down the running session (kills `conn`, which closes sdl-freerdp). */
export function disconnect(): Promise<void> {
  return invoke<void>("disconnect");
}

/** True while the native session process is still alive. */
export function isConnected(): Promise<boolean> {
  return invoke<boolean>("is_connected");
}
