import "server-only";
import { currentTenantId } from "@/lib/db/client";
import { executeClickHouseQueryUsing, type ClickHouseConnection, type ClickHouseFetcher } from "./client";
import { resolveStorageConnection } from "../storage/store";
import { assertMetricUuid } from "./activity";
import { OVERVIEW_WINDOWS, type OverviewWindow, type IngestCounters, type MetricSummary } from "./overview-types";

export const EMPTY_COUNTERS: IngestCounters = {
  received: 0, accepted: 0, rejected: 0, unmatched: 0, evaluated: 0,
  filterSkipped: 0, filterFailed: 0, extractionFailed: 0, valueMissed: 0, emitted: 0,
};
export const EMPTY_SUMMARY: MetricSummary = { ...EMPTY_COUNTERS, observations: 0, series: 0, lastSeen: null };
const NIL = "00000000-0000-0000-0000-000000000000";
const counters = {
  received: "received", accepted: "accepted", rejected: "rejected", unmatched: "unmatched",
  evaluated: "evaluated", filterSkipped: "filter_skipped", filterFailed: "filter_failed",
  extractionFailed: "extraction_failed", valueMissed: "value_missed", emitted: "emitted",
} as const;
function count(value: unknown): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("Invalid overview count");
  return n;
}
function timeWindow(window: OverviewWindow, now: Date) {
  const to = new Date(Math.floor(now.getTime() / 60_000) * 60_000 + 60_000);
  const from = new Date(to.getTime() - OVERVIEW_WINDOWS[window] * 1000);
  return { window, from: from.toISOString(), to: to.toISOString() };
}
export async function queryOverviewUsing(
  fetcher: ClickHouseFetcher, connection: ClickHouseConnection, tenant: string,
  metricIds: string[], includeTraffic: boolean, window: OverviewWindow, now = new Date(),
) {
  metricIds.forEach(assertMetricUuid);
  if (metricIds.length > 1000) throw new Error("Overview metric limit exceeded");
  const range = timeWindow(window, now);
  const ids = [...new Set([...metricIds, ...(includeTraffic ? [NIL] : [])])];
  const summaries = new Map(metricIds.map(id => [id, { ...EMPTY_SUMMARY }]));
  if (!ids.length) return { ...range, traffic: null, summaries };
  const parameters = {
    tenant: { type: "String", value: tenant },
    ids: { type: "Array(UUID)", value: `[${ids.map(id => `'${id}'`).join(",")}]` },
    start: { type: "UInt32", value: String(Date.parse(range.from) / 1000) },
    end: { type: "UInt32", value: String(Date.parse(range.to) / 1000) },
  };
  const where = `WHERE tenant_id = {tenant:String} AND metric_id IN {ids:Array(UUID)}
    AND minute >= toDateTime({start:UInt32}, 'UTC') AND minute < toDateTime({end:UInt32}, 'UTC')`;
  const limits = "LIMIT 1001 SETTINGS max_rows_to_read = 10000000, timeout_before_checking_execution_speed = 0 FORMAT JSONEachRow";
  const [ingest, stored] = await Promise.all([
    executeClickHouseQueryUsing(fetcher, connection, `SELECT toString(metric_id) AS metricId,
      ${Object.entries(counters).map(([key, column]) => `toString(sum(${column})) AS ${key}`).join(",\n")}
      FROM ingest_summary ${where} GROUP BY metric_id ${limits}`, parameters),
    metricIds.length ? executeClickHouseQueryUsing(fetcher, connection, `SELECT toString(metric_id) AS metricId,
      toString(countMerge(observations)) AS observations,
      toString(uniqCombined64Merge(14)(series)) AS series,
      formatDateTime(max(last_seen), '%FT%TZ', 'UTC') AS lastSeen
      FROM metric_summary ${where} GROUP BY metric_id ${limits}`, parameters) : "",
  ]);
  let traffic: IngestCounters | null = includeTraffic ? { ...EMPTY_COUNTERS } : null;
  for (const line of ingest.trim().split("\n").filter(Boolean)) {
    const row = JSON.parse(line);
    const parsed = Object.fromEntries(Object.keys(counters).map(key => [key, count(row[key])])) as IngestCounters;
    if (row.metricId === NIL && includeTraffic) traffic = parsed;
    else if (summaries.has(row.metricId)) Object.assign(summaries.get(row.metricId)!, parsed);
  }
  for (const line of stored.trim().split("\n").filter(Boolean)) {
    const row = JSON.parse(line);
    if (summaries.has(row.metricId)) Object.assign(summaries.get(row.metricId)!, {
      observations: count(row.observations), series: count(row.series), lastSeen: row.lastSeen,
    });
  }
  return { ...range, traffic, summaries };
}
export async function queryOverview(metricIds: string[], includeTraffic: boolean, window: OverviewWindow) {
  if (!metricIds.length && !includeTraffic) {
    return { ...timeWindow(window, new Date()), traffic: null, summaries: new Map<string, MetricSummary>() };
  }
  return queryOverviewUsing(fetch, await resolveStorageConnection(), currentTenantId(), metricIds, includeTraffic, window);
}
