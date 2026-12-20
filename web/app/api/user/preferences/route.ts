import { NextResponse } from "next/server";
import { auth } from "@/lib/api-auth";
import {
  validateApiKey,
  getDbParams,
  requireWorkspace,
} from "@/app/api/auth/dostuff";
import { systemQueryOne, parseJsonbColumn } from "@/lib/db";
import { MAX_SAVED_MACHINES_PER_USER } from "@/lib/tunnel-limits";

/**
 * GET /api/user/preferences
 *
 * Returns the current user's preferences JSONB from workspace_members.
 */
export async function GET(req: Request) {
  const session = await auth();
  const apiCheck = await validateApiKey(req, session);
  if (!apiCheck.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { userid } = getDbParams(session);
  const workspaceId = (session as any)?.workspaceId;
  if (!workspaceId || !userid) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    // workspace_members.user_email is stored lowercased on insert; the session
    // email (e.g. from Entra) may carry original casing, so normalize to match.
    const row = await systemQueryOne<{ preferences: unknown }>(
      `SELECT preferences FROM workspace_members WHERE workspace_id = $1 AND user_email = $2`,
      [workspaceId, userid.toLowerCase()]
    );

    if (!row) {
      return NextResponse.json({ error: "Member not found" }, { status: 404 });
    }

    // The gateway hands JSONB back as a JSON *string*, not a parsed object —
    // parse it so the client receives a real object it can read keys off of.
    const preferences = parseJsonbColumn<Record<string, unknown>>(row.preferences, {});

    console.log(
      `[API CALL] ${new Date().toISOString()} GET /api/user/preferences by ${userid} — 1 row returned`
    );

    return NextResponse.json({ preferences });
  } catch (error) {
    console.error(`[API CALL] Error fetching user preferences: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * Keep only the keys we explicitly allow, dropping everything else.
 *
 * Field-by-field checks alone do NOT keep arbitrary JSONB out of the column: an
 * entry can pass every known-field check and still carry unlimited extra keys,
 * which then get stored verbatim. Only the entry COUNT and the known strings are
 * bounded, so without this an authenticated client could write unbounded data
 * into a shared system table.
 *
 * STRIP rather than reject, deliberately: rows written by earlier versions may
 * carry keys this list no longer knows about, and rejecting would 400 a user's
 * save the first time they touched a legacy profile. Anything dropped is logged
 * (see sanitizeEntries) so it is never silently discarded without a trace.
 */
function pickAllowed(
  o: Record<string, unknown>,
  allowed: readonly string[]
): { value: Record<string, unknown>; dropped: string[] } {
  const value: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [k, v] of Object.entries(o)) {
    if (allowed.includes(k)) value[k] = v;
    else dropped.push(k);
  }
  return { value, dropped };
}

/** Strip disallowed keys from every entry in a list, collecting what was dropped. */
function sanitizeEntries(
  entries: unknown[],
  allowed: readonly string[],
  label: string,
  actor: string
): unknown[] {
  const allDropped = new Set<string>();
  const out = entries.map((e) => {
    if (typeof e !== "object" || e === null || Array.isArray(e)) return e;
    const { value, dropped } = pickAllowed(e as Record<string, unknown>, allowed);
    dropped.forEach((k) => allDropped.add(k));
    return value;
  });
  if (allDropped.size > 0) {
    console.warn(
      `[API CALL] ${new Date().toISOString()} PATCH /api/user/preferences by ${actor} — dropped unrecognized ${label} key(s): ${[...allDropped].join(", ")}`
    );
  }
  return out;
}

/** Allowed values for the desktop launcher's display prefs (mirrors
 *  desktop-windows/src/lib/config.ts — keep the two in lock-step). */
const LAUNCHER_CODECS = ["progressive", "rfx", "h264", "bitmap"] as const;
const LAUNCHER_PERFS = ["speed", "quality"] as const;
const LAUNCHER_SIZINGS = ["dynamic", "smart", "off"] as const;
const LAUNCHER_RESOLUTIONS = [
  "auto",
  "1280x720",
  "1920x1080",
  "2560x1440",
  "3840x2160",
] as const;
const LAUNCHER_NETWORKS = ["broadband-low", "broadband-high", "wan", "lan"] as const;
const LAUNCHER_PREF_KEYS = [
  "codec",
  "perf",
  "fullscreen",
  "multimon",
  "sizing",
  "resolution",
  "network",
  "showMetrics",
] as const;

/**
 * The desktop launcher's display prefs, carried on a saved machine so a profile
 * restores the whole session setup and not just the target.
 *
 * Every key is OPTIONAL but strictly typed when present: a client that omits a
 * pref falls back to its own default. Unknown keys are stripped upstream by
 * sanitizeMachinePrefs, so adding a new pref needs the server updated BEFORE
 * clients start writing it — otherwise the new pref is silently dropped.
 */
function isValidLauncherPrefs(v: unknown): boolean {
  if (v === undefined) return true;
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  const oneOf = (x: unknown, set: readonly string[]) =>
    x === undefined || (typeof x === "string" && set.includes(x));
  const optBool = (x: unknown) => x === undefined || typeof x === "boolean";
  return (
    oneOf(o.codec, LAUNCHER_CODECS) &&
    oneOf(o.perf, LAUNCHER_PERFS) &&
    oneOf(o.sizing, LAUNCHER_SIZINGS) &&
    oneOf(o.resolution, LAUNCHER_RESOLUTIONS) &&
    oneOf(o.network, LAUNCHER_NETWORKS) &&
    optBool(o.fullscreen) &&
    optBool(o.multimon) &&
    optBool(o.showMetrics)
  );
}

/** Strip unknown keys from an entry's nested `prefs` object (the outer entry is
 *  handled by sanitizeEntries). Entries without prefs pass through untouched. */
function sanitizeMachinePrefs(entry: unknown): unknown {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry;
  const o = entry as Record<string, unknown>;
  const prefs = o.prefs;
  if (typeof prefs !== "object" || prefs === null || Array.isArray(prefs)) return o;
  return { ...o, prefs: pickAllowed(prefs as Record<string, unknown>, LAUNCHER_PREF_KEYS).value };
}

const SAVED_MACHINE_KEYS = [
  "id",
  "alias",
  "protocol",
  "host",
  "port",
  "vncUsername",
  "rdpUsername",
  "rdpDomain",
  "decodeMode",
  "enableProgressive",
  // Desktop-client additions: which transport the profile was saved for, and the
  // launcher's display prefs. The web ignores both.
  "connectionMode",
  "prefs",
] as const;

/**
 * Validate one saved-machine entry. We validate every field server-side — never
 * trust the client — to keep arbitrary JSONB out of the prefs column. The shape
 * is shared by the web Quick Connect and the desktop client (which writes RDP
 * entries with an optional `port`); both read/write the same `savedMachines`.
 */
function isValidSavedMachine(p: unknown): boolean {
  if (typeof p !== "object" || p === null || Array.isArray(p)) return false;
  const o = p as Record<string, unknown>;
  const str = (v: unknown, max: number) =>
    typeof v === "string" && v.length > 0 && v.length <= max;
  // Optional string: may be absent, but if present must be a bounded string.
  const optStr = (v: unknown, max: number) =>
    v === undefined || (typeof v === "string" && v.length <= max);
  const validPort =
    o.port === undefined ||
    (typeof o.port === "number" &&
      Number.isInteger(o.port) &&
      o.port >= 1 &&
      o.port <= 65535);
  return (
    str(o.id, 64) &&
    str(o.alias, 50) &&
    (o.protocol === "rdp" || o.protocol === "vnc") &&
    str(o.host, 255) &&
    optStr(o.vncUsername, 255) &&
    optStr(o.rdpUsername, 255) &&
    optStr(o.rdpDomain, 255) &&
    validPort &&
    (o.decodeMode === undefined ||
      o.decodeMode === "server" ||
      o.decodeMode === "client" ||
      o.decodeMode === "wasm") &&
    (o.enableProgressive === undefined ||
      typeof o.enableProgressive === "boolean") &&
    (o.connectionMode === undefined ||
      o.connectionMode === "relay" ||
      o.connectionMode === "direct") &&
    isValidLauncherPrefs(o.prefs)
  );
}

/**
 * Validate one CONNECT profile — the managed dashboard dialog's credential-only
 * profile (protocol + username + mode + quality, NO host, since a pooled desktop
 * has no fixed IP). Stored under a SEPARATE `connectProfiles` key so Quick
 * Connect's host-based `savedMachines` are untouched.
 */
const CONNECT_PROFILE_KEYS = [
  "id",
  "alias",
  "protocol",
  "rdpUsername",
  "vncUsername",
  "decodeMode",
  "quality",
] as const;

function isValidConnectProfile(p: unknown): boolean {
  if (typeof p !== "object" || p === null || Array.isArray(p)) return false;
  const o = p as Record<string, unknown>;
  const str = (v: unknown, max: number) =>
    typeof v === "string" && v.length > 0 && v.length <= max;
  const optStr = (v: unknown, max: number) =>
    v === undefined || (typeof v === "string" && v.length <= max);
  return (
    str(o.id, 64) &&
    str(o.alias, 50) &&
    (o.protocol === "rdp" || o.protocol === "vnc") &&
    optStr(o.rdpUsername, 255) &&
    optStr(o.vncUsername, 255) &&
    (o.decodeMode === undefined || o.decodeMode === "server" || o.decodeMode === "client" || o.decodeMode === "wasm") &&
    (o.quality === undefined ||
      o.quality === "performance" ||
      o.quality === "balanced" ||
      o.quality === "quality")
  );
}

/**
 * PATCH /api/user/preferences
 *
 * Merges the provided keys into the user's preferences JSONB.
 * Body: { savedMachines?, lastMachineId?, connectProfiles?, lastConnectProfileId? }
 */
export async function PATCH(req: Request) {
  const session = await auth();
  const apiCheck = await validateApiKey(req, session);
  if (!apiCheck.success) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const wsCheck = requireWorkspace(session);
  if (wsCheck) return wsCheck;

  const { userid } = getDbParams(session);
  const workspaceId = (session as any)?.workspaceId;
  if (!workspaceId || !userid) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  // Validate savedMachines if present (per-entry, never trust the client)
  if ("savedMachines" in body) {
    if (!Array.isArray(body.savedMachines)) {
      return NextResponse.json({ error: "savedMachines must be an array" }, { status: 400 });
    }
    if (body.savedMachines.length > MAX_SAVED_MACHINES_PER_USER) {
      return NextResponse.json(
        { error: `Maximum ${MAX_SAVED_MACHINES_PER_USER} saved machines allowed` },
        { status: 400 }
      );
    }
    // Strip unknown keys BEFORE validating, then store the sanitized copy — this
    // is what actually keeps unbounded JSONB out of the column. Done at both
    // levels: the entry itself, then its nested `prefs` object.
    const machines = sanitizeEntries(
      body.savedMachines,
      SAVED_MACHINE_KEYS,
      "savedMachines",
      userid
    ).map(sanitizeMachinePrefs);
    if (!machines.every(isValidSavedMachine)) {
      return NextResponse.json({ error: "Invalid machine entry" }, { status: 400 });
    }
    body.savedMachines = machines;
  }

  // Validate lastMachineId if present (pointer to a saved machine for auto-restore)
  if ("lastMachineId" in body) {
    if (typeof body.lastMachineId !== "string" || body.lastMachineId.length > 64) {
      return NextResponse.json({ error: "Invalid lastMachineId" }, { status: 400 });
    }
  }

  // Validate connectProfiles (managed dialog's credential-only profiles).
  if ("connectProfiles" in body) {
    if (!Array.isArray(body.connectProfiles)) {
      return NextResponse.json({ error: "connectProfiles must be an array" }, { status: 400 });
    }
    if (body.connectProfiles.length > MAX_SAVED_MACHINES_PER_USER) {
      return NextResponse.json(
        { error: `Maximum ${MAX_SAVED_MACHINES_PER_USER} profiles allowed` },
        { status: 400 }
      );
    }
    const cProfiles = sanitizeEntries(
      body.connectProfiles,
      CONNECT_PROFILE_KEYS,
      "connectProfiles",
      userid
    );
    if (!cProfiles.every(isValidConnectProfile)) {
      return NextResponse.json({ error: "Invalid profile entry" }, { status: 400 });
    }
    body.connectProfiles = cProfiles;
  }
  if ("lastConnectProfileId" in body) {
    if (typeof body.lastConnectProfileId !== "string" || body.lastConnectProfileId.length > 64) {
      return NextResponse.json({ error: "Invalid lastConnectProfileId" }, { status: 400 });
    }
  }

  // Whitelist allowed preference keys. The desktop client shares the web's
  // `savedMachines` + `lastMachineId` keys (RDP-direct entries); the dashboard
  // ConnectDialog uses its own `connectProfiles` + `lastConnectProfileId`.
  const allowedKeys = ["savedMachines", "lastMachineId", "connectProfiles", "lastConnectProfileId"];
  const patch: Record<string, unknown> = {};
  for (const key of allowedKeys) {
    if (key in body) {
      patch[key] = body[key];
    }
  }

  if (Object.keys(patch).length === 0) {
    return NextResponse.json({ error: "No valid preferences to update" }, { status: 400 });
  }

  try {
    // Match the lowercased email used at insert time (see workspaces route).
    // RETURNING tells us whether a row actually matched (no row → 404 below).
    const updatedRow = await systemQueryOne<{ workspace_id: string }>(
      `UPDATE workspace_members
       SET preferences = preferences || $3::jsonb, updated_at = now()
       WHERE workspace_id = $1 AND user_email = $2
       RETURNING workspace_id`,
      [workspaceId, userid.toLowerCase(), JSON.stringify(patch)]
    );

    // No row returned means the member row didn't match — surface it loudly
    // instead of reporting a false success (which silently loses the config).
    if (!updatedRow) {
      console.error(
        `[API CALL] ${new Date().toISOString()} PATCH /api/user/preferences by ${userid} — 0 rows updated (no matching workspace_member for ws ${workspaceId})`
      );
      return NextResponse.json({ error: "Internal server error" }, { status: 500 });
    }

    console.log(
      `[API CALL] ${new Date().toISOString()} PATCH /api/user/preferences by ${userid} — 1 row updated`
    );

    return NextResponse.json({ updated: true });
  } catch (error) {
    console.error(`[API CALL] Error updating user preferences: ${String(error)}`);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
