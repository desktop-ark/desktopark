/**
 * Centralized Postgres access (node-postgres) — server-side only.
 * NEVER import this from client components.
 *
 * Routing: DATABASE_URL is the SYSTEM database (auth, workspaces, members,
 * tokens). Tenant data lives in a database ON THE SAME SERVER whose name is the
 * workspace's db_identifier — same credentials, only the database name differs.
 * One pg Pool per database, cached at module scope (LRU-capped).
 *
 * Query helpers log [API CALL] + row counts.
 */

import {
  Pool,
  types as pgTypes,
  type CustomTypesConfig,
  type QueryResult as PgQueryResult,
} from "pg";
import { DB_LIMITS } from "@/lib/db-limits";

// ============================================================================
// Connection config
// ============================================================================

// A db_identifier becomes part of a connection target, so it must be a plain
// lowercase Postgres identifier — nothing that could reshape the URL.
const DB_NAME_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;

function systemUrl(): URL {
  const raw = process.env.DATABASE_URL;
  if (!raw) {
    throw new Error("DATABASE_URL environment variable is not set");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("DATABASE_URL is not a valid postgres:// URL");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("DATABASE_URL must use the postgres:// or postgresql:// scheme");
  }
  return url;
}

/** Name of the system database — the database segment of DATABASE_URL. */
function systemDbName(): string {
  const name = decodeURIComponent(systemUrl().pathname.replace(/^\//, ""));
  if (!DB_NAME_PATTERN.test(name)) {
    throw new Error(
      "DATABASE_URL must name a database matching [a-z][a-z0-9_]* (e.g. postgres://user:pass@host:5432/desktop_auth)"
    );
  }
  return name;
}

/**
 * Connection string for a database on the system server. Only the database
 * name changes — host, credentials and query params (sslmode, sslrootcert, …)
 * are carried over untouched, so TLS behaves exactly as DATABASE_URL says.
 */
function connectionStringFor(database: string): string {
  if (!DB_NAME_PATTERN.test(database)) {
    throw new Error("[db] Refusing connection: invalid database identifier");
  }
  const url = systemUrl();
  url.pathname = `/${database}`;
  return url.toString();
}

// ============================================================================
// Type parsing — match the shapes callers were written against
// ============================================================================

// Callers expect timestamps as ISO strings, JSON/JSONB as JSON strings (see
// parseJsonbColumn), dates as 'YYYY-MM-DD' and bigint counts as numbers. Scoped
// to these pools only — the NextAuth pool keeps pg's defaults (it needs Dates).
const OID = {
  INT8: 20,
  JSON: 114,
  DATE: 1082,
  TIMESTAMP: 1114,
  TIMESTAMPTZ: 1184,
  JSONB: 3802,
} as const;

const defaultTimestamptz = pgTypes.getTypeParser(OID.TIMESTAMPTZ, "text") as (v: string) => unknown;

function timestamptzToIso(raw: string): string {
  const d = defaultTimestamptz(raw);
  return d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : raw;
}

/** timestamp WITHOUT time zone is stored as UTC by convention — read it as UTC. */
function timestampToIso(raw: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d{1,3})?\d*$/.exec(raw);
  if (!m) return raw; // infinity / BC / unexpected — hand back the raw text
  const d = new Date(`${m[1]}T${m[2]}${m[3] ?? ""}Z`);
  return Number.isNaN(d.getTime()) ? raw : d.toISOString();
}

function int8ToNumber(raw: string): number | string {
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : raw;
}

const appTypes: CustomTypesConfig = {
  getTypeParser: ((oid: number, format?: "text" | "binary") => {
    switch (oid) {
      case OID.INT8:
        return int8ToNumber;
      case OID.TIMESTAMPTZ:
        return timestamptzToIso;
      case OID.TIMESTAMP:
        return timestampToIso;
      case OID.DATE:
      case OID.JSON:
      case OID.JSONB:
        return (raw: string) => raw;
      default:
        return format === "binary"
          ? pgTypes.getTypeParser(oid, "binary")
          : pgTypes.getTypeParser(oid, "text");
    }
  }) as CustomTypesConfig["getTypeParser"],
};

// ============================================================================
// Pools
// ============================================================================

// Map insertion order doubles as LRU order (re-inserted on every use).
const pools = new Map<string, Pool>();

function poolFor(database: string): Pool {
  const existing = pools.get(database);
  if (existing) {
    pools.delete(database);
    pools.set(database, existing);
    return existing;
  }

  if (pools.size >= DB_LIMITS.MAX_DATABASE_POOLS) {
    const [oldestName, oldest] = pools.entries().next().value as [string, Pool];
    pools.delete(oldestName);
    console.warn(`[API CALL] ${new Date().toISOString()} [db] pool cap reached — closing pool db=${oldestName}`);
    oldest.end().catch((err) => {
      console.error(`[API CALL] ${new Date().toISOString()} [db] pool close error db=${oldestName}: ${String(err)}`);
    });
  }

  const pool = new Pool({
    connectionString: connectionStringFor(database),
    max: DB_LIMITS.POOL_MAX_CONNECTIONS,
    idleTimeoutMillis: DB_LIMITS.POOL_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: DB_LIMITS.CONNECT_TIMEOUT_MS,
    statement_timeout: DB_LIMITS.STATEMENT_TIMEOUT_MS,
    allowExitOnIdle: true,
    types: appTypes,
  });
  // An idle client erroring (server restart, network blip) must not crash the process.
  pool.on("error", (err) => {
    console.error(`[API CALL] ${new Date().toISOString()} [db] idle client error db=${database}: ${String(err)}`);
  });
  pools.set(database, pool);
  return pool;
}

let authPool: Pool | null = null;

/**
 * pg Pool for the NextAuth Postgres adapter — the SYSTEM database, with pg's
 * default type parsing (the adapter expects Date objects, not ISO strings).
 */
export function getAuthPool(): Pool {
  if (!authPool) {
    authPool = new Pool({
      connectionString: connectionStringFor(systemDbName()),
      max: DB_LIMITS.AUTH_POOL_MAX_CONNECTIONS,
      idleTimeoutMillis: DB_LIMITS.POOL_IDLE_TIMEOUT_MS,
      connectionTimeoutMillis: DB_LIMITS.CONNECT_TIMEOUT_MS,
      statement_timeout: DB_LIMITS.STATEMENT_TIMEOUT_MS,
      allowExitOnIdle: true,
    });
    authPool.on("error", (err) => {
      console.error(`[API CALL] ${new Date().toISOString()} [db] auth pool idle client error: ${String(err)}`);
    });
  }
  return authPool;
}

async function run(
  kind: "query" | "execute",
  sql: string,
  params: unknown[],
  database: string
): Promise<PgQueryResult> {
  console.log(
    `[API CALL] ${new Date().toISOString()} [${kind}] db=${database} | ${sql.substring(0, DB_LIMITS.LOG_SQL_PREVIEW_CHARS)}`
  );
  try {
    return await poolFor(database).query(sql, params);
  } catch (error) {
    console.error(`[API CALL] ${new Date().toISOString()} [${kind}] db=${database} error: ${String(error)}`);
    throw error;
  }
}

// ============================================================================
// Query helpers — tenant-scoped (dbIdentifier routes to workspace DB)
// ============================================================================

/**
 * Run a SELECT query, returns typed array of rows.
 * Logs [API CALL] with row count.
 */
export async function query<T>(
  sql: string,
  params: unknown[],
  dbIdentifier: string
): Promise<T[]> {
  // FAIL CLOSED: never run a tenant query without a real workspace-scoped database.
  // getDbParams() returns '' for dbIdentifier when the session has no workspace, so
  // refusing here guarantees a workspaceless request can't fall through to a shared
  // tenant DB. (System queries always pass the system db name, so they're unaffected.)
  if (!dbIdentifier || !dbIdentifier.trim()) {
    throw new Error(
      "[db] Refusing query: empty dbIdentifier — no workspace context (fail-closed)"
    );
  }
  const result = await run("query", sql, params, dbIdentifier);
  const rows = result.rows as T[];
  console.log(`[API CALL] ${new Date().toISOString()} [query] db=${dbIdentifier} returned ${rows.length} rows`);
  return rows;
}

/**
 * Run a SELECT query expecting 0 or 1 row.
 */
export async function queryOne<T>(
  sql: string,
  params: unknown[],
  dbIdentifier: string
): Promise<T | null> {
  const rows = await query<T>(sql, params, dbIdentifier);
  return rows[0] ?? null;
}

/**
 * Run an INSERT / UPDATE / DELETE. Returns Postgres's real affected-row count.
 *
 * (This layer used to sit behind an HTTP gateway that could only count RETURNED
 * rows, so a bare write always reported 0. Direct pg reports the true count, but
 * keep using `executeCounted` where the count decides anything — it makes the
 * intent explicit at the call site.)
 */
export async function execute(
  sql: string,
  params: unknown[],
  dbIdentifier: string
): Promise<number> {
  // FAIL CLOSED — same rationale as query(): an empty dbIdentifier means "no
  // workspace context", so refuse rather than write into a shared tenant DB.
  if (!dbIdentifier || !dbIdentifier.trim()) {
    throw new Error(
      "[db] Refusing execute: empty dbIdentifier — no workspace context (fail-closed)"
    );
  }
  const result = await run("execute", sql, params, dbIdentifier);
  const affected = result.rowCount ?? 0;
  console.log(`[API CALL] ${new Date().toISOString()} [execute] db=${dbIdentifier} ${affected} rows affected`);
  return affected;
}

/**
 * Run an INSERT / UPDATE / DELETE and get the affected-row count.
 *
 * The SQL MUST end with a RETURNING clause (any column — `RETURNING id` is the
 * convention); the count is the rows the statement returned. Refuses SQL
 * without RETURNING so every counted write states its intent explicitly.
 */
export async function executeCounted(
  sql: string,
  params: unknown[],
  dbIdentifier: string
): Promise<number> {
  if (!/\breturning\b/i.test(sql)) {
    throw new Error(
      "[db] executeCounted requires a RETURNING clause. Add `RETURNING id` or use execute()."
    );
  }
  const rows = await query<unknown>(sql, params, dbIdentifier);
  return rows.length;
}

// ============================================================================
// System query helpers — always route to the system DB (DATABASE_URL)
// ============================================================================

/**
 * Run a SELECT against the shared system DB.
 */
export async function systemQuery<T>(
  sql: string,
  params: unknown[]
): Promise<T[]> {
  return query<T>(sql, params, systemDbName());
}

/**
 * Run a SELECT expecting 0 or 1 row against the system DB.
 */
export async function systemQueryOne<T>(
  sql: string,
  params: unknown[]
): Promise<T | null> {
  return queryOne<T>(sql, params, systemDbName());
}

/**
 * Run an INSERT / UPDATE / DELETE against the system DB.
 * Returns the real affected-row count (see `execute`).
 */
export async function systemExecute(
  sql: string,
  params: unknown[]
): Promise<number> {
  return execute(sql, params, systemDbName());
}

/**
 * Run a write against the system DB and get the affected-row count.
 * The SQL must end with a RETURNING clause — see `executeCounted`.
 */
export async function systemExecuteCounted(
  sql: string,
  params: unknown[]
): Promise<number> {
  return executeCounted(sql, params, systemDbName());
}

// ============================================================================
// Record-set result shape — { recordset, rowsAffected }
// ============================================================================

export interface DbResult<T> {
  recordset: T[];
  rowsAffected: number[];
}

/**
 * Client returning `{ recordset, rowsAffected }`, for the call sites written
 * against that shape. Exactly one of `database` / `dbIdentifier` (synonyms:
 * both name the target database). Prefer query()/execute() in new code.
 */
export function getDbClient() {
  return {
    async query<T>(
      sql: string,
      params: unknown[],
      options: { database?: string; dbIdentifier?: string }
    ): Promise<DbResult<T>> {
      const hasDatabase = !!options?.database;
      const hasDbIdentifier = !!options?.dbIdentifier;
      if (hasDatabase === hasDbIdentifier) {
        throw new Error('[db] Specify exactly one of "database" or "dbIdentifier"');
      }
      const database = (options.database ?? options.dbIdentifier) as string;
      const result = await run("query", sql, params, database);
      const rows = result.rows as T[];
      const affected = result.rowCount ?? rows.length;
      console.log(
        `[API CALL] ${new Date().toISOString()} [query] db=${database} returned ${rows.length} rows, ${affected} affected`
      );
      return { recordset: rows, rowsAffected: [affected] };
    },
  };
}

// ============================================================================
// JSONB column normalization
// ============================================================================

/**
 * Normalize a JSONB column value read back from the database.
 *
 * The query pools above return JSON/JSONB columns as JSON *strings* (the shape
 * this codebase was written against), so a `SELECT some_jsonb_col` yields
 * `'{"savedMachines":[...]}'`, NOT a parsed object. Callers that read the
 * column directly (e.g. `row.preferences.savedMachines`) would silently get
 * `undefined` — always read JSONB through this helper.
 *
 * Correct regardless of whether it receives a string or a parsed object:
 *   - null/undefined        -> fallback
 *   - empty / whitespace str -> fallback
 *   - JSON string            -> JSON.parse (THROWS on malformed — intentional;
 *                               we never want to report corrupt JSONB as empty
 *                               success and silently drop a user's config)
 *   - object (defensive)     -> returned as-is
 */
export function parseJsonbColumn<T = Record<string, unknown>>(
  value: unknown,
  fallback: T
): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return fallback;
    return JSON.parse(trimmed) as T;
  }
  if (typeof value === "object") return value as T;
  return fallback;
}
