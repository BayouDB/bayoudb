import "server-only";

import { validationError } from "../errors/application-error";
import type { ClickHouseConnection } from "./activity";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DEFAULT_SAMPLE_LIMIT = 20;
export const MAX_SAMPLE_LIMIT = 100;
export const MAX_SAMPLE_RESPONSE_BYTES = 2 * 1024 * 1024;

type SampleKind = "descriptor" | "unmatched";
type FetchSamples = (input: URL | RequestInfo, init?: RequestInit) => Promise<Response>;
type SampleRow = {
  sampled_at: string;
  sample_id: string;
  payload_base64: string;
  expires_at: string;
  candidate_count?: string;
};
export type SampleItem = {
  sampledAt: string;
  sampleId: string;
  /** Base64 bounds JSON expansion; authorized clients decode it locally. */
  payloadBase64: string;
  expiresAt: string;
};
export type SamplePage = {
  samples: SampleItem[];
  nextCursor: string | null;
  oversizedSample: { sampledAt: string; sampleId: string; encodedBytes: number } | null;
};

type Cursor = { sampledAt: string; sampleId: string };

function connection(): ClickHouseConnection {
  return {
    url: process.env.CLICKHOUSE_URL ?? "http://127.0.0.1:8123",
    database: process.env.CLICKHOUSE_DB ?? "bayoudb",
    username: process.env.CLICKHOUSE_USER ?? "bayoudb",
    password: process.env.CLICKHOUSE_PASSWORD ?? "bayoudb_dev_password",
  };
}

function decodeCursor(value: string | null): Cursor | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Cursor;
    if (!parsed || typeof parsed.sampledAt !== "string" || !UUID.test(parsed.sampleId) || Number.isNaN(Date.parse(parsed.sampledAt))) throw new Error();
    return parsed;
  } catch {
    throw validationError({ cursor: ["must be a valid sample cursor"] });
  }
}

function encodeCursor(row: SampleRow): string {
  return Buffer.from(JSON.stringify({ sampledAt: row.sampled_at, sampleId: row.sample_id })).toString("base64url");
}

function serializedBytes(page: SamplePage): number {
  return Buffer.byteLength(JSON.stringify(page));
}

export async function querySamplesUsing(
  fetcher: FetchSamples,
  clickhouse: ClickHouseConnection,
  kind: SampleKind,
  scopeId: string,
  requestedLimit?: number,
  cursorValue?: string | null,
): Promise<SamplePage> {
  if (!UUID.test(scopeId)) throw new Error("Invalid sample scope UUID");
  const limit = requestedLimit ?? DEFAULT_SAMPLE_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SAMPLE_LIMIT) {
    throw validationError({ limit: ["must be a whole number from 1 through 100"] });
  }
  const cursor = decodeCursor(cursorValue ?? null);
  const endpoint = new URL(clickhouse.url);
  endpoint.searchParams.set("database", clickhouse.database);
  endpoint.searchParams.set("param_kind", kind);
  endpoint.searchParams.set("param_scope_id", scopeId);
  endpoint.searchParams.set("param_limit", String(limit + 1));
  if (cursor) {
    endpoint.searchParams.set("param_cursor_at", cursor.sampledAt.replace("T", " ").replace(/Z$/, ""));
    endpoint.searchParams.set("param_cursor_id", cursor.sampleId);
  }
  const cursorWhere = cursor
    ? "AND (sampled_at, sample_id) < ({cursor_at:DateTime64(3, 'UTC')}, {cursor_id:UUID})"
    : "";
  const response = await fetcher(endpoint, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${clickhouse.username}:${clickhouse.password}`).toString("base64")}`,
      "content-type": "text/plain; charset=utf-8",
    },
    body: `SELECT sampled_at, sample_id, payload_base64, expires_at, toString(candidate_count) AS candidate_count
FROM (
  SELECT *,
    sum(length(payload_base64) + 512) OVER (ORDER BY sampled_at_raw DESC, sample_id_raw DESC) AS running_bytes,
    row_number() OVER (ORDER BY sampled_at_raw DESC, sample_id_raw DESC) AS row_number,
    count() OVER () AS candidate_count
  FROM (
    SELECT concat(replaceOne(toString(sampled_at), ' ', 'T'), 'Z') AS sampled_at,
      toString(sample_id) AS sample_id, base64Encode(payload) AS payload_base64,
      concat(replaceOne(toString(expires_at), ' ', 'T'), 'Z') AS expires_at,
      sampled_at AS sampled_at_raw, sample_id AS sample_id_raw
    FROM event_samples
    WHERE sample_scope_kind = {kind:String} AND sample_scope_id = {scope_id:UUID}
    ${cursorWhere}
    ORDER BY sampled_at DESC, sample_id DESC
    LIMIT {limit:UInt16}
  )
)
WHERE running_bytes <= ${MAX_SAMPLE_RESPONSE_BYTES} OR row_number = 1
ORDER BY sampled_at_raw DESC, sample_id_raw DESC
FORMAT JSONEachRow`,
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`ClickHouse sample query failed (${response.status})`);
  const text = await response.text();
  const rows = text.trim() ? text.trimEnd().split("\n").map((line) => JSON.parse(line) as SampleRow) : [];
  const candidateCount = Number(rows[0]?.candidate_count ?? rows.length);
  const samples: SampleItem[] = [];
  let lastIncluded: SampleRow | undefined;

  for (const row of rows.slice(0, limit)) {
    const item = {
      sampledAt: row.sampled_at,
      sampleId: row.sample_id,
      payloadBase64: row.payload_base64,
      expiresAt: row.expires_at,
    };
    const proposed = [...samples, item];
    const hasMore = candidateCount > proposed.length;
    const page: SamplePage = {
      samples: proposed,
      nextCursor: hasMore ? encodeCursor(row) : null,
      oversizedSample: null,
    };
    if (serializedBytes(page) > MAX_SAMPLE_RESPONSE_BYTES) {
      if (samples.length === 0) {
        return {
          samples: [],
          nextCursor: null,
          oversizedSample: {
            sampledAt: row.sampled_at,
            sampleId: row.sample_id,
            encodedBytes: serializedBytes(page),
          },
        };
      }
      break;
    }
    samples.push(item);
    lastIncluded = row;
  }

  const hasMore = candidateCount > samples.length;
  const page: SamplePage = {
    samples,
    nextCursor: hasMore && lastIncluded ? encodeCursor(lastIncluded) : null,
    oversizedSample: null,
  };
  if (serializedBytes(page) > MAX_SAMPLE_RESPONSE_BYTES) {
    throw new Error("Sample response bound calculation failed");
  }
  return page;
}

export function querySamples(kind: SampleKind, scopeId: string, limit?: number, cursor?: string | null) {
  return querySamplesUsing(fetch, connection(), kind, scopeId, limit, cursor);
}
