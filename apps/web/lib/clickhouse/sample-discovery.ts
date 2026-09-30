import { currentTenantId } from "@/lib/db/client";
import "server-only";

import { resolveStorageConnection } from "../storage/store";

import { z } from "zod";
import type { SampleDiscoveryPage, SampleDiscoveryRequest } from "../catalog/discovery-contract";
import { validationError } from "../errors/application-error";
import { normalizeStaticPath } from "../validation/static-path";
import { validateCatalogScopeId } from "./catalog";
import { executeClickHouseQueryUsing, type ClickHouseConnection, type ClickHouseFetcher, type ClickHouseParameter } from "./client";

const path = z.string().trim().max(512).transform((value) => normalizeStaticPath(value, "path"));
const schema = z.object({
  mode: z.enum(["groups", "examples"]),
  paths: z.array(path).max(16),
  search: z.string().trim().max(160),
  searchIn: z.enum(["payload", "group"]).optional(),
  groupBy: z.union([z.literal(""), path]),
  groupValue: z.string().max(4096).optional(),
  cursor: z.string().max(8192).optional(),
  limit: z.number().int().min(1).max(50).default(20),
  descriptorId: z.string().uuid().optional(),
  keyFilters: z.array(z.object({ path, values: z.array(z.string().max(4096)).min(1).max(64) }).strict()).max(16).optional(),
}).strict().refine(request => !request.keyFilters?.length || Boolean(request.descriptorId), "Key filters require a descriptor")
  .refine(request => (request.keyFilters?.reduce((count, filter) => count + filter.values.length, 0) ?? 0) <= 64, "Use at most 64 search values");

export function parseDiscoveryRequest(value: unknown): SampleDiscoveryRequest & { limit: number } {
  const result = schema.safeParse(value);
  if (!result.success) throw validationError({ discovery: ["Use up to 16 field paths, 160 search characters, and a page size from 1 to 50."] });
  return { ...result.data, paths: [...new Set(result.data.paths)] };
}

export type DiscoveryAccess = { descriptorIds: string[]; unmatchedId: string | null };
type Cursor = { mode: "groups"; value: string } | { mode: "examples"; kind: "descriptor" | "unmatched"; scopeId: string; keyHash: string };

function decodeCursor(raw: string | undefined, mode: SampleDiscoveryRequest["mode"]): Cursor | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (value.mode !== mode) throw new Error();
    if (mode === "groups" && typeof value.value === "string" && value.value.length <= 4096) return value;
    if (mode === "examples" && ["descriptor", "unmatched"].includes(value.kind)
      && typeof value.keyHash === "string" && /^(0|[1-9][0-9]{0,38})$/.test(value.keyHash)
      && BigInt(value.keyHash) <= BigInt("340282366920938463463374607431768211455")) {
      validateCatalogScopeId(value.scopeId);
      return value;
    }
  } catch { /* Invalid cursors never reach ClickHouse. */ }
  throw validationError({ cursor: ["must be a cursor returned by this discovery view"] });
}

const encodeCursor = (value: Cursor) => Buffer.from(JSON.stringify(value)).toString("base64url");

/**
 * Content predicates run AFTER latest-state resolution: an old matching payload
 * must not resurface when its replacement no longer matches. Scope predicates
 * lead the storage read; neither payloads nor caller text enter generated SQL.
 * Per agent-query-safety, LIMIT is accompanied by scan/time/memory ceilings.
 */
