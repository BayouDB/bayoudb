import postgres from "postgres";
import { instant, timestamp } from "../lib/grpc/time";
import { expect, test } from "bun:test";
import { service as healthService } from "grpc-health-check";
import * as grpc from "@grpc/grpc-js";
import * as p from "../lib/grpc/generated/query";
import { FullStackFixture } from "./full-stack-fixture";

async function collect<T>(rows: grpc.ClientReadableStream<T>) {
  const items: T[] = [];
  for await (const item of rows) items.push(item);
  return items;
}

test("query gRPC matches REST, scopes keys and revokes on the next call", async () => {
  const fixture = await FullStackFixture.start();
  const address = await fixture.startQueryGrpc(true).catch(async (error) => {
    await fixture.stop();
    throw error;
  });
  const creds = grpc.credentials.createInsecure();
  const catalog = new p.CatalogServiceClient(address, creds);
  const service = new p.QueryServiceClient(address, creds);
  const grafana = new p.GrafanaServiceClient(address, creds);
  try {
    const cookie = await fixture.login();
    const namespaceId = await fixture.defaultNamespaceId(cookie);
    const { key, id } = await fixture.mutate<{ key: string; id: string }>(
      cookie,
      "/api/control/query-keys",
      { name: "grpc" },
    );
    const md = new grpc.Metadata();
    md.set("authorization", "Bearer " + key);
    await expect(
      collect(service.query(p.QueryRequest.create())),
    ).rejects.toMatchObject({ code: grpc.status.UNAUTHENTICATED });
    const namespaces = await collect(catalog.listNamespaces({}, md));
    await fixture.waitForQueryLog('"code":0,');
    expect(fixture.queryLogContains(key)).toBe(false);
    expect(namespaces.find((n) => n.isDefault)?.id).toBe(namespaceId);
    async function checkLock(
      table: string,
      lookupCall: () => grpc.ClientReadableStream<unknown>,
    ) {
      const locks = postgres(fixture.postgresUrl, { max: 2 });
      try {
        await locks.begin(async (tx) => {
          await tx`LOCK TABLE ${tx(table)} IN ACCESS EXCLUSIVE MODE`;
          const lookup = lookupCall();
          const result = collect(lookup).catch(
            (e: grpc.ServiceError) => e.code,
          );
          for (let i = 0; i < 100; i++) {
            const waiting =
              await locks`select pid from pg_stat_activity where datname=current_database() and application_name like 'bayou-query-%' and wait_event_type='Lock'`;
            if (waiting.length) break;
            if (i === 99) throw new Error("metadata did not wait on test lock");
            await Bun.sleep(20);
          }
          lookup.cancel();
          expect(await result).toBe(grpc.status.CANCELLED);
          for (let i = 0; i < 100; i++) {
            const waiting =
              await locks`select pid from pg_stat_activity where datname=current_database() and application_name like 'bayou-query-%' and wait_event_type='Lock'`;
            if (!waiting.length) break;
            if (i === 99)
              throw new Error("cancelled statement still holds capacity");
            await Bun.sleep(20);
          }
          if (table === "query_api_keys") return;
          const scopes = await collect(
            catalog.listNamespaces({}, md, { deadline: Date.now() + 2000 }),
          );
          expect(scopes.some((n) => n.id === namespaceId)).toBe(true);
        });
      } finally {
        await locks.end();
      }
    }
    await checkLock("metric_definitions", () =>
      catalog.listDefinitions({ namespaceId }, md, {
        deadline: Date.now() + 8000,
      }),
    );
    await checkLock("query_api_keys", () =>
      catalog.listNamespaces({}, md, { deadline: Date.now() + 8000 }),
    );
    const blocking = postgres(fixture.postgresUrl, { max: 1 });
    try {
      await blocking.begin(async (tx) => {
        await tx`LOCK TABLE namespaces IN ACCESS EXCLUSIVE MODE`;
        await expect(
          collect(
            catalog.listNamespaces({}, md, { deadline: Date.now() + 30000 }),
          ),
        ).rejects.toMatchObject({
          code: grpc.status.UNAVAILABLE,
          details: "upstream",
        });
      });
    } finally {
      await blocking.end();
    }
    const descriptor = await fixture.mutate<{
      value: { descriptorId: string };
    }>(cookie, "/api/control/descriptors", {
      name: "grpc",
      selectors: [
        { path: "fixture", expected: { type: "boolean", value: true } },
      ],
      timestampSource: { kind: "wallClock" },
    });
    const draft = {
      namespaceId,
      name: "durations",
      enabled: true,
      descriptors: [{ descriptorId: descriptor.value.descriptorId }],
      valueExpression: "value",
      filterExpression: null,
      valueType: "numeric",
      rowSource: { kind: "event" },
      granularitySeconds: 30,
      labels: [{ name: "region", path: "region", source: "event" }],
      timestampSource: { kind: "wallClock" },
    };
    const {
      value: { definitionId, metricId, revision },
    } = await fixture.mutate<{
      value: { definitionId: string; metricId: string; revision: number };
    }>(cookie, "/api/control/definitions", draft);

    await fixture.clickhouse(
      `INSERT INTO metrics_ingest (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value)
 SELECT 'default','${metricId}',toDateTime('2026-01-01 00:00:00','UTC')+number*30,toDateTime('2026-01-01 00:00:00','UTC')+number*30,30,1,map('region','eu'),number+0.5 FROM numbers(2100)`,
      fixture.clickhouseDatabase,
    );
    const window = p.Window.create({
      namespaceId,
      start: timestamp(new Date("2026-01-01T00:00:00Z")),
      end: timestamp(new Date("2026-01-02T00:00:00Z")),
    });
    const aggregation: p.Aggregation = {
      function: { $case: "scalar", value: p.Scalar.SUM },
    };
    const req = p.QueryRequest.create({
      window,
      source: { $case: "metric", value: { definitionId, aggregation } },
    });
    await checkLock("storage_connections", () =>
      service.query(req, md, { deadline: Date.now() + 8000 }),
    );
    const stallRequest = (second: string) =>
      p.QueryRequest.create({
        ...req,
        window: {
          ...window,
          start: timestamp(new Date("2026-01-01T00:00:" + second + "Z")),
        },
      });
    const cancelOffset = fixture.queryLogOffset();
    const pending = service.query(stallRequest("01"), md, {
      deadline: Date.now() + 15000,
    });
    const cancelled = collect(pending).catch((e: grpc.ServiceError) => e.code);
    await fixture.waitForQueryLog("test-fetch-start-cancel", cancelOffset);
    pending.cancel();
    expect(await cancelled).toBe(grpc.status.CANCELLED);
    await fixture.waitForQueryLog("test-fetch-abort-cancel", cancelOffset);
    await fixture.waitForQueryLog('"code":1,', cancelOffset);
    const deadlineOffset = fixture.queryLogOffset();
    const timed = md.clone();
    timed.set("grpc-timeout", "2000m");
    await expect(
      collect(service.query(stallRequest("02"), timed)),
    ).rejects.toMatchObject({
      code: grpc.status.DEADLINE_EXCEEDED,
    });
    await fixture.waitForQueryLog("test-fetch-start-deadline", deadlineOffset);
    await fixture.waitForQueryLog("test-fetch-abort-deadline", deadlineOffset);
    await fixture.waitForQueryLog('"code":4,', deadlineOffset);
    const rows = await collect(
      service.query(req, md, { deadline: Date.now() + 10000 }),
    );
    expect(rows.map((r) => r.event?.$case)).toEqual([
      "header",
      "series",
      "chunk",
      "chunk",
      "summary",
    ]);
    const response = await fetch(fixture.controlOrigin + "/api/query/v1", {
      method: "POST",
      headers: {
        authorization: "Bearer " + key,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        namespaceId,
        from: instant(window.start!),
        to: instant(window.end!),
        source: { kind: "metric", definitionId, aggregation: { kind: "sum" } },
      }),
    });
    const rest = (await response.json()) as {
      series: { points: { bucket: string; value: number }[] }[];
    };
    expect(
      rows.flatMap((r) =>
        r.event?.$case === "chunk"
          ? r.event.value.points.map((pt) => ({
              bucket: instant(pt.timestamp!).toISOString(),
              value: pt.value,
            }))
          : [],
      ),
    ).toEqual(rest.series[0]!.points);
    const header = rows[0].event;
    expect(header?.$case === "header" && header.value.bucket?.seconds).toBe(30);
    await expect(
      collect(
        service.query({ ...req, window: { ...window, pointLimit: 10 } }, md),
      ),
    ).rejects.toMatchObject({ code: grpc.status.RESOURCE_EXHAUSTED });
    await expect(
      collect(
        service.query(
          {
            ...req,
            window: {
              ...window,
              namespaceId: "99999999-9999-4999-8999-999999999999",
            },
          },
          md,
        ),
      ),
    ).rejects.toMatchObject({ code: grpc.status.NOT_FOUND });
    await expect(
      collect(service.query({ ...req, groupBy: ["exceeds"] }, md)),
    ).rejects.toMatchObject({ code: grpc.status.INVALID_ARGUMENT });
    await expect(
      collect(
        service.query(
          {
            ...req,
            window: { ...window, start: { ...window.start!, nanos: 500000 } },
          },
          md,
        ),
      ),
    ).rejects.toMatchObject({ code: grpc.status.INVALID_ARGUMENT });
    const oversized = await collect(
      service.query({ ...req, groupBy: ["x".repeat(5000)] }, md),
    ).then(
      () => {
        throw new Error("expected invalid label");
      },
      (err: grpc.ServiceError) => err,
    );
    expect(oversized.code).toBe(grpc.status.INVALID_ARGUMENT);
    expect(
      p.QueryError.decode(
        oversized.metadata.get("bayou-error-bin")[0] as Buffer,
      ),
    ).toEqual({ code: "validation", violations: [] });
    const afterBoundary = {
      ...req,
      window: { ...window, start: { ...window.start!, nanos: 1000000 } },
    };
    // The fixture has one tenant connection. Storage resolution must never wait for it.
    const concurrent = await Promise.all(
      Array.from({ length: 4 }, () =>
        collect(
          service.query(afterBoundary, md, { deadline: Date.now() + 10000 }),
        ),
      ),
    );
    for (const result of concurrent)
      expect(result.at(-1)?.event?.value).toEqual({ series: 1, points: 2099 });
    const frames = await collect(
      grafana.evaluate(
        p.GrafanaRequest.create({
          window,
          refId: "A",
          sourceKind: p.Kind.METRIC,
          definitionId,
          aggregations: [{ aggregation }],
        }),
        md,
      ),
    );
    expect(frames[0]?.length).toBe(2100);
    const db = postgres(fixture.postgresUrl, {
      max: 1,
      connection: { "bayou.tenant_id": "default" },
    });
    try {
      const [absent] = await collect(
        catalog.listDefinitions({ namespaceId }, md),
      );
      expect(absent?.descriptionOmitted).toBe(false);
      expect(absent?.description).toBeUndefined();
      for (const length of [32768, 32769, 4194305]) {
        await db`update metric_definitions set description=repeat('é', ${length}) where id=${definitionId}`;
        const [entry] = await collect(
          catalog.listDefinitions({ namespaceId }, md),
        );
        expect(entry?.descriptionOmitted).toBe(length > 32768);
        expect(entry?.description).toBe(
          length > 32768 ? undefined : "é".repeat(length),
        );
      }
    } finally {
      await db.end();
    }
    if (process.env.BAYOU_QUERY_BENCHMARK === "1") {
      const child = Bun.spawn(
        ["node", "../../sdks/typescript/query_benchmark.cjs"],
        {
          env: {
            ...process.env,
            BAYOU_LOCAL: "1",
            BAYOU_QUERY_ENDPOINT: address,
            BAYOU_QUERY_KEY: key,
            BAYOU_HTTP_ORIGIN: fixture.controlOrigin,
            BAYOU_DEFINITION_ID: definitionId,
            BAYOU_NAMESPACE_ID: namespaceId,
            FROM: "2026-01-01T00:00:00Z",
            TO: "2026-01-02T00:00:00Z",
          },
          stdout: "inherit",
          stderr: "inherit",
        },
      );
      expect(await child.exited).toBe(0);
    }
    if (process.env.BAYOU_SDK_PYTHON) {
      for (const cmd of [
        [process.env.BAYOU_SDK_PYTHON, "../../sdks/python/query_live.py"],
        ["node", "../../sdks/typescript/query_live.cjs"],
      ]) {
        const child = Bun.spawn(cmd, {
          env: {
            ...process.env,
            BAYOU_QUERY_ENDPOINT: address,
            BAYOU_QUERY_KEY: key,
          },
          stdout: "inherit",
          stderr: "inherit",
        });
        expect(await child.exited).toBe(0);
      }
    }
    for (const [index, region] of [
      "a\nb",
      "a\r\nb",
      "a\\nb",
      "a\rb",
      "a\\rb",
    ].entries()) {
      const hex = Buffer.from(region).toString("hex");
      await fixture.clickhouse(
        "INSERT INTO metrics_ingest (tenant_id, metric_id, bucket_ts, event_ts, granularity_s, label_hash, labels, value) VALUES " +
          "('default','" +
          metricId +
          "','2026-01-01 00:00:00','2026-01-01 00:00:00',30," +
          (100 + index) +
          ",map('region',unhex('" +
          hex +
          "'))," +
          (index + 1) +
          ")",
        fixture.clickhouseDatabase,
      );
    }
    for (const [index, region] of [
      "a\nb",
      "a\r\nb",
      "a\\nb",
      "a\rb",
      "a\\rb",
    ].entries()) {
      const rows = await collect(
        service.query(
          {
            ...req,
            filters: [
              { label: "region", op: p.Predicate.IN, values: [region] },
            ],
          },
          md,
        ),
      );
      expect(
        rows.flatMap((row) =>
          row.event?.$case === "chunk"
            ? row.event.value.points.map((pt) => pt.value)
            : [],
        ),
      ).toEqual([index + 1]);
    }
    await fixture.request(
      cookie,
      "PATCH",
      "/api/control/definitions/" + definitionId,
      {
        ...draft,
        revision,
        granularitySeconds: 60,
        valueType: "string",
        valueExpression: "region",
      },
    );
    const definitions = await collect(
      catalog.listDefinitions({ namespaceId }, md),
    );
    expect(definitions).toMatchObject([
      {
        definitionId,
        currentVersion: 2,
        details: {
          $case: "metric",
          value: { version: 2, details: { value: { granularitySeconds: 60 } } },
        },
      },
    ]);
    const history = await collect(
      catalog.listVersions(
        {
          namespaceId: namespaceId.toUpperCase(),
          definitionId: definitionId.toUpperCase(),
          kind: p.Kind.METRIC,
        },
        md,
      ),
    );
    for (const entry of history) {
      expect(entry.definitionId).toBe(definitions[0]?.definitionId);
      expect(entry.namespace?.id).toBe(namespaceId);
    }
    expect(history).toMatchObject([
      {
        version: 1,
        sourceVersionId: metricId,
        details: { value: { granularitySeconds: 30 } },
      },
      { version: 2, details: { value: { granularitySeconds: 60 } } },
    ]);
    const derivedDraft = {
      namespaceId,
      name: "durations",
      enabled: true,
      description: null,
      outputUnit: null,
      driverSlot: 0,
      outputDimensions: [],
      formulaAst: {
        kind: "binary",
        op: "/",
        left: { kind: "input", slot: 0 },
        right: { kind: "input", slot: 1 },
      },
      inputs: [0, 1].map((slot) => ({
        slot,
        alias: slot === 0 ? "amount" : "events",
        sourceDefinitionId: definitionId,
        sourceMetricVersionId: metricId,
        aggregation: slot === 0 ? "sum" : "count",
        percentileLevel: null,
        aggregationConfirmed: true,
        filters: [],
        labelMappings: [],
        confirmedBroadcastDimensionIds: [],
        missingPolicy: "omit",
      })),
    };
    const derived = await fixture.mutate<{
      definitionId: string;
      revision: number;
    }>(cookie, "/api/control/derived", derivedDraft);
    await fixture.request(
      cookie,
      "PATCH",
      "/api/control/derived/" + derived.definitionId,
      {
        ...derivedDraft,
        revision: derived.revision,
        formulaAst: { ...derivedDraft.formulaAst, op: "+" },
      },
    );
    const discovery = await fetch(
      fixture.controlOrigin +
        "/api/query/v1/metadata?namespaceId=" +
        namespaceId.toUpperCase(),
      {
        headers: { authorization: "Bearer " + key },
      },
    );
    expect(discovery.status).toBe(200);
    expect(await discovery.json()).toMatchObject({
      namespace: { id: namespaceId },
      definitions: [
        {
          kind: "derived_metric",
          namespaceId,
          definitionId: derived.definitionId,
        },
        { kind: "metric", namespaceId, definitionId },
      ],
    });
    const pages = Bun.spawn(
      [
        "node",
        "--conditions",
        "react-server",
        "--import",
        "tsx",
        "integration/query-pages.ts",
        namespaceId,
        definitionId,
        derived.definitionId,
      ],
      {
        env: { ...process.env, DATABASE_URL: fixture.postgresUrl },
        stdout: "inherit",
        stderr: "inherit",
      },
    );
    expect(await pages.exited).toBe(0);
    await fixture.request(cookie, "DELETE", "/api/control/query-keys", { id });
    await expect(collect(catalog.listNamespaces({}, md))).rejects.toMatchObject(
      { code: grpc.status.UNAUTHENTICATED },
    );
    const Health = grpc.makeGenericClientConstructor(healthService, "Health");
    const health = new Health(address, creds);
    try {
      const watch = health.watch(
        { service: "" },
        { deadline: Date.now() + 8000 },
      ) as grpc.ClientReadableStream<{ status: string }>;
      const statuses: string[] = [];
      let exit: Promise<number | null> | undefined;
      for await (const response of watch) {
        statuses.push(response.status);
        if (!exit) exit = fixture.drainQueryGrpc();
      }
      expect(statuses).toEqual(["SERVING", "NOT_SERVING"]);
      expect(await exit).toBe(0);
    } finally {
      health.close();
    }
  } finally {
    service.close();
    catalog.close();
    grafana.close();
    await fixture.stop();
  }
}, 120000);

test("a stalled HTTP/2 reader is reset without closing its connection", async () => {
  const child = Bun.spawn(
    [
      "node",
      "--conditions",
      "react-server",
      "--import",
      "tsx",
      "integration/query-stall.ts",
    ],
    { stdout: "inherit", stderr: "inherit" },
  );
  expect(await child.exited).toBe(0);
}, 10000);
