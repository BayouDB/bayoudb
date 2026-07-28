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
  const text = await executeClickHouseQueryUsing(fetcher, clickhouse, `SELECT
  concat(replaceOne(toString(sampled_at), ' ', 'T'), 'Z') AS sampled_at_text,
  toString(sample_id) AS sample_id_text,
  base64Encode(payload) AS payload_base64,
  toString(count() OVER ()) AS available_count
FROM event_samples
WHERE sample_scope_kind = {kind:String}
  AND sample_scope_id = {scope_id:UUID}
  AND sampled_at >= now64(3) - INTERVAL 24 HOUR
  AND expires_at > now64(3)
  AND length(payload) <= {max_payload:UInt32}
ORDER BY sampled_at DESC, sample_id DESC
LIMIT {candidate_limit:UInt16}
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

  const selected: RecommendationSample[] = [];
  const seenShapes = new Set<string>();
  let bytes = 0;
  const add = (sample: RecommendationSample) => {
    if (selected.includes(sample) || selected.length >= MAX_AI_SAMPLES) return;
    const size = Buffer.byteLength(sample.payloadText);
    if (bytes + size > MAX_AI_CONTEXT_BYTES) return;
    selected.push(sample);
    bytes += size;
  };
  for (const sample of candidates) {
    if (!seenShapes.has(sample.shapeHash)) {
      seenShapes.add(sample.shapeHash);
      add(sample);
    }
  }
  for (const sample of candidates) add(sample);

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