export async function discoverSamplesQueryUsing(
  fetcher: ClickHouseFetcher,
  connection: ClickHouseConnection,
  access: DiscoveryAccess,
  input: SampleDiscoveryRequest,
  tenantId: string,
): Promise<SampleDiscoveryPage> {
  const request = parseDiscoveryRequest(input);
  const cursor = decodeCursor(request.cursor, request.mode);
  const parameters: Record<string, ClickHouseParameter> = {
    tenant: { type: "String", value: tenantId },
    limit: { type: "UInt16", value: String(request.limit + 1) },
    search: { type: "String", value: request.search },
  };
  const scopes: string[] = [];
  if (access.descriptorIds.length) {
    access.descriptorIds.forEach(id => validateCatalogScopeId(id));
    parameters.descriptors = { type: "Array(UUID)", value: `[${access.descriptorIds.map(id => `'${id}'`).join(",")}]` };
    scopes.push("(sample_scope_kind = 'descriptor' AND sample_scope_id IN {descriptors:Array(UUID)})");
  }
  if (access.unmatchedId) {
    validateCatalogScopeId(access.unmatchedId);
    parameters.unmatched = { type: "UUID", value: access.unmatchedId };
    scopes.push("(sample_scope_kind = 'unmatched' AND sample_scope_id = {unmatched:UUID})");
  }
  if (!scopes.length) return { groups: [], examples: [], nextCursor: null };

  let pathIndex = 0;
  const rawAt = (field: string) => {
    // Nest object traversal, so array offsets can never masquerade as object keys.
    let expression = "latest_payload";
    for (const segment of field.split(".")) {
      const name = `path_${pathIndex++}`;
      parameters[name] = { type: "String", value: segment };
      expression = `if(JSONType(${expression}) = 'Object', JSONExtractRaw(${expression}, {${name}:String}), '')`;
    }
    return expression;
  };
  const fields = [...new Set([...request.paths, ...(request.groupBy ? [request.groupBy] : [])])];
  const rawFields = fields.map(rawAt);
  const groupRaw = request.groupBy ? rawFields[fields.indexOf(request.groupBy)]! : "";
  const payloadGroup = request.groupBy
    ? `if(${groupRaw} != '' AND JSONType(${groupRaw}) NOT IN ('Array', 'Object'), ${groupRaw}, '')`
    : "toJSONString(arraySort(JSONExtractKeys(latest_payload)))";
  if (request.descriptorId && request.groupBy) parameters.key_group = { type: "String", value: request.groupBy };
  const group = request.descriptorId && request.groupBy
    ? `if(mapContains(latest_keys, {key_group:String}), latest_keys[{key_group:String}], ${payloadGroup})`
    : payloadGroup;
  const predicates = request.paths.map(field => `${rawFields[fields.indexOf(field)]} != ''`);
  predicates.push(`positionCaseInsensitiveUTF8(${request.searchIn === "group" && request.mode === "groups" ? group : "latest_payload"}, {search:String}) > 0`);
  request.keyFilters?.forEach((filter, i) => {
    parameters[`key_filter_${i}`] = { type: "String", value: filter.path };
    const values = filter.values.map((value, j) => {
      parameters[`key_value_${i}_${j}`] = { type: "String", value };
      return `latest_keys[{key_filter_${i}:String}] = {key_value_${i}_${j}:String}`;
    });
    predicates.push(`(mapContains(latest_keys, {key_filter_${i}:String}) AND (${values.join(" OR ")}))`);
  });
  if (request.groupValue !== undefined) {
    parameters.group_value = { type: "String", value: request.groupValue };
    predicates.push("group_value = {group_value:String}");
  }
  const base = `WITH latest AS (
  SELECT sample_scope_kind, sample_scope_id, key_hash,
    argMax(payload, tuple(sampled_at, sample_id)) AS latest_payload,
    argMax(key_values, tuple(sampled_at, sample_id)) AS latest_keys,
    max(sampled_at) AS latest_seen,
    argMax(expires_at, tuple(sampled_at, sample_id)) AS latest_expiry
  FROM event_key_samples
  WHERE tenant_id = {tenant:String} AND (${scopes.join(" OR ")})
  GROUP BY sample_scope_kind, sample_scope_id, key_hash
  HAVING latest_expiry > now64(3)
), filtered AS (
  SELECT sample_scope_kind, sample_scope_id, key_hash, latest_payload, latest_seen,
    ${group} AS group_raw,
    if(length(group_raw) > 2048, concat('long:', hex(SHA256(group_raw))), group_raw) AS group_value
  FROM latest
  WHERE ${predicates.join(" AND ")}
)`;
  let query: string;
  if (request.mode === "groups") {
    let after = "";
    if (cursor?.mode === "groups") {
      parameters.after_group = { type: "String", value: cursor.value };
      after = "WHERE group_value > {after_group:String}";
    }
    query = `${base}
SELECT group_value, any(if(lengthUTF8(group_raw) > 256, concat(substringUTF8(group_raw, 1, 256), '…'), group_raw)) AS display_value, toString(count()) AS entries
FROM filtered ${after}
GROUP BY group_value ORDER BY group_value ASC LIMIT {limit:UInt16}`;
  } else {
    let after = "";
    if (cursor?.mode === "examples") {
      parameters.after_kind = { type: "String", value: cursor.kind };
      parameters.after_scope = { type: "UUID", value: cursor.scopeId };
      parameters.after_hash = { type: "UInt128", value: cursor.keyHash };
      after = "WHERE (toString(sample_scope_kind), sample_scope_id, key_hash) > ({after_kind:String}, {after_scope:UUID}, {after_hash:UInt128})";
    }
    const map = rawFields.length ? `map(${fields.map((field, i) => {
      parameters[`field_${i}`] = { type: "String", value: field };
      return `{field_${i}:String}, substringUTF8(${rawFields[i]}, 1, 160)`;
    }).join(", ")})` : "map()";
    query = `${base}
SELECT toString(sample_scope_kind) AS kind, toString(sample_scope_id) AS scopeId,
  toString(key_hash) AS keyHash, arraySlice(arraySort(JSONExtractKeys(latest_payload)), 1, 24) AS fields,
  ${map} AS values,
  concat(replaceOne(toString(latest_seen), ' ', 'T'), 'Z') AS lastSeenAt,
  length(latest_payload) AS payloadBytes
FROM filtered ${after}
ORDER BY toString(sample_scope_kind), sample_scope_id, key_hash LIMIT {limit:UInt16}`;
  }
  query += "\nSETTINGS max_rows_to_read = 100000, max_bytes_to_read = 536870912, read_overflow_mode = 'throw', timeout_before_checking_execution_speed = 0\nFORMAT JSONEachRow";
  const text = await executeClickHouseQueryUsing(fetcher, connection, query, parameters, 2 * 1024 * 1024);
  const rows = text.trim() ? text.trimEnd().split("\n").map(line => JSON.parse(line)) : [];
  const page = rows.slice(0, request.limit);
  const last = page.at(-1);
  if (request.mode === "groups") {
    return {
      groups: page.map(row => ({ value: row.group_value, ...(row.display_value !== undefined && row.display_value !== row.group_value ? { label: row.display_value } : {}), entries: Number(row.entries) })), examples: [],
      nextCursor: rows.length > request.limit && last ? encodeCursor({ mode: "groups", value: last.group_value }) : null,
    };
  }
  return {
    groups: [], examples: page.map(row => ({ ...row, sourceName: row.kind === "unmatched" ? "Unclassified sample" : "Descriptor sample" })),
    nextCursor: rows.length > request.limit && last ? encodeCursor({ mode: "examples", kind: last.kind, scopeId: last.scopeId, keyHash: last.keyHash }) : null,
  };
}

export async function discoverSamplesQuery(access: DiscoveryAccess, input: SampleDiscoveryRequest) {
  return discoverSamplesQueryUsing(fetch, await resolveStorageConnection(), access, input, currentTenantId());
}
