import "server-only";
import { UpstreamLimitError } from "../errors/application-error";
import { AsyncLocalStorage } from "node:async_hooks";
export const queryCancellation = new AsyncLocalStorage<AbortSignal>();
import { resolveStorageConnection } from "../storage/store";

export type ClickHouseConnection = {
  url: string;
  database: string;
  username: string;
  password: string;
};

export type ClickHouseFetcher = (input: URL | RequestInfo, init?: RequestInit) => Promise<Response>;
export type ClickHouseParameter = { type: string; value: string };

export const CLICKHOUSE_TIMEOUT_MS = 10_000;
export const MAX_CLICKHOUSE_RESPONSE_BYTES = 8 * 1024 * 1024;

/**
 * Per-query execution ceiling. Every caller gets `BASE_CLICKHOUSE_BUDGET`
 * unless it explicitly asks for more, so raising the derived ceiling cannot
 * silently raise it for catalog or activity reads.
 */
export type ClickHouseExecutionBudget = {
  maxMemoryBytes: number;
  /**
   * `join_use_nulls=1`. This is the documented correctness exception to
   * `query-join-null-handling`: a derived input that produced no row for a
   * driver bucket must stay distinguishable from one that produced a real
   * zero, and ClickHouse's default fills an unmatched `LEFT JOIN` column with
   * the type's zero rather than NULL.
   */
  joinUseNulls?: boolean;
};

export const BASE_CLICKHOUSE_BUDGET: ClickHouseExecutionBudget = { maxMemoryBytes: 256 * 1024 * 1024 };
export const DERIVED_CLICKHOUSE_BUDGET: ClickHouseExecutionBudget = {
  maxMemoryBytes: 512 * 1024 * 1024,
  joinUseNulls: true,
};

export class ClickHouseQueryError extends Error {
  constructor() {
    super("Aggregate query service unavailable");
    this.name = "ClickHouseQueryError";
  }
}

async function boundedText(response: Response, maximumBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maximumBytes) {
    await response.body?.cancel().catch(() => {});
    throw new UpstreamLimitError();
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > maximumBytes) {
      await reader.cancel().catch(() => {});
      throw new UpstreamLimitError();
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(joined);
}

export async function executeClickHouseQueryUsing(
  fetcher: ClickHouseFetcher,
  connection: ClickHouseConnection,
  query: string,
  parameters: Readonly<Record<string, ClickHouseParameter>> = {},
  maximumBytes = MAX_CLICKHOUSE_RESPONSE_BYTES,
  budget: ClickHouseExecutionBudget = BASE_CLICKHOUSE_BUDGET,
): Promise<string> {
  const endpoint = new URL(connection.url);
  // ClickHouse recognizes database and execution settings only in the request
  // target. They contain no query data. User-controlled typed values stay in
  // multipart fields below and therefore out of access logs.
  endpoint.searchParams.set("database", connection.database);
  endpoint.searchParams.set("max_execution_time", "10");
  endpoint.searchParams.set("max_memory_usage", String(budget.maxMemoryBytes));
  // Spilling at half the ceiling keeps a large GROUP BY or ORDER BY degrading
  // to disk instead of being killed at the memory limit.
  const spillBytes = String(Math.floor(budget.maxMemoryBytes / 2));
  endpoint.searchParams.set("max_bytes_before_external_group_by", spillBytes);
  endpoint.searchParams.set("max_bytes_before_external_sort", spillBytes);
  if (budget.joinUseNulls) endpoint.searchParams.set("join_use_nulls", "1");
  const form = new FormData();
  form.set("query", query);
  for (const [name, parameter] of Object.entries(parameters)) {
    if (!/^[a-z][a-z0-9_]*$/.test(name) || !parameter.type) throw new Error("Invalid ClickHouse parameter");
    // Multipart fields keep typed values out of the request target, where
    // reverse proxies and access logs commonly record them. ClickHouse applies
    // the same parameter parser as it does for URL parameters, so a scalar
    // value's literal backslashes must be doubled to round-trip. An
    // `Array(...)` value is already a fully-formatted array-literal
    // expression (see `arrayParameter` in lib/query/sql.ts), with its own
    // backslash/quote escaping baked in for that literal syntax — escaping
    // it again here would double-escape every backslash inside it.
    const value = parameter.type.startsWith("Array(") ? parameter.value : parameter.value.replaceAll("\\", "\\\\");
    // Multipart normalizes line endings. Escape them only after literal
    // backslashes have been quoted by the scalar or array formatter.
    form.set('param_' + name, value.replaceAll("\r", "\\r").replaceAll("\n", "\\n"));
  }

  const controller = new AbortController();
  const cancellation = queryCancellation.getStore();
  const timeout = setTimeout(() => controller.abort(), CLICKHOUSE_TIMEOUT_MS);
  try {
    const response = await fetcher(endpoint, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${connection.username}:${connection.password}`).toString("base64")}`,
      },
      body: form,
      cache: "no-store",
      redirect: "error",
      signal: cancellation ? AbortSignal.any([controller.signal, cancellation]) : controller.signal,
    });
    if (!response.ok) {
      await boundedText(response, 512).catch(() => "");
      throw new ClickHouseQueryError();
    }
    return await boundedText(response, maximumBytes);
  } catch (error) {
    if (error instanceof ClickHouseQueryError || error instanceof UpstreamLimitError) throw error;
    throw new ClickHouseQueryError();
  } finally {
    clearTimeout(timeout);
  }
}

export async function executeClickHouseQuery(
  query: string,
  parameters?: Readonly<Record<string, ClickHouseParameter>>,
  maximumBytes?: number,
  budget?: ClickHouseExecutionBudget,
): Promise<string> {
  return executeClickHouseQueryUsing(
    fetch,
    await resolveStorageConnection(),
    query,
    parameters,
    maximumBytes,
    budget,
  );
}
