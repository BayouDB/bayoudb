import { currentTenantId } from "@/lib/db/client";
import "server-only";

import { resolveStorageConnection } from "../storage/store";

import { notFound, validationError } from "../errors/application-error";
import { normalizeStaticPath } from "../validation/static-path";
import {
  executeClickHouseQueryUsing,
  type ClickHouseConnection,
  type ClickHouseFetcher,
  type ClickHouseParameter,
} from "./client";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const U128_DECIMAL = /^(?:0|[1-9][0-9]{0,38})$/;
const U128_MAX = BigInt("340282366920938463463374607431768211455");
const BASE64URL = /^[A-Za-z0-9_-]+={0,2}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export const DEFAULT_CATALOG_LIMIT = 50;
export const MAX_CATALOG_LIMIT = 200;
export const MAX_PAYLOAD_RESPONSE_BYTES = 2 * 1024 * 1024;
/** Distinct filter paths, and total filter values across them. Both bound the generated SQL. */
export const MAX_CATALOG_FILTERS = 16;
export const MAX_CATALOG_FILTER_VALUES = 64;

/** Validate a descriptor or unmatched scope UUID without rejecting UUIDv7. */
export function validateCatalogScopeId(value: unknown, field = "scopeId"): string {
  if (typeof value !== "string" || !UUID.test(value)) {
    throw validationError({ [field]: ["must be a UUID"] });
  }
  return value;
}

// A page carries no payloads, so its size is bounded by MAX_CATALOG_LIMIT rows
// of key metadata. Two MiB is far past that; a response beyond it means an
// engine invariant about key-tuple size broke, and failing is the honest answer.
const CATALOG_PAGE_READ_BYTES = 2 * 1024 * 1024;
// Room for the key metadata and JSON envelope wrapped around a base64 payload
// that ClickHouse already confirmed fits the response bound.
const PAYLOAD_ENVELOPE_READ_BYTES = 64 * 1024;

export type CatalogScopeKind = "descriptor" | "unmatched";

export type CatalogEntry = {
  /** u128 rendered as a decimal string; JSON has no 128-bit number. */
  keyHash: string;
  /** Key path -> JSON-encoded scalar (descriptor scope) or type name (unmatched scope). */
  keyValues: Record<string, string>;
  lastSeenAt: string;
  expiresAt: string;
  payloadBytes: number;
};

export type CatalogFacet = {
  path: string;
  /** `value` is the JSON text as stored, never a re-encoding of it. */
  values: Array<{ value: string; entries: number }>;
};

export type CatalogPage = {
  entries: CatalogEntry[];
  facets: CatalogFacet[];
  limit: number;
  /** More combinations exist for this scope than `limit`. */
  truncated: boolean;
};

export type CatalogPayload = {
  keyHash: string;
  keyValues: Record<string, string>;
  sampledAt: string;
  expiresAt: string;
  /** Base64 bounds JSON escaping expansion; authorized clients decode locally. */
  payloadBase64: string;
};

/** AND across paths, OR within one path's values. Values are JSON texts. */
export type CatalogFilter = { path: string; values: string[] };

type CatalogRow = {
  key_hash_text: string;
  key_values: Record<string, string>;
  last_seen_at_text: string;
  expires_at_text: string;
  payload_bytes_text: string;
};

type PayloadRow = {
  key_hash_text: string;
  key_values: Record<string, string>;
  sampled_at_text: string;
  expires_at_text: string;
  encoded_bytes_text: string;
  payload_base64: string;
};

function boundedLimit(requested: number | undefined): number {
  const limit = requested ?? DEFAULT_CATALOG_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CATALOG_LIMIT) {
    throw validationError({ limit: [`must be a whole number from 1 through ${MAX_CATALOG_LIMIT}`] });
  }
  return limit;
}

function wholeCount(text: string, field: string): number {
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`ClickHouse returned an invalid catalog ${field}`);
  return value;
}

/**
 * Key paths are the dotted, unprefixed form used by descriptor selectors, so a
 * catalog filter path is validated exactly like one. The unmatched scope adds a
 * root path — a non-object event contributes a single empty-path entry — which
 * `$`, `$.`, and the empty string all name.
 */
