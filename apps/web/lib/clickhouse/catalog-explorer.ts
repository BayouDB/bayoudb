import "server-only";
import { z } from "zod";
import { currentTenantId } from "../db/client";
import { resolveStorageConnection } from "../storage/store";
import { ApplicationError, validationError } from "../errors/application-error";
import { CATALOG_EXPLORER_PAGE_SIZE, type CatalogExplorerPage, type CatalogExplorerRequest } from "../catalog/explorer-contract";
import { ClickHouseQueryError, executeClickHouseQueryUsing, type ClickHouseConnection, type ClickHouseFetcher, type ClickHouseParameter } from "./client";

const cursorSchema = z.object({ sortLabel: z.string().max(512), kind: z.enum(["descriptor", "unmatched"]), scopeId: z.string().uuid(), keyHash: z.string().regex(/^(0|[1-9][0-9]{0,38})$/).refine(value => BigInt(value) <= BigInt("340282366920938463463374607431768211455")) }).strict();
const requestSchema = z.object({
  scope: z.enum(["all", "descriptor", "unmatched"]),
  descriptorId: z.string().uuid().optional(),
  search: z.string().trim().max(160),
  cursor: z.string().max(4096).optional(),
}).strict().refine(value => !value.descriptorId || value.scope === "descriptor");
export function parseExplorerRequest(input: unknown): CatalogExplorerRequest {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) throw validationError({ catalog: ["Choose a catalog scope and use at most 160 search characters."] });
  return parsed.data;
}
export type CatalogExplorerAccess = { descriptors: { id: string; name: string }[]; unmatchedId: string | null };

