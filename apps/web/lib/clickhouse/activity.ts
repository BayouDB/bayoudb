import "server-only";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type DefinitionActivity = {
  hasRows: boolean;
  rowCount: number;
  latestBucket: string | null;
};

export type ClickHouseConnection = {
  url: string;
  database: string;
  username: string;
  password: string;
};

type FetchActivity = (input: URL, init?: RequestInit) => Promise<Response>;

type ActivityRow = {
  row_count: string;
  latest_bucket: string | null;
};

function connectionFromEnvironment(): ClickHouseConnection {
  return {
    url: process.env.CLICKHOUSE_URL ?? "http://127.0.0.1:8123",
    database: process.env.CLICKHOUSE_DB ?? "bayoudb",
    username: process.env.CLICKHOUSE_USER ?? "bayoudb",
    password: process.env.CLICKHOUSE_PASSWORD ?? "bayoudb_dev_password",
  };
}

export function assertMetricUuid(metricId: string): void {
  if (!UUID_PATTERN.test(metricId)) throw new Error("Invalid metric UUID");
}

export async function queryDefinitionActivityUsing(
  fetcher: FetchActivity,
  connection: ClickHouseConnection,
  metricId: string,
): Promise<DefinitionActivity> {
  assertMetricUuid(metricId);
  const endpoint = new URL(connection.url);
  endpoint.searchParams.set("database", connection.database);
  endpoint.searchParams.set("param_metric_id", metricId);

  const response = await fetcher(endpoint, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${connection.username}:${connection.password}`).toString("base64")}`,
      "content-type": "text/plain; charset=utf-8",
    },
    body: `SELECT
  toString(count()) AS row_count,
  if(count() = 0, NULL, formatDateTime(max(bucket_ts), '%FT%TZ', 'UTC')) AS latest_bucket
FROM metrics
WHERE metric_id = {metric_id:UUID}
FORMAT JSONEachRow`,
    cache: "no-store",
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 512);
    throw new Error(`ClickHouse activity query failed (${response.status}): ${detail}`);
  }

  const row = JSON.parse((await response.text()).trim()) as ActivityRow;
  const rowCount = Number(row.row_count);
  if (!Number.isSafeInteger(rowCount) || rowCount < 0) {
    throw new Error("ClickHouse returned an invalid activity row count");
  }
  return { hasRows: rowCount > 0, rowCount, latestBucket: row.latest_bucket };
}

export function queryDefinitionActivity(metricId: string): Promise<DefinitionActivity> {
  return queryDefinitionActivityUsing(fetch, connectionFromEnvironment(), metricId);
}
