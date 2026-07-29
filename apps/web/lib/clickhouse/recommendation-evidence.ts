import "server-only";

import {
  clickHouseConnectionFromEnvironment,
  executeClickHouseQueryUsing,
  type ClickHouseConnection,
  type ClickHouseFetcher,
} from "./client";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_EVIDENCE_IDS = 1_000;

/** Returns evidence IDs that still identify a current, non-expired catalog entry. */
export async function queryAvailableRecommendationEvidenceUsing(
  fetcher: ClickHouseFetcher,
  connection: ClickHouseConnection,
  evidenceIds: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(evidenceIds)].slice(0, MAX_EVIDENCE_IDS);
  if (unique.some((id) => !UUID.test(id))) throw new Error("Invalid recommendation evidence UUID");
  if (unique.length === 0) return new Set();
  const text = await executeClickHouseQueryUsing(fetcher, connection, `SELECT toString(latest_sample_id) AS sample_id_text
FROM (
  SELECT
    sample_scope_kind,
    sample_scope_id,
    key_hash,
    argMax(sample_id, sampled_at) AS latest_sample_id,
    argMax(expires_at, sampled_at) AS latest_expires_at,
    max(sampled_at) AS last_seen_at
  FROM event_key_samples
  GROUP BY sample_scope_kind, sample_scope_id, key_hash
  HAVING latest_expires_at > now64(3)
    AND has({evidence_ids:Array(UUID)}, latest_sample_id)
)
ORDER BY last_seen_at DESC, latest_sample_id DESC
LIMIT {limit:UInt16}
FORMAT TabSeparatedRaw`, {
    evidence_ids: { type: "Array(UUID)", value: `[${unique.map((id) => `'${id}'`).join(",")}]` },
    limit: { type: "UInt16", value: String(unique.length) },
  }, 64 * 1024);
  return new Set(text.trim() ? text.trimEnd().split("\n") : []);
}

export function queryAvailableRecommendationEvidence(evidenceIds: readonly string[]) {
  return queryAvailableRecommendationEvidenceUsing(fetch, clickHouseConnectionFromEnvironment(), evidenceIds);
}