export async function queryCatalogExplorerUsing(fetcher: ClickHouseFetcher, connection: ClickHouseConnection, access: CatalogExplorerAccess, input: CatalogExplorerRequest, tenantId: string): Promise<CatalogExplorerPage> {
  const request = parseExplorerRequest(input);
  let cursor: z.infer<typeof cursorSchema> | null = null;
  if (request.cursor) {
    try { cursor = cursorSchema.parse(JSON.parse(Buffer.from(request.cursor, "base64url").toString())); }
    catch { throw validationError({ cursor: ["Use a cursor returned by the event catalog."] }); }
  }
  const parameters: Record<string, ClickHouseParameter> = {
    tenant: { type: "String", value: tenantId }, search: { type: "String", value: request.search },
    limit: { type: "UInt16", value: String(CATALOG_EXPLORER_PAGE_SIZE + 1) },
  };
  const uuidArray = (ids: string[]) => ({ type: "Array(UUID)", value: `[${ids.map(id => `'${z.string().uuid().parse(id)}'`).join(",")}]` });
  const scopes: string[] = [];
  if (access.descriptors.length) {
    parameters.descriptors = uuidArray(access.descriptors.map(row => row.id));
    scopes.push("(sample_scope_kind = 'descriptor' AND sample_scope_id IN {descriptors:Array(UUID)})");
  }
  if (access.unmatchedId) {
    parameters.unmatched = { type: "UUID", value: z.string().uuid().parse(access.unmatchedId) };
    scopes.push("(sample_scope_kind = 'unmatched' AND sample_scope_id = {unmatched:UUID})");
  }
  if (!scopes.length) return { entries: [], nextCursor: null };
  parameters.named = uuidArray(access.descriptors.filter(row => row.name.toLowerCase().includes(request.search.toLowerCase())).map(row => row.id));
  let after = "";
  if (cursor) {
    parameters.after_label = { type: "String", value: cursor.sortLabel };
    parameters.after_kind = { type: "String", value: cursor.kind };
    parameters.after_scope = { type: "UUID", value: cursor.scopeId };
    parameters.after_hash = { type: "UInt128", value: cursor.keyHash };
    after = "AND (sortLabel, toString(sample_scope_kind), sample_scope_id, key_hash) > ({after_label:String}, {after_kind:String}, {after_scope:UUID}, {after_hash:UInt128})";
  }
  // Filter latest state, not old versions. No payload column is read by this query.
  // Tenant/scope predicates use the sorting-key prefix; the result and scan are bounded.
  const query = `WITH latest AS (
    SELECT sample_scope_kind, sample_scope_id, key_hash,
      argMax(key_values, tuple(sampled_at, sample_id)) AS latest_keys,
      max(sampled_at) AS latest_seen,
      argMax(expires_at, tuple(sampled_at, sample_id)) AS latest_expiry
    FROM event_key_samples
    WHERE tenant_id = {tenant:String} AND (${scopes.join(" OR ")})
    GROUP BY sample_scope_kind, sample_scope_id, key_hash
    HAVING latest_expiry > now64(3)
  )
  SELECT toString(sample_scope_kind) AS kind, toString(sample_scope_id) AS scopeId,
    toString(key_hash) AS keyHash,
    lowerUTF8(substringUTF8(arrayStringConcat(arrayMap(path -> if(sample_scope_kind = 'unmatched', path, latest_keys[path]), arraySlice(arraySort(mapKeys(latest_keys)), 1, 3)), ' · '), 1, 256)) AS sortLabel,
    arrayMap(path -> tuple(substringUTF8(path, 1, 128), if(lengthUTF8(latest_keys[path]) > 256, concat(substringUTF8(latest_keys[path], 1, 256), '…'), latest_keys[path])), arraySlice(arraySort(mapKeys(latest_keys)), 1, 3)) AS preview,
    length(latest_keys) AS keyCount,
    concat(replaceOne(toString(latest_seen), ' ', 'T'), 'Z') AS lastSeenAt
  FROM latest
  WHERE ({search:String} = ''
    OR (sample_scope_kind = 'descriptor' AND sample_scope_id IN {named:Array(UUID)})
    OR arrayExists(path -> positionCaseInsensitiveUTF8(path, {search:String}) > 0 OR positionCaseInsensitiveUTF8(latest_keys[path], {search:String}) > 0, mapKeys(latest_keys))) ${after}
  ORDER BY sortLabel, toString(sample_scope_kind), sample_scope_id, key_hash
  LIMIT {limit:UInt16}
  SETTINGS max_rows_to_read=1000000, max_bytes_to_read=268435456, read_overflow_mode='throw', timeout_before_checking_execution_speed=0
  FORMAT JSONEachRow`;
  const text = await executeClickHouseQueryUsing(fetcher, connection, query, parameters, 2 * 1024 * 1024);
  type Row = { sortLabel: string; kind: "descriptor" | "unmatched"; scopeId: string; keyHash: string; preview: [string, string][]; keyCount: number; lastSeenAt: string };
  const rows: Row[] = text.trim() ? text.trimEnd().split("\n").map(line => JSON.parse(line)) : [];
  const names = new Map(access.descriptors.map(row => [row.id, row.name]));
  const entries = rows.slice(0, CATALOG_EXPLORER_PAGE_SIZE).map((row) => ({ kind: row.kind, scopeId: row.scopeId, keyHash: row.keyHash, keyCount: row.keyCount, lastSeenAt: row.lastSeenAt,
    keys: row.preview.map(([path, value]) => ({ path, value })),
    sourceName: row.kind === "unmatched" ? "Unclaimed" : names.get(row.scopeId) ?? "Matched event",
  }));
  const last = rows.slice(0, CATALOG_EXPLORER_PAGE_SIZE).at(-1);
  return { entries, nextCursor: rows.length > CATALOG_EXPLORER_PAGE_SIZE && last
    ? Buffer.from(JSON.stringify({ sortLabel: last.sortLabel, kind: last.kind, scopeId: last.scopeId, keyHash: last.keyHash })).toString("base64url") : null };
}
export async function queryCatalogExplorer(access: CatalogExplorerAccess, request: CatalogExplorerRequest) {
  try { return await queryCatalogExplorerUsing(fetch, await resolveStorageConnection(), access, request, currentTenantId()); }
  catch (error) {
    if (error instanceof ClickHouseQueryError) throw new ApplicationError("storage_unavailable", "The event catalog could not be read within its query limits. Narrow the descriptor scope or retry when storage is available.");
    throw error;
  }
}
