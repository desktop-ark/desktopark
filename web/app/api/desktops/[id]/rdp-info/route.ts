import { NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { EncryptJWT } from "jose";
import { auth, isDeviceSession } from "@/lib/api-auth";
import { guardPrincipal } from "@/lib/rate-limit";
import { normalizeOsUsername } from "@/lib/validation";
import { hasFreshPoolChallenge } from "@/lib/pool-mfa";
import { MFA_LIMITS } from "@/lib/mfa-limits";
import {
  validateApiKey,
  getDbParams,
  getDomainFromSession,
  logActivity,
  validateDesktopId,
  requireWorkspace,
  sanitizeInput,
  validateTextField,
  FIELD_LIMITS,
} from "@/app/api/auth/dostuff";
import { getProvider } from "@/lib/providers/factory";
import { extractHostname } from "@/lib/providers/hostname";
import {
  TUNNEL_TOKEN_TTL_SECONDS,
  TUNNEL_GUAC_TOKEN_TTL_SECONDS,
  TUNNEL_DEFAULT_PORT,
  // TUNNEL_DEFAULT_VNC_PORT — BENCHED 2026-07-27 with the VNC path.
  TUNNEL_ALLOWED_PORTS,
  TUNNEL_HOSTNAME_MAX_LENGTH,
  TUNNEL_ENC_KEY_MIN_B64_LENGTH,
  TUNNEL_GUAC_DEFAULT_SECURITY,
  TUNNEL_GUAC_IGNORE_CERT_DEFAULT,
  resolveRdpQuality,
  resolveWasmPerf,
  resolveRdpNetwork,
  WASM_RESOLUTION,
} from "@/lib/tunnel-limits";
import type { TunnelProtocol } from "@/lib/tunnel-limits";
import {
  resolveWorkspaceRelay,
  type ResolvedRelay,
  resolveWorkspaceServiceUrl,
  RelayUnavailableError,
} from "@/lib/relay-resolver";
import { createSession } from "@/lib/sessions/session-store";
import { signRawTunnelToken } from "@/lib/tunnel-signing";
import { ensureManagedAssignment, BrokerError } from "@/lib/providers/hyperv/broker";
import { isVdiMaintenance } from "@/lib/vdi-maintenance";

/**
 * POST /api/desktops/:id/rdp-info
 *
 * Unified tunnel token mint endpoint. Supports two modes:
 *
 *  - mode: "raw" (default) — mints an HS256 JWS for the Tauri desktop
 *    client. Payload carries host+port but NO credentials. Tauri keeps
 *    the password client-side via cmdkey.
 *
 *  - mode: "guac" — mints a JWE (dir + A256GCM) for browsers. Payload
 *    carries host+port AND RDP credentials (username/password/domain).
 *    The relay decrypts the JWE and injects the creds into the guacd
 *    handshake. The browser never sees the creds in plaintext in the
 *    token (JWE is encrypted, not just signed).
 *
 * Both modes enforce per-user and per-workspace session limits.
 *
 * Response shapes:
 *   raw:  { tunnelUrl, token, desktopName, expiresIn }
 *   guac: { tunnelUrl, token, sessionId, wsUrl, desktopName, expiresIn }
 *
 * Security notes:
 *  - Backend host+port chosen server-side — client cannot forge destinations
 *  - jti is a fresh UUID, single-use enforced at the relay
 *  - Expiry is 60s (TUNNEL_TOKEN_TTL_SECONDS)
 *  - All credential fields validated via FIELD_LIMITS
 */
export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  // allowDeviceToken: appliances mint here after a pool lease. Gated below —
  // a device caller must hold a FRESH pool-MFA challenge for the username it
  // is minting as, so the fleet token cannot skip the lease's TOTP step and
  // come straight to the mint.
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
  // with tunnel/connect and test-tunnel).
  const limited = await guardPrincipal("tunnelMint", req, {
    workspace,
    principal: userEmail,
    isDevice: isDeviceSession(session!),
  });
  if (limited) return limited;

  // Signing keys are per relay now (raw: lib/tunnel-signing.ts; browser JWE:
  // TUNNEL_ENC_KEY, legacy relays only) — each path checks its own config below.

  // --- Parse body (optional — empty body = raw mode with no overrides) ---
  // For raw mode the body is ignored. For guac mode we need creds.
  let body: Record<string, unknown> = {};
  if (req.headers.get("content-length") && req.headers.get("content-length") !== "0") {
    try {
      body = await req.json();
    } catch {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }
  }

  // ---------------------------------------------------------------------------
  // BENCHED 2026-07-27 — refuse the two retired paths BEFORE any work happens.
  //
  // `mode="ironrdp"` (IronRDP browser client) and `protocol="vnc"` (noVNC) are
  // benched end-to-end. Their browser components are gone, so nothing legitimate
  // asks for them any more — but this route MINTS SIGNED RELAY TOKENS, so leaving
  // the branches reachable would keep an unwatched, untested credential-issuing
  // surface alive. Refuse at the door instead.
  //
  // Client sees a generic message; the actual rejected mode is server-log only.
  // To revive: delete this guard, restore the branches below, and un-bench the
  // components (see app/connect/[id]/ironrdp-desktop.tsx / vnc-desktop.tsx).
  // ---------------------------------------------------------------------------
  if (body.mode === "ironrdp" || body.protocol === "vnc") {
    console.warn(
      `[API CALL] ${ts} rdp-info: refused BENCHED path (mode=${String(body.mode)}, protocol=${String(body.protocol)}) — user: ${userEmail}`
    );
    return NextResponse.json({ error: "This connection type is no longer supported" }, { status: 400 });
  }

  const mode = body.mode === "guac" ? "guac" : body.mode === "wasm" ? "wasm" : "raw";
  // Always "rdp" now — the vnc branch is refused above. Kept as a typed constant
  // (rather than inlined) so reviving VNC is a one-line change here.
  const protocol: TunnelProtocol = "rdp";
  // Client-picked relay (from the native switcher). undefined = server default.
  const relayEndpointId = body.relayEndpointId ? sanitizeInput(String(body.relayEndpointId)) : null;

  try {
    const { id } = await params;

    const idCheck = validateDesktopId(id);
    if (!idCheck.valid) {
      return NextResponse.json({ error: "Invalid desktop ID" }, { status: 400 });
    }

    // Get the desktop from provider and verify it's running
    const provider = await getProvider(dbIdentifier, workspace);
    const desktop = await provider.getDesktop(id);

    // Single-occupancy + reserve/recycle apply to POOL-MANAGED desktops only. A
    // desktop with a poolId is managed; a raw/unmanaged VM (server) is not and gets
    // no lock (servers allow 2-3 concurrent users — Windows enforces its own limit).
    const pd = desktop.providerData as
      | { poolId?: unknown; lifecycleState?: unknown; assignedOsUsername?: unknown }
      | undefined;
    const managed = !!pd?.poolId;

    // The Windows username the user typed on the connect form. Two jobs: it's the
    // ENTITLEMENT identity (pool access is granted to this name, so the gate below
    // needs it — hence read before the gate, not after), and it's the occupancy
    // display name (so we show "CORP\jsmith", not the app email). Sanitized + capped;
    // the PASSWORD is never stored, only this name.
    const osUsername = sanitizeInput(String(body.rdpUsername ?? "")).slice(0, 255) || null;

    // --- Appliance MFA freshness gate ---------------------------------------
    // Device-token callers may only mint after passing the pool TOTP challenge
    // (the lease route stamps challenge_passed_at). Runs BEFORE the occupancy
    // assert below so an unverified caller can't claim or disturb a lease.
    if (isDeviceSession(session!)) {
      const osUser = normalizeOsUsername(osUsername ?? "");
      const fresh = osUser
        ? await hasFreshPoolChallenge(
            { dbIdentifier, workspace },
            osUser,
            MFA_LIMITS.POOL_MFA_MINT_WINDOW_MS
          )
        : false;
      if (!fresh) {
        console.warn(
          `[API CALL] ${ts} rdp-info: device caller without fresh pool MFA (os=${osUser || "-"}, desktop=${id}) — refused`
        );
        return NextResponse.json({ error: "Verification required", mfa: "required" }, { status: 401 });
      }
    }

    // OCCUPANCY AUTHORITY + ENTITLEMENT (managed pool desktops): the TENANT db is the single
    // source of truth for who holds this box. Refuse unless the Windows account is granted
    // this desktop's pool, then assert the caller is the assignee (or claim a free box)
    // BEFORE minting — this replaces the old desktop_sessions target_ip lock, which lived in
    // a different db, drifted, and could zombie-lock an IP after a lost close.
    // No-op for non-pool targets (ensureManagedAssignment returns enforced:false with no row).
    if (managed) {
      await ensureManagedAssignment({
        dbIdentifier,
        workspace,
        desktopId: id,
        osUsername: osUsername ?? "",
        userEmail,
        // Workspace-wide maintenance switch (live system-db read, managed targets only).
        // Gates the free-box adoption inside; holder reconnects are unaffected.
        maintenance: await isVdiMaintenance(workspaceId),
        // getDesktop() above already SELECTed this exact vdi_desktops row and returns
        // these columns — hand them over so the broker doesn't re-read it. Only when
        // the provider actually populated them; otherwise the broker reads it itself.
        known:
          typeof pd?.lifecycleState === "string"
            ? {
                poolId: String(pd.poolId),
                lifecycleState: pd.lifecycleState,
                // The lease holder is the WINDOWS account, not the OAuth email — appliances
                // share one device token, so the email cannot identify a person.
                assignedOsUsername:
                  typeof pd.assignedOsUsername === "string" ? pd.assignedOsUsername : null,
              }
            : undefined,
      });
    }

    if (desktop.status !== "running") {
      return NextResponse.json(
        { error: `Desktop must be running to connect. Current status: ${desktop.status}` },
        { status: 400 }
      );
    }

    // Resolve the backend destination from provider data. ALWAYS an IP — GUID /
    // vmId identity targets are gone (the relay-side resolver was never reachable
    // in this topology, so nothing ever minted one).
    const isHyperv = provider.providerType === "hyperv";

    let hostname: string | null = null;

    if (isHyperv) {
      // NETWORK REALITY: the DMZ relay can reach the VM network but NOT the Hyper-V
      // MANAGEMENT network, so relay→agent GUID resolution isn't reachable in this
      // topology. Instead we dial the VM's last-known IP directly (from the agent
      // snapshot in the DB) — the same proven path Quick Connect uses. For warm
      // pooled desktops the IP is stable, so snapshot staleness is a non-issue; a
      // rare drift (recycle/reclone) fails once and a retry re-mints from a fresher
      // snapshot.
      const ip =
        typeof desktop.providerData?.ipAddress === "string"
          ? desktop.providerData.ipAddress.trim()
          : "";
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
        console.error(`[API CALL] ${ts} rdp-info: hyperv desktop ${id} has no snapshot IP yet`);
        return NextResponse.json({ error: "Desktop is not ready to connect" }, { status: 409 });
      }
      hostname = ip;
    } else {
      hostname = extractHostname(desktop.providerData, provider.providerType);
      if (!hostname || hostname.length > TUNNEL_HOSTNAME_MAX_LENGTH) {
        console.error(
          `[API CALL] ${ts} rdp-info: could not determine hostname for desktop ${id} (provider: ${provider.providerType})`
        );
        return NextResponse.json({ error: "Could not determine desktop hostname" }, { status: 500 });
      }
    }

    // BENCHED 2026-07-27: this used to pick TUNNEL_DEFAULT_VNC_PORT for
    // `protocol === "vnc"` on non-Hyper-V targets. VNC is refused at the door
    // now, so RDP/3389 is the only destination port we ever mint for.
    const port = TUNNEL_DEFAULT_PORT;
    if (!TUNNEL_ALLOWED_PORTS.includes(port as (typeof TUNNEL_ALLOWED_PORTS)[number])) {
      console.error(`[API CALL] ${ts} rdp-info: port ${port} not in allowlist`);
      return NextResponse.json({ error: "Port not allowed" }, { status: 500 });
    }

    // NOTE: the reap of minted-but-never-opened sessions used to be its own query
    // here. It now rides inside createSession's single statement (same table, same
    // db, nothing read its result) — same hygiene, one fewer round trip.
    // The per-user / per-workspace concurrency counts that used to run here were a
    // second ledger over desktop_sessions that could only drift upward, so they
    // eventually refused connects for a bookkeeping reason rather than a real one.

    const ipAddress =
      req.headers.get("x-forwarded-for") ?? req.headers.get("x-real-ip") ?? null;
    const userAgent = req.headers.get("user-agent") ?? null;

    // -------------------------------------------------------------------------
    // GUAC / WASM MODE — mint a JWE that carries credentials. Both are creds-in-
    // token server-side decoders; they differ only in the target endpoint (guac →
    // guacd render; wasm → FreeRDP bridge streaming RemoteFX for in-browser WASM
    // decode) plus wasm's fixed resolution + perf tier.
    // -------------------------------------------------------------------------
    if (mode === "guac" || mode === "wasm") {
      const isWasm = mode === "wasm";
      const encKeyB64 = process.env.TUNNEL_ENC_KEY;
      if (!encKeyB64 || encKeyB64.length < TUNNEL_ENC_KEY_MIN_B64_LENGTH) {
        console.error(`[API CALL] ${ts} rdp-info: TUNNEL_ENC_KEY missing or too short`);
        return NextResponse.json({ error: "Tunnel not configured" }, { status: 500 });
      }
      // Per-workspace browser-service URL (Guacamole/WASM-bridge). STRICT — the
      // workspace must have it configured on a relay endpoint; no env fallback.
      let tunnelGuacUrl: string;
      try {
        tunnelGuacUrl = await resolveWorkspaceServiceUrl(
          workspaceId,
          relayEndpointId,
          isWasm ? "bridge" : "guac"
        );
      } catch (e) {
        if (e instanceof RelayUnavailableError) {
          return NextResponse.json({ error: "No relay is available for this workspace" }, { status: 400 });
        }
        throw e;
      }

      // Quality preset bundles resolution + color depth + font smoothing into ONE
      // knob. Resolved server-side from the (untrusted) preset name — unknown/missing
      // falls back to Balanced — so the client can't forge arbitrary dimensions.
      const quality = resolveRdpQuality(body.quality);
      // WASM uses a fixed 1920×1080 + a perf tier (wallpaper/animation toggles);
      // guac uses the resolution/color-depth quality preset.
      const wasmPerf = isWasm ? resolveWasmPerf(body.quality) : undefined;
      const width = isWasm ? WASM_RESOLUTION.width : quality.width;
      const height = isWasm ? WASM_RESOLUTION.height : quality.height;

      const jti = randomUUID();
      const encKey = new Uint8Array(Buffer.from(encKeyB64, "base64"));
      if (encKey.length !== 32) {
        console.error(
          `[API CALL] ${ts} rdp-info: TUNNEL_ENC_KEY must decode to 32 bytes, got ${encKey.length}`
        );
        return NextResponse.json({ error: "Tunnel not configured" }, { status: 500 });
      }

      // Build protocol-specific settings block for the JWE payload.
      // BENCHED 2026-07-27: the `protocol === "vnc"` arm (password-only, no
      // username/domain) lived here. VNC is refused at the top of the route now,
      // so RDP is the only payload we build. Restore the arm to revive VNC.
      let protocolPayload: Record<string, unknown>;

      {
        // RDP: username + password + optional domain.
        const rdpUsername = sanitizeInput(String(body.rdpUsername ?? ""));
        const rdpPassword = String(body.rdpPassword ?? "");
        const rdpDomain = sanitizeInput(String(body.rdpDomain ?? ""));

        if (!rdpUsername) {
          return NextResponse.json({ error: "RDP username is required" }, { status: 400 });
        }
        const usernameCheck = validateTextField(rdpUsername, "Username", FIELD_LIMITS.username);
        if (!usernameCheck.valid) {
          return NextResponse.json({ error: usernameCheck.error }, { status: 400 });
        }
        if (!rdpPassword) {
          return NextResponse.json({ error: "RDP password is required" }, { status: 400 });
        }
        if (rdpPassword.length > FIELD_LIMITS.password) {
          return NextResponse.json(
            { error: `Password must be at most ${FIELD_LIMITS.password} characters` },
            { status: 400 }
          );
        }
        if (rdpDomain && rdpDomain.length > FIELD_LIMITS.name) {
          return NextResponse.json(
            { error: `Domain must be at most ${FIELD_LIMITS.name} characters` },
            { status: 400 }
          );
        }
        protocolPayload = {
          protocol: "rdp",
          rdp: {
            username: rdpUsername,
            password: rdpPassword,
            domain: rdpDomain || "",
            security: TUNNEL_GUAC_DEFAULT_SECURITY,
            "ignore-cert": TUNNEL_GUAC_IGNORE_CERT_DEFAULT,
            // Quality-preset knobs read by the relay → guacd (token-driven).
            "color-depth": quality.colorDepth,
            "font-smoothing": quality.fontSmoothing,
            width,
            height,
            ...(wasmPerf ? { perf: wasmPerf } : {}),
            // Connection type — WASM bridge only (FreeRDP /network:); guacd ignores it.
            ...(isWasm ? { network: resolveRdpNetwork(body.network) } : {}),
          },
          vnc: {}, // empty — relay checks protocol field
        };
      }

      const token = await new EncryptJWT({
        wsp: workspace ?? "",
        desktopId: id,
        desktopName: desktop.name,
        host: hostname,
        port,
        ...protocolPayload,
      })
        .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
        .setSubject(userEmail)
        .setJti(jti)
        .setIssuedAt()
        .setExpirationTime(`${TUNNEL_GUAC_TOKEN_TTL_SECONDS}s`)
        .encrypt(encKey);

      // Record the session in desktop_sessions (layer 1 START). The relay
      // stamps opened_at / disconnected_at later via the tunnel-event callback.
      // `connection_id` is our local reference ID; `jti` is what the relay
      // matches on to close the session.
      const localConnectionId = randomUUID();
      const sessionRecord = await createSession(
        dbIdentifier,
        workspace,
        userEmail,
        id,
        hostname ?? "", // target_ip — occupancy key (resolved destination)
        desktop.name,
        localConnectionId,
        jti, // store the jti instead of the full (encrypted) token — smaller and sufficient
        managed,
        ipAddress,
        userAgent,
        "browser", // guac mode = server-side render for the browser
        osUsername
      );

      await logActivity(
        dbIdentifier,
        workspace,
        userEmail,
        "tunnel_token_minted",
        "desktop",
        id,
        {
          desktopName: desktop.name,
          jti,
          mode: isWasm ? "wasm" : "guac",
          protocol,
          sessionId: sessionRecord.id,
          ttlSec: TUNNEL_GUAC_TOKEN_TTL_SECONDS,
        },
        ipAddress
      );

      console.log(
        `[API CALL] ${ts} rdp-info: minted GUAC/${protocol.toUpperCase()} token for desktop ${desktop.name} (jti=${jti.slice(0, 8)}, session=${sessionRecord.id.slice(0, 8)}) — user: ${userEmail}`
      );

      return NextResponse.json({
        tunnelUrl: tunnelGuacUrl,
        wsUrl: tunnelGuacUrl, // alias for browser compatibility with existing page
        token,
        sessionId: sessionRecord.id,
        desktopName: desktop.name,
        expiresIn: TUNNEL_GUAC_TOKEN_TTL_SECONDS,
      });
    }

    // -------------------------------------------------------------------------
    // RAW MODE (default) — mint a credential-less JWS for the Tauri desktop client.
    //
    // BENCHED 2026-07-27: this block also served IRONRDP MODE (same JWS, but
    // pointed at the relay's /ironrdp RDCleanPath endpoint so the browser WASM
    // client could do TLS+NLA itself) and the noVNC "vnc" relay kind. Both are
    // refused at the top of the route now, so the Tauri desktop client is the
    // only remaining consumer and "rdp" is the only relay kind we resolve.
    // -------------------------------------------------------------------------
    const relayKind = "rdp";
    let relay: ResolvedRelay;
    try {
      relay = await resolveWorkspaceRelay(workspaceId, relayEndpointId, relayKind);
    } catch (e) {
      if (e instanceof RelayUnavailableError) {
        return NextResponse.json({ error: "No relay is available for this workspace" }, { status: 400 });
      }
      throw e; // outer catch → 500
    }
    const tunnelUrl = relay.url;

    // Scheme + aud follow the relay row (per-relay EdDSA, or legacy HS256).
    const jti = randomUUID();
    const token = await signRawTunnelToken(
      relay,
      { host: hostname ?? "", port, wsp: workspace ?? "", desktopId: id, desktopName: desktop.name },
      { subject: userEmail, jti, ttlSeconds: TUNNEL_TOKEN_TTL_SECONDS }
    );

    // Record the session for raw mode too — fixes the pre-existing bug where
    // Tauri clients could open unlimited tunnels. We reuse the same table.
    const localConnectionId = randomUUID();
    const sessionRecord = await createSession(
      dbIdentifier,
      workspace,
      userEmail,
      id,
      hostname ?? "", // target_ip — occupancy key (resolved destination)
      desktop.name,
      localConnectionId,
      jti,
      managed,
      ipAddress,
      userAgent,
      "desktop", // raw JWS has one consumer now: the Tauri desktop client
      osUsername
    );

    await logActivity(
      dbIdentifier,
      workspace,
      userEmail,
      "rdp_tunnel_token_minted",
      "desktop",
      id,
      {
        desktopName: desktop.name,
        jti,
        mode,
        sessionId: sessionRecord.id,
        ttlSec: TUNNEL_TOKEN_TTL_SECONDS,
      },
      ipAddress
    );

    console.log(
      `[API CALL] ${ts} rdp-info: minted ${mode.toUpperCase()} ${relay.tokenMode} token via relay ${relay.id.slice(0, 8)} for desktop ${desktop.name} (jti=${jti.slice(0, 8)}, session=${sessionRecord.id.slice(0, 8)}) — user: ${userEmail}`
    );

    return NextResponse.json({
      tunnelUrl,
      token,
      sessionId: sessionRecord.id,
      desktopName: desktop.name,
      expiresIn: TUNNEL_TOKEN_TTL_SECONDS,
      // BENCHED 2026-07-27: ironrdp mode also echoed { host, port } here, because
      // the in-browser WASM client needed the RDCleanPath destination. Nothing
      // reads it now, and not echoing the resolved backend host is the safer default.
    });
  } catch (error) {
    // Desktop held by another user — tenant-db occupancy authority (broker) refused. Clean
    // 409 so the client can steer the user elsewhere, not a generic failure.
    if (error instanceof BrokerError && error.code === "BUSY") {
      console.log(`[API CALL] ${ts} rdp-info: desktop busy — refused (409)`);
      return NextResponse.json(
        { error: "This desktop is currently in use. Please try another, or try again shortly." },
        { status: 409 }
      );
    }
    // The Windows account isn't granted access to this desktop's pool. Generic text
    // to the client; the account + pool are in the server log only.
    if (error instanceof BrokerError && error.code === "NOT_ENTITLED") {
      return NextResponse.json(
        { error: "This Windows account doesn't have access to this desktop." },
        { status: 403 }
      );
    }
    // Workspace-wide maintenance switch refused a fresh claim. Deliberately informative:
    // "maintenance" says planned-and-temporary without disclosing anything.
    if (error instanceof BrokerError && error.code === "MAINTENANCE") {
      console.log(`[API CALL] ${ts} rdp-info: refused — workspace VDI maintenance mode (503)`);
      return NextResponse.json(
        { error: "Desktops are temporarily unavailable for scheduled maintenance. Please try again later." },
        { status: 503 }
      );
    }
    console.error(`[API CALL] ${ts} rdp-info error: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
