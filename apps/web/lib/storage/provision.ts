import "server-only";
import { ApplicationError } from "../errors/application-error";
import { connectionUrl, identifier } from "./validation";
import type { ConnectionInput } from "./types";
import schema from "./schema.json";
export const STORAGE_SCHEMA_VERSION = schema.version;
export const STORAGE_SCHEMA = schema.objects;
const literal = (value: string) =>
  `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
/** Normalize SQL tokens, preserving the contents of string literals. */
export function normalizeSql(sql: string): string {
  return (
    sql.match(
      /'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[a-zA-Z_][a-zA-Z_0-9]*|\d+(?:\.\d+)?|[^\s;]/g,
    ) ?? []
  )
    .map((token) => (token.startsWith("`") ? token.slice(1, -1) : token))
    .join(" ");
}
function keyExpression(value: string): string {
  return normalizeSql(value.replace(/^\((.*)\)$/, "$1"));
}
function incompatible(name: string): never {
  throw new ApplicationError(
    "conflict",
    `Existing ClickHouse object ${name} is incompatible with BayouDB's current schema`,
  );
}
export async function inspectStorage(
  input: ConnectionInput,
  initialize = false,
  fetcher: typeof fetch = fetch,
  deadline = Date.now() + 60_000,
): Promise<{ schemaVersion: number; missingObjects: string[] }> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    Math.max(0, deadline - Date.now()),
  );
  const database = literal(input.database);
  async function query(sql: string, selected = true): Promise<string> {
    const url = new URL(connectionUrl(input));
    if (selected) url.searchParams.set("database", input.database);
    url.searchParams.set("max_execution_time", "10");
    url.searchParams.set("wait_end_of_query", "1");
    url.searchParams.set("buffer_size", "1048576");
    try {
      const response = await fetcher(url, {
        method: "POST",
        body: sql,
        headers: {
          authorization: `Basic ${Buffer.from(`${input.username}:${input.password}`).toString("base64")}`,
        },
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(10_000),
        ]),
      });
      if (!response.ok || response.headers.has("x-clickhouse-exception-code")) {
        await response.body?.cancel();
        throw new Error();
      }
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      if (reader)
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > 1024 * 1024) {
            await reader.cancel();
            throw new Error();
          }
          chunks.push(value);
        }
      return Buffer.concat(chunks).toString("utf8").trim();
    } catch {
      throw new ApplicationError(
        "storage_unavailable",
        "ClickHouse request failed. Check the endpoint, TLS, credentials, and required privileges.",
      );
    }
  }
  async function rows<T>(sql: string): Promise<T[]> {
    const text = await query(`${sql} FORMAT JSONEachRow`, false);
    try {
      return text ? text.split("\n").map((row) => JSON.parse(row) as T) : [];
    } catch {
      throw new ApplicationError(
        "storage_unavailable",
        "ClickHouse returned an invalid schema response",
      );
    }
  }
  try {
    const exists =
      (await query(
        `SELECT count() FROM system.databases WHERE name = ${database}`,
        false,
      )) === "1";
    if (!exists && initialize)
      await query(
        `CREATE DATABASE IF NOT EXISTS ${identifier(input.database)}`,
        false,
      );
    const tables = exists
      ? await rows<{
          name: string;
          engine: string;
          sorting_key: string;
          partition_key: string;
          create_table_query: string;
          as_select: string;
        }>(
          `SELECT name, engine, sorting_key, partition_key, create_table_query, as_select FROM system.tables WHERE database = ${database}`,
        )
      : [];
    const missing = STORAGE_SCHEMA.filter(
      (object) => !tables.some((table) => table.name === object.name),
    );
    // Inspect every existing object before issuing any table DDL.
    for (const object of STORAGE_SCHEMA) {
      const table = tables.find((table) => table.name === object.name);
      if (!table) continue;
      if (object.columns) {
        const engine = table.engine.replace(/^(Shared|Replicated)/, "");
        if (
          engine !== object.engine!.replace(/\(.*\)$/, "") ||
          keyExpression(table.sorting_key) !== keyExpression(object.orderBy!) ||
          keyExpression(table.partition_key) !==
            keyExpression(object.partitionBy!)
        )
          incompatible(object.name);
        // ReplacingMergeTree's version column is part of the replacement contract.
        if (
          object.engine!.includes("(") &&
          !new RegExp(
            `\\b${object.engine!.split("(")[0]}\\([^)]*sampled_at[^)]*\\)`,
          ).test(
            table.create_table_query
              .replaceAll("`", "")
              .replace(/Shared|Replicated/g, ""),
          )
        )
          incompatible(object.name);
        const columns = await rows<{
          name: string;
          type: string;
          default_kind: string;
          default_expression: string;
        }>(
          `SELECT name, type, default_kind, default_expression FROM system.columns WHERE database = ${database} AND table = ${literal(object.name)} ORDER BY position`,
        );
        if (
          columns.length !== object.columns.length ||
          columns.some((column, index) => {
            const expected = object.columns![index]!;
            return (
              column.name !== expected.name ||
              normalizeSql(column.type) !== normalizeSql(expected.type) ||
              column.default_kind !== (expected.default ? "DEFAULT" : "") ||
              normalizeSql(column.default_expression) !==
                normalizeSql(expected.default)
            );
          })
        )
          incompatible(object.name);
        const ttl =
          table.create_table_query.match(
            /\bTTL\s+([\s\S]*?)(?:\s+SETTINGS\b|$)/,
          )?.[1] ?? "";
        if (
          normalizeSql(ttl.replace(/\s+DELETE$/, "")) !==
          normalizeSql(object.ttl!.replace(/\s+DELETE$/, ""))
        )
          incompatible(object.name);
        const indexes = await rows<{
          name: string;
          expr: string;
          type_full: string;
          granularity: number;
        }>(
          `SELECT name, expr, type_full, granularity FROM system.data_skipping_indices WHERE database = ${database} AND table = ${literal(object.name)} ORDER BY name`,
        );
        const expectedIndexes = object.indexes!.map(normalizeSql).sort();
        const actualIndexes = indexes
          .map((index) =>
            normalizeSql(
              `INDEX ${index.name} ${index.expr} TYPE ${index.type_full} GRANULARITY ${index.granularity}`,
            ),
          )
          .sort();
        if (JSON.stringify(actualIndexes) !== JSON.stringify(expectedIndexes))
          incompatible(object.name);
      } else {
        if (table.engine !== "MaterializedView") incompatible(object.name);
        const target = table.create_table_query.match(
          /\bTO\s+((?:`(?:\\.|[^`])*`|[a-zA-Z_0-9]+)(?:\.(?:`(?:\\.|[^`])*`|[a-zA-Z_0-9]+))?)/,
        )?.[1];
        if (
          !target ||
          ![
            object.target,
            `${identifier(input.database)}.${identifier(object.target!)}`,
            `${input.database}.${object.target}`,
          ].some((expected) => normalizeSql(target) === normalizeSql(expected!))
        )
          incompatible(object.name);
        // Let ClickHouse canonicalize SELECT syntax and aliases on both sides.
        const expected = await query(`EXPLAIN SYNTAX ${object.select}`);
        const actual = await query(`EXPLAIN SYNTAX ${table.as_select}`);
        const qualify = (value: string) =>
          normalizeSql(value)
            .split(`${normalizeSql(identifier(input.database))} . `)
            .join("");
        if (qualify(expected) !== qualify(actual)) incompatible(object.name);
      }
    }
    if (initialize) {
      for (const object of missing) await query(object.sql);
      // Verify created objects too: a racing external DDL writer cannot turn IF NOT EXISTS into a false success.
      if (missing.length)
        return await inspectStorage(input, false, fetcher, deadline);
    }
    if (exists || initialize) {
      for (const [privilege, table] of [
        ["SELECT", "metrics"],
        ["SELECT", "ingest_summary"],
        ["SELECT", "metric_summary"],
        ["INSERT", "ingest_summary"],
        ["INSERT", "metric_summary"],
        ["SELECT", "event_key_samples"],
        ["SELECT", "event_archive"],
        ["INSERT", "event_archive"],
        ["INSERT", "metrics_ingest"],
        ["INSERT", "metrics_ingest_strings"],
        ["INSERT", "metrics"],
        ["INSERT", "event_key_samples"],
      ]) {
        if (
          (await query(
            `CHECK GRANT ${privilege} ON ${identifier(input.database)}.${identifier(table!)}`,
          )) !== "1"
        )
          throw new ApplicationError(
            "storage_unavailable",
            `ClickHouse account needs ${privilege} on ${table}`,
          );
      }
    }
    return {
      schemaVersion: STORAGE_SCHEMA_VERSION,
      missingObjects: missing.map((object) => object.name),
    };
  } finally {
    clearTimeout(timer);
  }
}
