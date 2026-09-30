import { currentTenantId } from "@/lib/db/client";
import "server-only";

import { resolveStorageConnection } from "../storage/store";

import {
  executeClickHouseQueryUsing,
  type ClickHouseConnection,
  type ClickHouseFetcher,
} from "./client";

export type { ClickHouseConnection } from "./client";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type DefinitionActivity = {
  hasRows: boolean;
  rowCount: number;
  latestBucket: string | null;
};

type ActivityRow = { row_count: string; latest_bucket: string | null };

export function assertMetricUuid(metricId: string): void {
  if (!UUID_PATTERN.test(metricId)) throw new Error("Invalid metric UUID");
}

export async function queryDefinitionActivityUsing(
  fetcher: ClickHouseFetcher,
  connection: ClickHouseConnection,
  metricId: string,
  tenantId: string,
): Promise<DefinitionActivity> {
  assertMetricUuid(metricId);
  const text = await executeClickHouseQueryUsing(fetcher, connection, `SELECT
  toString(count()) AS row_count,
  if(count() = 0, NULL, formatDateTime(max(bucket_ts), '%FT%TZ', 'UTC')) AS latest_bucket
FROM metrics
WHERE tenant_id = {tenant:String} AND metric_id = {metric_id:UUID}
FORMAT JSONEachRow`, { tenant: { type: "String", value: tenantId }, metric_id: { type: "UUID", value: metricId } }, 8 * 1024);
  const row = JSON.parse(text.trim()) as ActivityRow;
  const rowCount = Number(row.row_count);
  if (!Number.isSafeInteger(rowCount) || rowCount < 0) throw new Error("ClickHouse returned an invalid activity row count");
  return { hasRows: rowCount > 0, rowCount, latestBucket: row.latest_bucket };
}

export async function queryDefinitionActivity(metricId: string): Promise<DefinitionActivity> {
  return queryDefinitionActivityUsing(fetch, await resolveStorageConnection(), metricId, currentTenantId());
}
