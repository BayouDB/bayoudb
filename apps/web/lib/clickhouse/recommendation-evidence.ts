import "server-only";

import {
  clickHouseConnectionFromEnvironment,
  executeClickHouseQueryUsing,
  type ClickHouseConnection,
  type ClickHouseFetcher,
} from "./client";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_EVIDENCE_IDS = 1_000;

/** Returns non-expired evidence IDs that are still physically available. */
export async function queryAvailableRecommendationEvidenceUsing(
  fetcher: ClickHouseFetcher,
  connection: ClickHouseConnection,
  evidenceIds: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(evidenceIds)].slice(0, MAX_EVIDENCE_IDS);
  if (unique.some((id) => !UUID.test(id))) throw new Error("Invalid recommendation evidence UUID");
  if (unique.length === 0) return new Set();
  const text = await executeClickHouseQueryUsing(fetcher, connection, `SELECT toString(sample_id) AS sample_id_text
FROM event_samples
WHERE expires_at > now64(3)
  AND has({evidence_ids:Array(UUID)}, sample_id)
ORDER BY sampled_at DESC, sample_id DESC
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
