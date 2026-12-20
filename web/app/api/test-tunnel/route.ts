import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { EncryptJWT, SignJWT } from "jose";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  getDbParams,
  requireWorkspace,
  sanitizeInput,
  validateTextField,
  validateUuid,
  FIELD_LIMITS,
  logActivity,
} from "@/app/api/auth/dostuff";
import { validatePrivateHost } from "@/lib/validation";
import { guardPrincipal } from "@/lib/rate-limit";
import { createSession } from "@/lib/sessions/session-store";
import {
  TUNNEL_TOKEN_TTL_SECONDS,
  TUNNEL_GUAC_TOKEN_TTL_SECONDS,
  TUNNEL_ENC_KEY_MIN_B64_LENGTH,
  TUNNEL_HMAC_SECRET_MIN_LENGTH,
  TUNNEL_GUAC_DEFAULT_WIDTH,
  TUNNEL_GUAC_DEFAULT_HEIGHT,
  TUNNEL_GUAC_DEFAULT_SECURITY,
  TUNNEL_GUAC_IGNORE_CERT_DEFAULT,
  // TUNNEL_DEFAULT_VNC_PORT, resolveVncTunnelUrl, resolveIronRdpTunnelUrl —
  // BENCHED 2026-07-27 with the VNC + IronRDP paths.
  TUNNEL_DEFAULT_PORT,
  TUNNEL_ALLOWED_PORTS,
  TUNNEL_HOSTNAME_MAX_LENGTH,
  resolveWasmPerf,
  resolveRdpNetwork,
  WASM_RESOLUTION,
} from "@/lib/tunnel-limits";
import { resolveWorkspaceServiceUrl, RelayUnavailableError } from "@/lib/relay-resolver";
import type { TunnelProtocol } from "@/lib/tunnel-limits";

/**
 * POST /api/test-tunnel
 *
 * Test endpoint — RDP only:
 *
 *  - RDP (guac):        mints a JWE carrying credentials for the /guac endpoint.
 *  - RDP (wasm-bridge): same JWE, pointed at the FreeRDP bridge that streams
 *                       RemoteFX tiles for in-browser WASM decode.
 *
 * BENCHED 2026-07-27: the VNC (noVNC) and client-side IronRDP paths are refused —
 * see the guard in the handler.
 *
 * Body: { host, port?, relay?, rdpUsername?, rdpPassword?, rdpDomain?, mode? }
 * Returns: { wsUrl, token, sessionId, mode }
 */