export function normalizeCatalogPath(value: unknown, field: string): string {
  if (typeof value !== "string") throw validationError({ [field]: ["must be a dotted object path"] });
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "$" || trimmed === "$.") return "";
  return normalizeStaticPath(trimmed, field);
}

/**
 * A filter value must be the JSON text of a scalar, and is matched against
 * `key_values` byte for byte. It is deliberately never re-serialized: round
 * tripping a number through a JavaScript `number` would round
 * `9007199254740993` to an adjacent value and match the wrong combination.
 */
function jsonScalarText(text: string, field: string): string {
  if (text !== text.trim()) throw validationError({ [field]: ["value must be a JSON scalar with no surrounding whitespace"] });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw validationError({ [field]: ["value must be JSON text"] });
  }
  if (parsed !== null && typeof parsed === "object") {
    throw validationError({ [field]: ["value must be a JSON scalar, not an object or array"] });
  }
  return text;
}

/**
 * Parses repeated `filter=<path>:<base64url(JSON value)>` query values. The
 * separator is the LAST colon: a JSON object key may contain one, base64url
 * cannot. Repeats of one path OR together; distinct paths AND together.
 */
export function parseCatalogFilters(raw: readonly string[]): CatalogFilter[] {
  const byPath = new Map<string, string[]>();
  let total = 0;
  for (const entry of raw) {
    const separator = entry.lastIndexOf(":");
    if (separator < 0) throw validationError({ filter: ["must be <path>:<base64url JSON value>"] });
    const path = normalizeCatalogPath(entry.slice(0, separator), "filter");
    const encoded = entry.slice(separator + 1);
    if (!BASE64URL.test(encoded)) throw validationError({ filter: ["value must be base64url encoded"] });
    const value = jsonScalarText(Buffer.from(encoded, "base64url").toString("utf8"), "filter");
    const values = byPath.get(path);
    if (!values) {
      byPath.set(path, [value]);
      total += 1;
    } else if (!values.includes(value)) {
      values.push(value);
      total += 1;
    }
  }
  if (byPath.size > MAX_CATALOG_FILTERS) {
    throw validationError({ filter: [`must not filter more than ${MAX_CATALOG_FILTERS} paths`] });
  }
  if (total > MAX_CATALOG_FILTER_VALUES) {
    throw validationError({ filter: [`must not carry more than ${MAX_CATALOG_FILTER_VALUES} values`] });
  }
  return [...byPath].map(([path, values]) => ({ path, values }));
}

/**
 * Facets come from the rows the caller is being handed, not a second query, so
 * they can never describe a combination absent from `entries` or miss one that
 * is present. Do not reintroduce a separate facet scan: it would reopen exactly
 * that divergence, and cost a second pass over the same grouped result.
 */
