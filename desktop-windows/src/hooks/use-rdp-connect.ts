import { useMutation } from "@tanstack/react-query";
import { apiMutate } from "@/lib/api";
import { connectDirect, connectTunnel } from "@/lib/tauri";
import { loadRelaySelection } from "@/lib/storage";
import { tauriErrorMessage } from "@/lib/utils";
import type { LauncherPrefs } from "@/lib/config";
import type { RdpConnectionInfo } from "@/lib/types";

interface RdpConnectParams {
  desktopId: string;
  username: string;
  password: string;
  domain: string;
  prefs: LauncherPrefs;
  /** Dial this LAN target straight instead of minting a relay tunnel. Set by the
   *  pool launcher ONLY after the identity probe verified the target — never for
   *  an unverified address. No server session row exists on this path, so the
   *  returned serverSessionId is undefined (nothing to release on disconnect —
   *  lease lifecycle is carried by the agent's in-guest probe, not relay events). */
  direct?: { host: string; port: number };
}

/**
 * Qualify the sign-in name for FreeRDP's `/u:`.
 *
 * NLA through the relay REQUIRES a domain-qualified name: the engine dials
 * loopback, so with a bare username SSPI resolves the wrong authority and the
 * handshake fails — even for an account that works fine on a direct LAN connect.
 *
 * Left untouched when the caller already qualified it themselves (`CORP\jdoe` or
 * `jdoe@corp.com`), so filling in the domain field on top of a qualified name
 * can't produce `CORP\CORP\jdoe`.
 */
function qualifyRdpUsername(username: string, domain: string): string {
  const u = username.trim();
  const d = domain.trim();
  if (!d) return u;
  if (u.includes("\\") || u.includes("@")) return u;
  return `${d}\\${u}`;
}

/**
 * Connect to an entitled (managed) desktop.
 *
 * 1. Ask the server for a tunnel: POST /api/desktops/:id/rdp-info — the server
 *    enforces entitlement + writes a session row and returns { tunnelUrl, token,
 *    sessionId }.
 * 2. Hand tunnelUrl + token to the Rust `connect_tunnel`, which bridges the WSS
 *    tunnel and launches sdl-freerdp. RDP creds stay local (never sent to the
 *    server).
 * 3. If the handshake fails, release the reserved session slot so a bad password
 *    doesn't burn a concurrency slot until the server-side timeout.
 *
 * The server is sent the BARE username (the entitlement identity — it normalizes
 * `CORP\jdoe`, `jdoe@corp.com` and `jdoe` to one name anyway), while the local
 * engine gets the domain-qualified form it needs for NLA.
 */
export function useRdpConnect() {
  return useMutation({
    mutationFn: async ({
      desktopId,
      username,
      password,
      domain,
      prefs,
      direct,
    }: RdpConnectParams): Promise<{ desktopName: string; serverSessionId?: string }> => {
      // Direct LAN path — no token mint, no relay, no session row. Same username
      // qualification as the relay path (".\user" for workgroup pools names the
      // guest's own account database; DOMAIN\user is correct either way).
      if (direct) {
        try {
          await connectDirect(
            direct.host,
            direct.port,
            qualifyRdpUsername(username, domain),
            password,
            prefs
          );
          return { desktopName: direct.host, serverSessionId: undefined };
        } catch (e) {
          const msg = tauriErrorMessage(e, "Couldn't start the session. Please try again.");
          console.error("[RDP] direct connect failed:", msg);
          throw new Error(msg);
        }
      }

      let sessionId: string | undefined;
      try {
        const info = await apiMutate<RdpConnectionInfo>(
          `/api/desktops/${desktopId}/rdp-info`,
          "POST",
          {
            rdpUsername: username,
            rdpDomain: domain || undefined,
            // Chosen relay endpoint (undefined = Auto). Server re-validates it
            // belongs to the workspace and falls back to the default if not.
            relayEndpointId: loadRelaySelection() ?? undefined,
          }
        );
        sessionId = info.sessionId;

        await connectTunnel(
          info.tunnelUrl,
          info.token,
          qualifyRdpUsername(username, domain),
          password,
          prefs
        );

        return { desktopName: info.desktopName, serverSessionId: sessionId };
      } catch (e) {
        // Best-effort slot release — never mask the original error.
        if (sessionId) {
          apiMutate("/api/tunnel/disconnect", "POST", { sessionId }).catch((err) =>
            console.warn("[RDP] session release failed:", String(err))
          );
        }
        const msg = tauriErrorMessage(e, "Couldn't start the session. Please try again.");
        console.error("[RDP] managed connect failed:", msg);
        throw new Error(msg);
      }
    },
  });
}
