/**
 * NextAuth PostgreSQL pool — node-postgres on the SYSTEM database
 * (DATABASE_URL), handed to @auth/pg-adapter.
 * Server-side only — NEVER import from client components.
 *
 * The real Pool lives in lib/db.ts (getAuthPool) so connection config and
 * limits stay in one place. It keeps pg's default type parsing: the adapter
 * relies on Date objects for session/token expiry, unlike the app query pools.
 *
 * @auth/pg-adapter only ever calls `query`, so this exposes just that and
 * resolves the pool on first use — a missing DATABASE_URL throws at the first
 * auth query instead of at module import (which would break `next build`).
 */

import type { QueryResult } from "pg";
import { getAuthPool } from "./db";

export interface AuthPool {
  query(sql: string, params?: unknown[]): Promise<QueryResult>;
}

/**
 * Create pool for the NextAuth auth database
 */
export function createAuthPool(): AuthPool {
  return {
    async query(sql: string, params?: unknown[]): Promise<QueryResult> {
      console.log(
        `[API CALL] ${new Date().toISOString()} [NextAuth Adapter] query: ${sql.substring(0, 100)} | params: ${params?.length ?? 0}`
      );
      try {
        const result = await getAuthPool().query(sql, params);
        console.log(
          `[API CALL] ${new Date().toISOString()} [NextAuth Adapter] returned ${result.rows.length} rows, ${result.rowCount ?? 0} affected`
        );
        return result;
      } catch (error) {
        console.error(`[API CALL] ${new Date().toISOString()} [NextAuth Adapter] query error: ${String(error)}`);
        throw error;
      }
    },
  };
}
