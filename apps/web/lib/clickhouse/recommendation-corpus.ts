import "server-only";

import {
  clickHouseConnectionFromEnvironment,
  executeClickHouseQueryUsing,
  type ClickHouseConnection,
  type ClickHouseFetcher,
} from "./client";
import { parseExactJson } from "../recommendations/exact-json";
import { extractShape, hashSampleShapes, hashShapeEntries } from "../recommendations/shape";
import type { RecommendationContext, RecommendationSample } from "../recommendations/types";

export const MAX_AI_SAMPLES = 20;
export const MAX_AI_CONTEXT_BYTES = 256 * 1024;
const MAX_CANDIDATES = 32;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Row = { sampled_at_text: string; sample_id_text: string; payload_base64: string; available_count: string };


export async function queryRecommendationCorpusUsing(
  fetcher: ClickHouseFetcher,
  clickhouse: ClickHouseConnection,
  kind: "descriptor" | "unmatched",
  sampleScopeId: string,
  scopeKey: string,
): Promise<RecommendationContext> {
  if (!UUID.test(sampleScopeId)) throw new Error("Invalid recommendation sample scope UUID");
  // `event_key_samples` already holds one row per key combination, so the
  // candidate window is the newest combinations rather than the newest samples.
  // Duplicates before a merge are resolved with `argMax`, never `FINAL`.
  const text = await executeClickHouseQueryUsing(fetcher, clickhouse, `SELECT
  concat(replaceOne(toString(last_seen_at), ' ', 'T'), 'Z') AS sampled_at_text,
  toString(latest_sample_id) AS sample_id_text,
  latest_payload_base64 AS payload_base64,
  toString(count() OVER ()) AS available_count
FROM (
  SELECT
    key_hash,
    max(sampled_at) AS last_seen_at,
    argMax(sample_id, sampled_at) AS latest_sample_id,
    argMax(base64Encode(payload), sampled_at) AS latest_payload_base64,
    argMax(length(payload), sampled_at) AS latest_payload_bytes
  FROM event_key_samples
  WHERE sample_scope_kind = {kind:String}
    AND sample_scope_id = {scope_id:UUID}
    AND sampled_at >= now64(3) - INTERVAL 24 HOUR
    AND expires_at > now64(3)
  GROUP BY key_hash
  HAVING latest_payload_bytes <= {max_payload:UInt32}
  ORDER BY last_seen_at DESC, key_hash DESC
  LIMIT {candidate_limit:UInt16}
)
FORMAT JSONEachRow`, {
    kind: { type: "String", value: kind },
    scope_id: { type: "UUID", value: sampleScopeId },
    max_payload: { type: "UInt32", value: String(MAX_AI_CONTEXT_BYTES) },
    candidate_limit: { type: "UInt16", value: String(MAX_CANDIDATES) },
  }, 12 * 1024 * 1024);

  const rows = text.trim() ? text.trimEnd().split("\n").map((line) => JSON.parse(line) as Row) : [];
  const candidates: RecommendationSample[] = [];
  for (const row of rows) {
    try {
      const payloadText = Buffer.from(row.payload_base64, "base64").toString("utf8");
      const value = parseExactJson(payloadText);
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      candidates.push({
        sampleId: row.sample_id_text,
        sampledAt: row.sampled_at_text,
        payloadText,
        value: value as Record<string, unknown>,
        shapeHash: hashShapeEntries(extractShape(value)),
      });
    } catch {
      // Stored samples should be valid JSON. A corrupt row is unusable evidence, not a payload-bearing error.
    }
  }

  // Rows already arrive newest-first and represent distinct key combinations.
  // Preserve that ordering: shape promotion belonged to the old time-series
  // sample table, where repeated hot shapes crowded out useful evidence. Doing
  // it here would demote a newer combination merely because its payload has the
  // same shape as another combination.
  const selected: RecommendationSample[] = [];
  let bytes = 0;
  for (const sample of candidates) {
    if (selected.length >= MAX_AI_SAMPLES) break;
    const size = Buffer.byteLength(sample.payloadText);
    if (bytes + size > MAX_AI_CONTEXT_BYTES) continue;
    selected.push(sample);
    bytes += size;
  }

  return {
    scopeKey,
    samples: selected,
    availableCount: Number(rows[0]?.available_count ?? 0),
    shapeHash: hashSampleShapes(selected.map((sample) => sample.value)),
  };
}

export function queryRecommendationCorpus(kind: "descriptor" | "unmatched", sampleScopeId: string, scopeKey: string) {
  return queryRecommendationCorpusUsing(fetch, clickHouseConnectionFromEnvironment(), kind, sampleScopeId, scopeKey);
}
