/**
 * Raw API Response Logger — shared across cloud providers (AWS / Azure).
 *
 * Fire-and-forget inserts into the tenant DB `raw_api_logs` table. Never
 * throws — if the DB is down or the table doesn't exist, we just log to
 * console and move on. The caller's request path is never blocked.
 *
 * Two entry points:
 *   1. `logRawApiResponse()` — direct insert, use when you already have
 *      the response/error in hand.
 *   2. `withRawLog()`        — higher-order wrapper around a promise-
 *      returning fn, use for SDK call sites (AWS/Azure) where wrapping is
 *      cleaner than a try/finally block.
 *
 * SERVER-SIDE ONLY. Never import from client components.
 */

import { execute } from "@/lib/db";
import { RAW_API_LOG } from "@/lib/raw-api-log-limits";

export type RawLogProvider = "aws-workspaces" | "azure-avd";

export interface RawLogContext {
  dbIdentifier: string;
  workspace: string;
  provider: RawLogProvider;
}

interface LogParams {
  ctx: RawLogContext;
  method: string;
  path: string;
  statusCode?: number | null;
  durationMs: number;
  response: unknown;
  requestBody?: unknown;
  error?: string | null;
}

// ---------------------------------------------------------------------------
// Size cap — prevents a single huge response from wrecking the insert
// ---------------------------------------------------------------------------

interface CappedBody {
  body: unknown;
  truncated: boolean;
}

function capResponse(value: unknown): CappedBody {
  if (value == null) return { body: null, truncated: false };
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch (error) {
    return {
      body: {
        __truncated: true,
        reason: `stringify failed: ${String(error)}`,
      },
      truncated: true,
    };
  }
  if (json.length <= RAW_API_LOG.maxResponseBytes) {
    // Re-parse so Postgres gets a proper JSONB object, not a stringified blob.
    try {
      return { body: JSON.parse(json), truncated: false };
    } catch {
      return { body: value, truncated: false };
    }
  }
  return {
    body: {
      __truncated: true,
      sizeBytes: json.length,
      preview: json.slice(0, RAW_API_LOG.truncatedPreviewChars),
    },
    truncated: true,
  };
}

// ---------------------------------------------------------------------------
// Direct insert
// ---------------------------------------------------------------------------

/**
 * Insert one row into `raw_api_logs`. Fire-and-forget — never throws.
 * Respects the `RAW_API_LOG.enabled` feature flag.
 */
export async function logRawApiResponse(params: LogParams): Promise<void> {
  if (!RAW_API_LOG.enabled) return;

  try {
    const { body: responseBody, truncated } = capResponse(params.response);
    const { body: requestBody } = capResponse(params.requestBody);

    await execute(
      `INSERT INTO raw_api_logs (
         workspace, provider, method, path,
         status_code, duration_ms,
         response, request_body, error, truncated
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10)`,
      [
        params.ctx.workspace,
        params.ctx.provider,
        params.method,
        params.path.slice(0, 500),
        params.statusCode ?? null,
        Math.round(params.durationMs),
        responseBody == null ? null : JSON.stringify(responseBody),
        params.requestBody == null ? null : JSON.stringify(requestBody),
        params.error ?? null,
        truncated,
      ],
      params.ctx.dbIdentifier
    );
  } catch (error) {
    console.error(
      `[RawApiLog] Failed to insert raw_api_logs row (${params.ctx.provider} ${params.method} ${params.path}): ${String(error)}`
    );
  }
}

// ---------------------------------------------------------------------------
// Higher-order wrapper — for SDK call sites (AWS/Azure)
// ---------------------------------------------------------------------------

/**
 * Wrap an async call, log its result (or error) to `raw_api_logs`, and
 * return/rethrow transparently. If `ctx` is null, the wrapper is a no-op.
 *
 * Usage:
 *   const result = await withRawLog(
 *     this.ctx,
 *     { method: "GET", path: "aws.DescribeWorkspaces" },
 *     () => this.client.send(new DescribeWorkspacesCommand({})),
 *   );
 */
export async function withRawLog<T>(
  ctx: RawLogContext | null | undefined,
  endpoint: { method: string; path: string; requestBody?: unknown },
  fn: () => Promise<T>
): Promise<T> {
  if (!ctx || !RAW_API_LOG.enabled) {
    return fn();
  }
  const start = Date.now();
  try {
    const result = await fn();
    void logRawApiResponse({
      ctx,
      method: endpoint.method,
      path: endpoint.path,
      statusCode: 200,
      durationMs: Date.now() - start,
      response: result,
      requestBody: endpoint.requestBody,
    });
    return result;
  } catch (error) {
    void logRawApiResponse({
      ctx,
      method: endpoint.method,
      path: endpoint.path,
      statusCode: null,
      durationMs: Date.now() - start,
      response: null,
      requestBody: endpoint.requestBody,
      error: String(error),
    });
    throw error;
  }
}
