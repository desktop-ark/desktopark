import { createHmac } from "crypto";

// ============================================================================
// Service Bus wake doorbell — SEND side (SERVER-SIDE ONLY).
//
// When we enqueue a job or change a pool's scale target, we drop a tiny message
// on the cluster's wake queue. The on-prem agent long-polls that queue and drains
// immediately, so admin actions land in ~ms instead of waiting for the agent's
// next poll (up to a few minutes when idle).
//
// The message is a DOORBELL, not the work: job details + status stay in the DB.
// So this is strictly BEST-EFFORT — if it fails or Service Bus is unconfigured,
// the agent's poll loop is the backstop and nothing is lost. We therefore never
// throw into the enqueue path.
//
// No SDK: a single authenticated POST via REST keeps this dependency-free and
// symmetric with the agent's raw-REST receiver.
// ============================================================================

interface ParsedConn {
  host: string;
  keyName: string;
  key: string;
}

/** Parse `Endpoint=sb://<ns>...;SharedAccessKeyName=..;SharedAccessKey=..`. */
function parseConn(conn: string): ParsedConn | null {
  let host = "";
  let keyName = "";
  let key = "";
  for (const part of conn.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const k = trimmed.slice(0, eq).trim().toLowerCase();
    const v = trimmed.slice(eq + 1);
    if (k === "endpoint") {
      host = v.replace(/^sb:\/\//, "").replace(/^https:\/\//, "").replace(/\/+$/, "");
    } else if (k === "sharedaccesskeyname") {
      keyName = v.trim();
    } else if (k === "sharedaccesskey") {
      key = v;
    }
  }
  if (!host || !keyName || !key) return null;
  return { host, keyName, key };
}

/** Build a Service Bus SAS Authorization header for a resource URI. */
function sasToken(resourceUri: string, keyName: string, key: string, ttlSec = 3600): string {
  const encoded = encodeURIComponent(resourceUri.toLowerCase());
  const expiry = Math.floor(Date.now() / 1000) + ttlSec;
  const sig = createHmac("sha256", key).update(`${encoded}\n${expiry}`).digest("base64");
  return `SharedAccessSignature sr=${encoded}&sig=${encodeURIComponent(sig)}&se=${expiry}&skn=${encodeURIComponent(keyName)}`;
}

/** MUST match the agent's sanitizer so both sides address the same queue. */
function sanitizeQueueName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9._/-]/g, "-");
}

/** Per-cluster wake queue name (agent derives the same from its own cluster id). Every
 *  agent provider (Hyper-V, Proxmox, Morpheus) rides the same "vdi-wake-<clusterId>"
 *  queue — the cluster id already isolates them, and no caller passes prefixOverride
 *  today. It stays for a provider that ever needs a DISTINCT queue; the agent's
 *  wakeQueuePrefix() must then match it. */
function wakeQueue(clusterId: string, prefixOverride?: string): string {
  const prefix = prefixOverride || process.env.SERVICE_BUS_WAKE_QUEUE_PREFIX || "vdi-wake-";
  return prefix + sanitizeQueueName(clusterId);
}

// Queues we've already ensured this instance — the control plane OWNS queue
// provisioning (needs Manage on SERVICE_BUS_CONNECTION_STRING) so the agent can be
// Listen-only. Cached so we PUT once per cluster per warm instance, not per wake.
const ensuredQueues = new Set<string>();

/** Create the wake queue if it doesn't exist (idempotent Atom/XML PUT). */
async function ensureQueue(parsed: ParsedConn, queue: string): Promise<void> {
  if (ensuredQueues.has(queue)) return;
  const resourceUri = `https://${parsed.host}/${queue}`;
  const body =
    `<entry xmlns="http://www.w3.org/2005/Atom"><title type="text">${queue}</title>` +
    `<content type="application/xml"><QueueDescription ` +
    `xmlns="http://schemas.microsoft.com/netservices/2010/10/servicebus/connect"/></content></entry>`;
  try {
    const res = await fetch(`${resourceUri}?api-version=2017-04`, {
      method: "PUT",
      headers: {
        Authorization: sasToken(resourceUri, parsed.keyName, parsed.key),
        "Content-Type": "application/atom+xml;type=entry;charset=utf-8",
      },
      body,
    });
    if (res.ok || res.status === 409) {
      ensuredQueues.add(queue); // created (201) or already exists (409)
    } else {
      console.warn(
        `[API CALL] ensureQueue ${queue} -> HTTP ${res.status} (SERVICE_BUS_CONNECTION_STRING needs Manage rights)`
      );
    }
  } catch (err) {
    console.warn(`[API CALL] ensureQueue ${queue} failed (non-fatal): ${String(err)}`);
  }
}

/**
 * Ring a specific CLUSTER's wake doorbell. The queue is derived from the cluster
 * id (one workspace → many clusters, each its own queue), so only that cluster's
 * agent is nudged. Best-effort: no cluster id, or unconfigured, or a failing send
 * → silent/logged, never thrown (the agent's poll loop is the backstop and the DB
 * remains the source of truth). A malformed conn string is logged loudly.
 */
export async function sendWake(
  clusterId: string | null | undefined,
  reason: string,
  prefixOverride?: string
): Promise<void> {
  const conn = process.env.SERVICE_BUS_CONNECTION_STRING;
  if (!conn || !clusterId) return; // doorbell off / unknown target → poll loop covers it

  const parsed = parseConn(conn);
  if (!parsed) {
    console.error("[API CALL] sendWake: SERVICE_BUS_CONNECTION_STRING is malformed");
    return;
  }

  const queue = wakeQueue(clusterId, prefixOverride);
  // The control plane owns the queue — create it if needed before we send (the
  // agent is then just a Listen-only consumer). Cached, so this is a no-op after
  // the first wake per cluster.
  await ensureQueue(parsed, queue);

  const resourceUri = `https://${parsed.host}/${queue}`;
  const url = `https://${parsed.host}/${queue}/messages`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: sasToken(resourceUri, parsed.keyName, parsed.key),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ clusterId, reason, ts: new Date().toISOString() }),
      signal: controller.signal,
    });
    if (!res.ok) {
      console.warn(`[API CALL] sendWake ${queue} -> HTTP ${res.status}`);
    }
  } catch (err) {
    console.warn(`[API CALL] sendWake failed (non-fatal, poll loop backstops): ${String(err)}`);
  } finally {
    clearTimeout(timer);
  }
}