export async function POST(req: Request) {
  const session = await auth();
  const check = await validateApiKey(req, session);
  if (!check.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { userid, workspace, dbIdentifier } = getDbParams(session);
  const userEmail = userid ?? "unknown";
  const ts = new Date().toISOString();

  // Every call mints a credentialed relay token — bounded per principal.
  // auth() here rejects device tokens, so this is always a person.
  const limited = await guardPrincipal("tunnelMint", req, {
    workspace,
    principal: userEmail,
    isDevice: false,
  });
  if (limited) return limited;

  try {
    const body = await req.json();

    // -------------------------------------------------------------------------
    // BENCHED 2026-07-27 — refuse the two retired paths before minting anything.
    //
    // `protocol="vnc"` (noVNC) and `mode="ironrdp"` (IronRDP browser client) are
    // benched end-to-end; their browser components are gone. This route ISSUES
    // SIGNED RELAY TOKENS for an arbitrary caller-supplied host, so leaving those
    // branches reachable would keep an unwatched token-minting surface alive for
    // features nobody tests. Refuse at the door instead.
    //
    // Client sees a generic message; the rejected mode is server-log only.
    // -------------------------------------------------------------------------
    if (body.protocol === "vnc" || body.mode === "ironrdp") {
      console.warn(
        `[API CALL] ${ts} test-tunnel: refused BENCHED path (protocol=${String(body.protocol)}, mode=${String(body.mode)}) — user: ${userEmail}`
      );
      return NextResponse.json({ error: "This connection type is no longer supported" }, { status: 400 });
    }

    // Always "rdp" now — the vnc branch is refused above. Kept as a typed constant
    // so reviving VNC is a one-line change here.
    const protocol: TunnelProtocol = "rdp";

    const host = sanitizeInput(String(body.host ?? ""));
    const port =
      body.port === undefined || body.port === null || body.port === ""
        ? TUNNEL_DEFAULT_PORT
        : Number(body.port);

    if (!host || host.length > TUNNEL_HOSTNAME_MAX_LENGTH) {
      return NextResponse.json({ error: "Invalid host" }, { status: 400 });
    }
    // Same target rules as /api/tunnel/connect: private-network IPv4 only (no
    // localhost, link-local/cloud metadata, or public hosts) and RDP/VNC ports only,
    // so this route can never be used to reach internal services through the relay.
    const hostCheck = validatePrivateHost(host);
    if (!hostCheck.valid) {
      console.warn(`[API CALL] ${ts} test-tunnel: rejected host "${host}" (${hostCheck.error}) — user: ${userEmail}`);
      return NextResponse.json({ error: "Only private network IPv4 addresses are allowed" }, { status: 400 });
    }
    if (!Number.isInteger(port) || !TUNNEL_ALLOWED_PORTS.includes(port as (typeof TUNNEL_ALLOWED_PORTS)[number])) {
      return NextResponse.json({ error: `Port must be one of: ${TUNNEL_ALLOWED_PORTS.join(", ")}` }, { status: 400 });
    }

    const jti = randomUUID();

    // -------------------------------------------------------------------------
    // BENCHED 2026-07-27 — two token-minting blocks used to live here:
    //
    //  1. VNC (noVNC): a credential-less JWS pointed at the relay's raw
    //     /vnc-tunnel byte pump, with the RFB password staying client-side.
    //     Returned { mode: "novnc" }. Used resolveVncTunnelUrl().
    //  2. IronRDP (client-side RDP): a credential-less JWS pointed at the
    //     relay's /ironrdp RDCleanPath endpoint, so the browser WASM client
    //     could do TLS+NLA itself. Returned { mode: "ironrdp", host, port }.
    //     Used resolveIronRdpTunnelUrl().
    //
    // Both are refused at the top of this route now. Restore them alongside
    // app/connect/[id]/vnc-desktop.tsx and ironrdp-desktop.tsx to revive.
    // -------------------------------------------------------------------------

    // -------------------------------------------------------------------------
    // RDP (guac OR wasm-bridge) — JWE token carrying credentials.
    // Both are server-side decoders that need the creds; they differ only in the
    // target endpoint. wasm-bridge forwards RemoteFX tiles for in-browser decode.
    // -------------------------------------------------------------------------
    const isWasm = body.mode === "wasm";
    const encKeyB64 = process.env.TUNNEL_ENC_KEY;
    if (!encKeyB64 || encKeyB64.length < TUNNEL_ENC_KEY_MIN_B64_LENGTH) {
      console.error(`[API CALL] ${ts} test-tunnel: TUNNEL_ENC_KEY missing`);
      return NextResponse.json({ error: "Not configured" }, { status: 500 });
    }

    // The browser-service URL comes from THIS workspace's relay endpoints
    // (Settings -> Connection), exactly like pool connects (rdp-info) — not from the
    // old global TUNNEL_DMZ_* env vars, which pointed Quick Connect at a different
    // relay than the workspace uses. An optional `relay` (endpoint id) picks one.
    const relayPick =
      typeof body.relay === "string" && validateUuid(body.relay).valid ? body.relay : null;
    let tunnelGuacUrl: string;
    try {
      tunnelGuacUrl = await resolveWorkspaceServiceUrl(
        (session as unknown as { workspaceId?: string | null }).workspaceId ?? null,
        relayPick,
        isWasm ? "bridge" : "guac"
      );
    } catch (err) {
      if (err instanceof RelayUnavailableError) {
        console.error(`[API CALL] ${ts} test-tunnel: ${err.message} (workspace=${workspace})`);
        return NextResponse.json({ error: "No relay is configured for this workspace" }, { status: 400 });
      }
      throw err;
    }
    console.log(`[API CALL] ${ts} test-tunnel: using workspace relay ${isWasm ? "bridge" : "guac"} url for ${workspace}`);

    const rdpUsername = sanitizeInput(String(body.rdpUsername ?? ""));
    const rdpPassword = String(body.rdpPassword ?? "");
    const rdpDomain = sanitizeInput(String(body.rdpDomain ?? ""));

    if (!rdpUsername) {
      return NextResponse.json({ error: "rdpUsername is required" }, { status: 400 });
    }
    const usernameCheck = validateTextField(rdpUsername, "Username", FIELD_LIMITS.username);
    if (!usernameCheck.valid) {
      return NextResponse.json({ error: usernameCheck.error }, { status: 400 });
    }
    if (!rdpPassword) {
      return NextResponse.json({ error: "rdpPassword is required" }, { status: 400 });
    }
    if (rdpPassword.length > FIELD_LIMITS.password) {
      return NextResponse.json({ error: "Password too long" }, { status: 400 });
    }

    const encKey = new Uint8Array(Buffer.from(encKeyB64, "base64"));
    // Resolution per session from the quality tier (no env / redeploy). WASM honors
    // the selected tier and defaults to "quality" (1920×1080); guac keeps its own
    // default so its behavior is unchanged.
    // WASM route: fixed 1920x1080; the tier trades desktop polish (perf flags) for
    // speed instead of dropping resolution. guac keeps its own default resolution.
    const q = isWasm ? WASM_RESOLUTION : { width: TUNNEL_GUAC_DEFAULT_WIDTH, height: TUNNEL_GUAC_DEFAULT_HEIGHT };
    const perf = isWasm ? resolveWasmPerf(body.quality) : undefined;
    // Connection type — WASM bridge only (guacd has no /network:). Resolved to a
    // known FreeRDP value server-side so the bridge can pass it straight through.
    const network = isWasm ? resolveRdpNetwork(body.network) : undefined;
    const payload = {
      wsp: workspace ?? "",
      desktopId: "test",
      desktopName: `Test RDP — ${host}`,
      host,
      port,
      protocol: "rdp",
      rdp: {
        username: rdpUsername,
        password: rdpPassword,
        domain: rdpDomain || "",
        security: TUNNEL_GUAC_DEFAULT_SECURITY,
        "ignore-cert": TUNNEL_GUAC_IGNORE_CERT_DEFAULT,
        width: q.width,
        height: q.height,
        ...(perf ? { perf } : {}),
        ...(network ? { network } : {}),
      },
      vnc: {},
    };

    const token = await new EncryptJWT(payload)
      .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
      .setSubject(userEmail)
      .setJti(jti)
      .setIssuedAt()
      .setExpirationTime(`${TUNNEL_GUAC_TOKEN_TTL_SECONDS}s`)
      .encrypt(encKey);

    // Record the session + audit trail, like every other mint path.
    const ipAddress =
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || null;
    const userAgent = req.headers.get("user-agent") ?? null;
    const desktopId = `test-${jti.slice(0, 8)}`;
    const sessionRecord = await createSession(
      dbIdentifier,
      workspace,
      userEmail,
      desktopId,
      host, // target_ip — the relay reports open/close against this
      `Test RDP — ${host}`,
      randomUUID(),
      jti,
      false, // raw test target — unmanaged, no occupancy lock
      ipAddress,
      userAgent,
      "browser", // guac / wasm-bridge — both render in the browser
      rdpUsername
    );
    await logActivity(
      dbIdentifier,
      workspace,
      userEmail,
      "rdp_tunnel_token_minted",
      "test_connect",
      desktopId,
      {
        host,
        port,
        jti,
        mode: isWasm ? "wasm" : "guac",
        sessionId: sessionRecord.id,
        ttlSec: TUNNEL_GUAC_TOKEN_TTL_SECONDS,
      },
      ipAddress
    );

    console.log(`[API CALL] ${ts} test-tunnel: minted RDP/JWE token (${isWasm ? "wasm" : "guac"}) for ${host}:${port} (jti=${jti.slice(0, 8)}) — user: ${userEmail}`);

    return NextResponse.json({
      wsUrl: tunnelGuacUrl,
      token,
      sessionId: jti,
      mode: isWasm ? "wasm" : "guac",
    });
  } catch (error) {
    console.error(`[API CALL] ${ts} test-tunnel error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
