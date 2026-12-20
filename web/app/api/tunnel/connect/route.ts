import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { auth, isDeviceSession } from "@/lib/api-auth";
import { guardPrincipal } from "@/lib/rate-limit";
import {
  validateApiKey,
  getDbParams,
  getDomainFromSession,
  logActivity,
  requireWorkspace,
  sanitizeInput,
} from "@/app/api/auth/dostuff";
import {
  TUNNEL_TOKEN_TTL_SECONDS,
  TUNNEL_ALLOWED_PORTS,
  TUNNEL_HOSTNAME_MAX_LENGTH,
  TUNNEL_OS_USERNAME_MAX_LENGTH,
  TUNNEL_DEFAULT_VNC_PORT,
} from "@/lib/tunnel-limits";
import type { TunnelProtocol } from "@/lib/tunnel-limits";
import { resolveWorkspaceRelay, RelayUnavailableError, type ResolvedRelay } from "@/lib/relay-resolver";
import { signRawTunnelToken } from "@/lib/tunnel-signing";
import { validatePrivateHost } from "@/lib/validation";
import { createSession } from "@/lib/sessions/session-store";
import { getProvider } from "@/lib/providers/factory";

/**
 * POST /api/tunnel/connect
 *
 * Mints a raw tunnel JWS for Quick Connect, signed the way the chosen relay
 * verifies (lib/tunnel-signing.ts: per-relay EdDSA, or legacy HS256).
 * The host and port come from the request body instead of being resolved
 * from a managed desktop. Everything else (session limits, audit logging,
 * token format) matches the existing /api/desktops/:id/rdp-info raw path.
 *
 * Body: { host: string, port: number }
 * Response: { tunnelUrl, token, desktopName, expiresIn }
 */
