export type SeriesRanking = {
  direction: "top" | "bottom";
  limit: number;
  by: "range" | "peak" | "latest";
  /** Required for percentile functions; chooses one of their requested levels. */
  percentile?: number;
};

/** Trusted SQL fragments only. Both inputs are unbounded, finalized SELECTs.
 * Select group membership before sampling/response limits, preserving every
 * requested measurement of each selected group. CTEs are not materialized.
 */
export function rankingSql(input: string, scores: string, ranking: SeriesRanking, columns: {
  labels: string; identity?: string; value: string;
}): string {
  if (!Number.isSafeInteger(ranking.limit) || ranking.limit < 1 || ranking.limit > 1000) throw new Error("Invalid ranking limit");
  const labels = `arraySort(arrayZip(mapKeys(${columns.labels}), mapValues(${columns.labels})))`;
  const identity = columns.identity ?? "''";
  const key = `tuple(${labels}, ${identity})`;
  const score = ranking.by === "peak" ? `max(${columns.value})`
    : ranking.by === "latest" ? `argMax(${columns.value}, bucket)` : `any(${columns.value})`;
  return `WITH ranking_source AS (${input}), ranking_scores AS (${scores})
SELECT * FROM ranking_source
WHERE ${key} IN (
  SELECT ${key} AS ranking_key FROM ranking_scores
  WHERE isFinite(${columns.value})
  GROUP BY ranking_key
  ORDER BY ${score} ${ranking.direction === "top" ? "DESC" : "ASC"}, ranking_key ASC
  LIMIT ${ranking.limit}
)`;
}