function facetsFrom(entries: readonly CatalogEntry[]): CatalogFacet[] {
  const byPath = new Map<string, Map<string, number>>();
  for (const entry of entries) {
    for (const [path, value] of Object.entries(entry.keyValues)) {
      let counts = byPath.get(path);
      if (!counts) {
        counts = new Map();
        byPath.set(path, counts);
      }
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
  }
  // Ordering is by UTF-8 bytes so a page's facets are byte-for-byte reproducible
  // regardless of the host's collation.
  return [...byPath]
    .map(([path, counts]) => ({
      path,
      values: [...counts]
        .map(([value, entries]) => ({ value, entries }))
        .sort((left, right) => right.entries - left.entries
          || Buffer.compare(Buffer.from(left.value, "utf8"), Buffer.from(right.value, "utf8"))),
    }))
    .sort((left, right) => Buffer.compare(Buffer.from(left.path, "utf8"), Buffer.from(right.path, "utf8")));
}

/**
 * One retained payload's metadata per distinct key combination, newest seen
 * first. `ReplacingMergeTree` collapses duplicates only at merge time, so the
 * duplicates are resolved here with `argMax(…, sampled_at)` — never `FINAL`,
 * which would force a merge-time read path this query does not need and cannot
 * rely on. Output aliases stay distinct from the columns filtered in `WHERE`;
 * reusing `expires_at` as an aggregate alias makes ClickHouse read the WHERE as
 * an aggregation and fail.
 */
export async function queryCatalogUsing(
  fetcher: ClickHouseFetcher,
  clickhouse: ClickHouseConnection,
  kind: CatalogScopeKind,
  scopeId: string,
  options: {
    limit?: number;
    filters?: readonly CatalogFilter[];
    after?: { lastSeenAt: string; keyHash: string };
  } = {},
  tenantId: string,
): Promise<CatalogPage> {
  validateCatalogScopeId(scopeId);
  const limit = boundedLimit(options.limit);
  const filters = options.filters ?? [];
  const parameters: Record<string, ClickHouseParameter> = {
    tenant: { type: "String", value: tenantId },
    kind: { type: "String", value: kind },
    scope_id: { type: "UUID", value: scopeId },
    // One row past the window answers "are there more combinations than
    // `limit`?" without a second counting scan of a table that dedups lazily.
    limit: { type: "UInt16", value: String(limit + 1) },
  };
  const predicates = filters.map((filter, index) => {
    if (filter.values.length === 0) throw validationError({ filter: ["must carry at least one value per path"] });
    parameters[`f${index}p`] = { type: "String", value: filter.path };
    const placeholders = filter.values.map((value, position) => {
      parameters[`f${index}v${position}`] = { type: "String", value };
      return `{f${index}v${position}:String}`;
    });
    return `latest_key_values[{f${index}p:String}] IN (${placeholders.join(", ")})`;
  });
  if (options.after) {
    if (!ISO_UTC.test(options.after.lastSeenAt) || !Number.isFinite(Date.parse(options.after.lastSeenAt))) {
      throw validationError({ cursor: ["contains an invalid sample timestamp"] });
    }
    validateCatalogKeyHash(options.after.keyHash, "cursor");
    parameters.cursor_time = { type: "DateTime64(3, 'UTC')", value: options.after.lastSeenAt };
    parameters.cursor_hash = { type: "UInt128", value: options.after.keyHash };
    predicates.push(
      "(last_seen_at < {cursor_time:DateTime64(3, 'UTC')} OR (last_seen_at = {cursor_time:DateTime64(3, 'UTC')} AND key_hash < {cursor_hash:UInt128}))",
    );
  }
  const having = predicates.length ? `\n  HAVING ${predicates.join("\n    AND ")}` : "";

  const text = await executeClickHouseQueryUsing(fetcher, clickhouse, `SELECT
  toString(key_hash) AS key_hash_text,
  latest_key_values AS key_values,
  concat(replaceOne(toString(last_seen_at), ' ', 'T'), 'Z') AS last_seen_at_text,
  concat(replaceOne(toString(latest_expires_at), ' ', 'T'), 'Z') AS expires_at_text,
  toString(latest_payload_bytes) AS payload_bytes_text
FROM (
  SELECT
    key_hash,
    max(sampled_at) AS last_seen_at,
    argMax(key_values, sampled_at) AS latest_key_values,
    argMax(expires_at, sampled_at) AS latest_expires_at,
    argMax(length(payload), sampled_at) AS latest_payload_bytes
  FROM event_key_samples
  WHERE tenant_id = {tenant:String} AND sample_scope_kind = {kind:String}
    AND sample_scope_id = {scope_id:UUID}
    AND expires_at > now64(3)
  GROUP BY key_hash${having}
  ORDER BY last_seen_at DESC, key_hash DESC
  LIMIT {limit:UInt16}
)
FORMAT JSONEachRow`, parameters, CATALOG_PAGE_READ_BYTES);

  const rows = text.trim() ? text.trimEnd().split("\n").map((line) => JSON.parse(line) as CatalogRow) : [];
  const entries: CatalogEntry[] = rows.slice(0, limit).map((row) => ({
    keyHash: row.key_hash_text,
    keyValues: row.key_values,
    lastSeenAt: row.last_seen_at_text,
    expiresAt: row.expires_at_text,
    payloadBytes: wholeCount(row.payload_bytes_text, "payload size"),
  }));
  return { entries, facets: facetsFrom(entries), limit, truncated: rows.length > limit };
}

function validateCatalogKeyHash(value: unknown, field = "keyHash"): asserts value is string {
  if (typeof value !== "string" || !U128_DECIMAL.test(value) || BigInt(value) > U128_MAX) {
    throw validationError({
      [field]: ["must be an unsigned 128-bit integer in canonical decimal form"],
    });
  }
}

/**
 * The newest retained payload for one combination. `toUInt128` WRAPS silently
 * on overflow rather than failing — `toUInt128('4' + 38 zeros)` returns a
 * different, valid-looking hash — so the decimal string is range-checked here
 * before it can reach SQL and quietly address someone else's combination.
 */
export async function queryCatalogPayloadUsing(
  fetcher: ClickHouseFetcher,
  clickhouse: ClickHouseConnection,
  kind: CatalogScopeKind,
  scopeId: string,
  keyHash: string,
  tenantId: string,
): Promise<CatalogPayload | { oversized: { keyHash: string; encodedBytes: number } }> {
  validateCatalogScopeId(scopeId);
  validateCatalogKeyHash(keyHash);

  const text = await executeClickHouseQueryUsing(fetcher, clickhouse, `SELECT
  toString(key_hash) AS key_hash_text,
  latest_key_values AS key_values,
  concat(replaceOne(toString(last_seen_at), ' ', 'T'), 'Z') AS sampled_at_text,
  concat(replaceOne(toString(latest_expires_at), ' ', 'T'), 'Z') AS expires_at_text,
  toString(latest_encoded_bytes) AS encoded_bytes_text,
  if(latest_encoded_bytes <= {max_encoded:UInt32}, latest_payload_base64, '') AS payload_base64
FROM (
  SELECT
    key_hash,
    max(sampled_at) AS last_seen_at,
    argMax(key_values, sampled_at) AS latest_key_values,
    argMax(expires_at, sampled_at) AS latest_expires_at,
    argMax(base64Encode(payload), sampled_at) AS latest_payload_base64,
    argMax(length(base64Encode(payload)), sampled_at) AS latest_encoded_bytes
  FROM event_key_samples
  WHERE tenant_id = {tenant:String} AND sample_scope_kind = {kind:String}
    AND sample_scope_id = {scope_id:UUID}
    AND key_hash = toUInt128({key_hash:String})
    AND expires_at > now64(3)
  GROUP BY key_hash
  LIMIT 1
)
FORMAT JSONEachRow`, {
    tenant: { type: "String", value: tenantId },
    kind: { type: "String", value: kind },
    scope_id: { type: "UUID", value: scopeId },
    key_hash: { type: "String", value: keyHash },
    max_encoded: { type: "UInt32", value: String(MAX_PAYLOAD_RESPONSE_BYTES) },
  }, MAX_PAYLOAD_RESPONSE_BYTES + PAYLOAD_ENVELOPE_READ_BYTES);

  const line = text.trim();
  if (!line) throw notFound("catalog entry");
  const row = JSON.parse(line) as PayloadRow;
  const encodedBytes = wholeCount(row.encoded_bytes_text, "payload size");
  // ClickHouse withholds the payload above the bound so an unservable row never
  // has to cross the wire to be refused.
  if (encodedBytes > MAX_PAYLOAD_RESPONSE_BYTES) {
    return { oversized: { keyHash: row.key_hash_text, encodedBytes } };
  }
  const payload: CatalogPayload = {
    keyHash: row.key_hash_text,
    keyValues: row.key_values,
    sampledAt: row.sampled_at_text,
    expiresAt: row.expires_at_text,
    payloadBase64: row.payload_base64,
  };
  if (Buffer.byteLength(JSON.stringify(payload)) > MAX_PAYLOAD_RESPONSE_BYTES) {
    return { oversized: { keyHash: row.key_hash_text, encodedBytes } };
  }
  return payload;
}

export async function queryCatalog(
  kind: CatalogScopeKind,
  scopeId: string,
  options?: {
    limit?: number;
    filters?: readonly CatalogFilter[];
    after?: { lastSeenAt: string; keyHash: string };
  },
): Promise<CatalogPage> {
  return queryCatalogUsing(fetch, await resolveStorageConnection(), kind, scopeId, options, currentTenantId());
}

export async function queryCatalogPayload(kind: CatalogScopeKind, scopeId: string, keyHash: string) {
  return queryCatalogPayloadUsing(fetch, await resolveStorageConnection(), kind, scopeId, keyHash, currentTenantId());
}
