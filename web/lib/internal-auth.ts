import { NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import {
  authenticateMachineKey,
  looksLikeMachineKey,
  type MachineIdentity,
  type MachineKeyKind,
} from "@/lib/machine-keys";

/**
 * Guard for machine-to-machine internal routes (the on-prem agent / Service Bus
 * scheduler / DMZ relay) — they have no NextAuth session, so they present a
 * secret in `x-internal-secret`. Two kinds of secret are accepted:
 *
 *   - a per-workspace MACHINE KEY (dak_… agent / drk_… relay, lib/machine-keys.ts).
 *     The workspace, cluster and relay come from the key row — never the body.
 *     This is what every CUSTOMER-hosted agent and relay uses.
 *   - the global VDI_INTERNAL_SECRET (timing-safe compare). Accepted ONLY on
 *     routes that take no machine key at all (allowKeys = [], i.e. the Service
 *     Bus scheduler's reconcile trigger), plus routes that opt in with
 *     allowLegacyGlobal (relay session reporting, which legacy-hs256 relays
 *     still sign with it). It trusts the body for tenant identity, so letting
 *     it into the AGENT routes made one leaked secret a key to every tenant's
 *     job queue and inventory; those now require a machine key, whose row pins
 *     the tenant.
 *
 * Fail-closed: global secret unset => 500 for a non-key caller (never run open),
 * mismatch / unknown key / key of a kind the route doesn't allow / global
 * secret on a machine-key route => 401.
 *
 * NOT rate limited, deliberately. A limiter here would guard nothing: every
 * expensive path on these routes sits BEHIND this check, so an unauthenticated
 * caller already gets a 401 having consumed one compare (or one indexed hash
 * lookup). The serverless invocation is billed either way, so the limiter cannot
 * save it — it would only add a DB write to every check-in from a healthy
 * agent fleet. RATE_LIMITS.internalAgent stays declared for the day these routes
 * grow work that runs before the check.
 */

export type InternalCaller = { kind: "global" } | { kind: "machine"; identity: MachineIdentity };

export type InternalAuthResult =
  | { ok: true; caller: InternalCaller }
  | { ok: false; response: NextResponse };

const unauthorized = (): InternalAuthResult => ({
  ok: false,
  response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
});

/**
 * Authenticate an internal caller. `allowKeys` lists which machine-key kinds this
 * route accepts (e.g. ["agent"]) — such a route accepts ONLY those keys unless
 * `allowLegacyGlobal` is set. Pass [] for a global-secret-only route.
 */
export async function authenticateInternal(
  req: Request,
  allowKeys: MachineKeyKind[],
  opts?: { allowLegacyGlobal?: boolean }
): Promise<InternalAuthResult> {
  const presented = req.headers.get("x-internal-secret") ?? "";

  if (looksLikeMachineKey(presented)) {
    let identity: MachineIdentity | null = null;
    try {
      identity = await authenticateMachineKey(presented);
    } catch (error) {
      console.error(`[API CALL] ${new Date().toISOString()} internal auth: key lookup failed: ${String(error)}`);
      return { ok: false, response: NextResponse.json({ error: "Internal server error" }, { status: 500 }) };
    }
    if (!identity || !allowKeys.includes(identity.kind)) {
      if (identity) {
        console.error(
          `[API CALL] ${new Date().toISOString()} internal auth: ${identity.kind} key ${identity.keyId.slice(0, 8)} refused on ${new URL(req.url).pathname}`
        );
      }
      return unauthorized();
    }
    return { ok: true, caller: { kind: "machine", identity } };
  }

  if (allowKeys.length > 0 && !opts?.allowLegacyGlobal) {
    // Not a machine key on a machine-key route. Never fall back to the global
    // secret here — say so loudly, so a box still configured with it is obvious.
    console.error(
      `[API CALL] ${new Date().toISOString()} internal auth: non-machine-key caller refused on ${new URL(req.url).pathname} — configure this agent with a per-workspace machine key`
    );
    return unauthorized();
  }

  const denied = checkInternalSecret(req);
  if (denied) return { ok: false, response: denied };
  return { ok: true, caller: { kind: "global" } };
}

/** Tenant context an agent route runs under. */
export interface AgentTenant {
  dbIdentifier: string;
  workspace: string;
  clusterId: string | null;
}

/**
 * Resolve the tenant an AGENT request acts for.
 *
 *   agent key → the key's workspace + cluster, ALWAYS. A body that names a
 *               different workspace / db / cluster is refused (403) rather than
 *               silently corrected: it means a mis-configured or hostile agent,
 *               and either way someone should see it in the logs.
 *   global    → refused. authenticateInternal no longer lets it onto agent
 *               routes; this is the belt to that brace.
 */
export function resolveAgentTenant(
  caller: InternalCaller,
  body: Record<string, unknown>,
  route: string
): { ok: true; tenant: AgentTenant } | { ok: false; response: NextResponse } {
  const bodyDb = typeof body.dbIdentifier === "string" ? body.dbIdentifier : "";
  const bodyWs = typeof body.workspace === "string" ? body.workspace : "";
  const bodyCluster = typeof body.clusterId === "string" && body.clusterId ? body.clusterId : null;

  if (caller.kind === "global") {
    console.error(`[API CALL] ${new Date().toISOString()} ${route}: global secret reached an agent route — refused`);
    return { ok: false, response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  }

  const id = caller.identity;
  if (id.kind !== "agent" || !id.clusterId) {
    // An agent key always carries a cluster (enforced at mint); a relay key never
    // gets this far (agent routes only allow agent keys). Refuse rather than guess.
    return { ok: false, response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  }
  const mismatch =
    (bodyDb && bodyDb !== id.dbIdentifier) ||
    (bodyWs && bodyWs !== id.workspace) ||
    (bodyCluster && bodyCluster !== id.clusterId);
  if (mismatch) {
    console.error(
      `[API CALL] ${new Date().toISOString()} ${route}: agent key ${id.keyId.slice(0, 8)} (workspace=${id.workspace} cluster=${id.clusterId}) ` +
        `sent mismatched tenant body (workspace=${bodyWs || "-"} db=${bodyDb || "-"} cluster=${bodyCluster ?? "-"}) — refused`
    );
    return { ok: false, response: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
  }
  return {
    ok: true,
    tenant: { dbIdentifier: id.dbIdentifier, workspace: id.workspace, clusterId: id.clusterId },
  };
}

/**
 * Legacy global-secret check (timing-safe). Returns a NextResponse to
 * short-circuit, or null to proceed. Routes use authenticateInternal.
 */
export function checkInternalSecret(req: Request): NextResponse | null {
  const expected = process.env.VDI_INTERNAL_SECRET;
  if (!expected) {
    console.error("[API CALL] internal route: VDI_INTERNAL_SECRET not set");
    return NextResponse.json({ error: "Not configured" }, { status: 500 });
  }
  const presented = req.headers.get("x-internal-secret") ?? "";
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return null;
}