export async function POST(req: Request) {
  // allowDeviceToken: this is one of only two routes an IGEL appliance may call.
  // Everything below still applies to it unchanged — host allow-list, session
  // caps, audit — the token just replaces the user sign-in as the authorizer.
  const session = await auth({ allowDeviceToken: true });
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { dbIdentifier, workspace, userid } = getDbParams(session);
  const { workspaceId } = getDomainFromSession(session);
  const userEmail = userid ?? "unknown";
  const ts = new Date().toISOString();

  // Every call mints a relay credential — bounded per principal (shared bucket
  // with rdp-info and test-tunnel).
  const limited = await guardPrincipal("tunnelMint", req, {
    workspace,
    principal: userEmail,
    isDevice: isDeviceSession(session!),
  });
  if (limited) return limited;

  // --- Parse & validate body ---
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const protocol: TunnelProtocol = body.protocol === "vnc" ? "vnc" : "rdp";
  // Client-picked relay (from the native switcher). undefined = server default.
  const relayEndpointId = body.relayEndpointId ? sanitizeInput(String(body.relayEndpointId)) : null;
  let relay: ResolvedRelay;
  try {
    relay = await resolveWorkspaceRelay(workspaceId, relayEndpointId, protocol === "vnc" ? "vnc" : "rdp");
  } catch (e) {
    if (e instanceof RelayUnavailableError) {
      return NextResponse.json({ error: "No relay is available for this workspace" }, { status: 400 });
    }
    console.error(`[API CALL] ${ts} tunnel/connect: relay resolve error: ${String(e)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
  const tunnelUrl = relay.url;

  const host = sanitizeInput(String(body.host ?? ""));
  // Windows sign-in name typed at connect — DISPLAY ONLY (the occupant shown on the
  // desktops list). The PASSWORD never reaches the server; only this label does.
  const rawOsUser = sanitizeInput(String(body.username ?? ""));
  const osUsername = rawOsUser ? rawOsUser.slice(0, TUNNEL_OS_USERNAME_MAX_LENGTH) : null;
  const defaultPort = protocol === "vnc" ? TUNNEL_DEFAULT_VNC_PORT : 3389;
  const port =
    typeof body.port === "number" ? body.port : (body.port ? parseInt(String(body.port), 10) : defaultPort);

  if (!host || host.length > TUNNEL_HOSTNAME_MAX_LENGTH) {
    return NextResponse.json({ error: "Invalid host" }, { status: 400 });
  }
  const hostCheck = validatePrivateHost(host);
  if (!hostCheck.valid) {
    console.log(
      `[API CALL] ${ts} tunnel/connect: rejected host "${host}" (${hostCheck.error}) — user: ${userEmail}`
    );
    return NextResponse.json(
      { error: "Only private network IPv4 addresses are allowed" },
      { status: 400 }
    );
  }
  if (
    !Number.isFinite(port) ||
    !TUNNEL_ALLOWED_PORTS.includes(port as (typeof TUNNEL_ALLOWED_PORTS)[number])
  ) {
    return NextResponse.json(
      { error: `Port must be one of: ${TUNNEL_ALLOWED_PORTS.join(", ")}` },
      { status: 400 }
    );
  }

  try {
    // --- Session limits ---
    // The reap of minted-but-never-opened sessions used to be its own query here; it
    // now rides inside createSession's single statement (same table, same db) — same
    // hygiene, one fewer round trip on the connect path.
    //
    // No concurrency gate here. Occupancy is decided once, in the tenant db's
    // lease -> occupy -> recycle lifecycle; the per-user / per-workspace counts
    // that used to run at this point were a second ledger over desktop_sessions
    // that could only drift upward (a missed relay close or a thin client losing
    // power leaves an 'active' row nothing time-expires), so they eventually
    // refused connects for a bookkeeping reason rather than a real one.

    // --- Resolve the typed target IP back to a MANAGED desktop (best-effort) ---
    // A Relay Quick Connect to a POOL box should behave like the browser/pool path:
    // show up as in-use on the desktops list (keyed by the REAL desktop_id) and take
    // the single-occupancy lock. A raw server/lab IP that matches no managed desktop
    // stays unmanaged (multi-user, no lock) — the prior behaviour. ONE list query, no
    // N+1; never fail the connect on the lookup (occupancy display is best-effort).
    const jti = randomUUID();
    let desktopId = `direct-${jti.slice(0, 8)}`;
    let desktopName = host;
    let managed = false;
    let lookupFailed = false;
    try {
      const provider = await getProvider(dbIdentifier, workspace);
      const match = (await provider.listDesktops()).find(
        (d) => (d.providerData as { ipAddress?: unknown } | undefined)?.ipAddress === host
      );
      if (match) {
        desktopId = match.id;
        desktopName = match.name;
        managed = true;
      }
    } catch (err) {
      lookupFailed = true;
      console.error(
        `[API CALL] ${ts} tunnel/connect: managed-target resolve failed: ${String(err)}`
      );
    }

    // An appliance token authenticates a lobby, not a person. A MANAGED desktop
    // (a pool box) is reached through its pool — entitlement + pool TOTP on the
    // lease route — never by typing its IP here, or those checks would have a
    // door right beside them. Named, unmanaged targets keep working. Fail closed
    // for appliances: if we couldn't tell whether the target is managed, refuse.
    if (isDeviceSession(session!) && (managed || lookupFailed)) {
      console.warn(
        `[API CALL] ${ts} tunnel/connect: device ${userEmail} refused for ${host} (${managed ? "managed desktop — use its pool" : "managed lookup failed"})`
      );
      return NextResponse.json({ error: "This desktop can't be reached this way" }, { status: 403 });
    }

    // --- Mint JWS (scheme + aud follow the relay row; see lib/tunnel-signing.ts) ---
    const token = await signRawTunnelToken(
      relay,
      { host, port, wsp: workspace ?? "", desktopId, desktopName },
      { subject: userEmail, jti, ttlSeconds: TUNNEL_TOKEN_TTL_SECONDS }
    );

    // --- Record session ---
    const ipAddress =
      req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip") ?? null;
    const userAgent = req.headers.get("user-agent") ?? null;

    const localConnectionId = randomUUID();
    const sessionRecord = await createSession(
      dbIdentifier,
      workspace,
      userEmail,
      desktopId,
      host, // target_ip — occupancy key (the destination we dial)
      desktopName,
      localConnectionId,
      jti,
      managed, // matched a pool box → single-occupancy lock; raw server IP → unmanaged
      ipAddress,
      userAgent,
      "desktop", // Quick Connect is the native (Tauri) client
      osUsername // Windows sign-in name → shown as the occupant on the desktops list
    );

    await logActivity(
      dbIdentifier,
      workspace,
      userEmail,
      "rdp_tunnel_token_minted",
      "direct_connect",
      desktopId,
      {
        host,
        port,
        jti,
        mode: "raw",
        sessionId: sessionRecord.id,
        ttlSec: TUNNEL_TOKEN_TTL_SECONDS,
      },
      ipAddress
    );

    console.log(
      `[API CALL] ${ts} tunnel/connect: minted RAW ${relay.tokenMode} token for ${host}:${port} via relay ${relay.id.slice(0, 8)} (jti=${jti.slice(0, 8)}, session=${sessionRecord.id.slice(0, 8)}) — user: ${userEmail}`
    );

    return NextResponse.json({
      tunnelUrl,
      token,
      sessionId: sessionRecord.id,
      desktopName,
      expiresIn: TUNNEL_TOKEN_TTL_SECONDS,
    });
  } catch (error) {
    console.error(`[API CALL] ${ts} tunnel/connect error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
