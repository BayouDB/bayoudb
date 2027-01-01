import { describe, expect, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";

import { buildDerivedApiRequest } from "../../../grafana-datasource/src/contract";
import { responseToFrames } from "../../../grafana-datasource/src/mapping";
import { parseQueryRequest } from "./contract";
import { executeQueryUsing } from "./service";

import { DERIVED_CLICKHOUSE_BUDGET } from "../clickhouse/client";
import type { ResolvedDerivedInput, ResolvedDerivedMetricVersion } from "../db/derived";
import { ApplicationError, UpstreamLimitError } from "../errors/application-error";
import {
  executeDerivedQueryUsing,
  type DerivedQueryDependencies,
  type DerivedQueryObservation,
} from "./derived-service";
import type { DerivedQueryExecutionRequest } from "./derived-sql";

const DERIVED_DEFINITION = "d0000000-0000-4000-8000-00000000d001";
const DERIVED_VERSION = "d0000000-0000-4000-8000-00000000d002";
const SOURCE_A_VERSION = "aaaaaaaa-1111-4111-8111-111111111111";
const SOURCE_B_VERSION = "bbbbbbbb-2222-4222-8222-222222222222";
const REGION = "dim00000-0000-4000-8000-000000000001";
const NAMESPACE_ID = "01234567-89ab-4cde-8f01-23456789abcd";

function input(slot: number, overrides: Partial<ResolvedDerivedInput> = {}): ResolvedDerivedInput {
  return {
    slot,
    alias: `slot${slot}`,
    sourceDefinitionId: "11111111-1111-4111-8111-111111111111",
    sourceMetricVersionId: slot === 6 ? SOURCE_A_VERSION : SOURCE_B_VERSION,
    sourceDefinitionName: null,
    sourceMetricVersion: null,
    aggregation: "sum",
    percentileLevel: null,
    filters: [],
    labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "datacenter" }],
    missingPolicy: "omit",
    valueType: "numeric",
    granularitySeconds: 60,
    sourceLabels: [{ name: "datacenter", path: "p.dc" }],
    ...overrides,
  };
}

function version(overrides: Partial<ResolvedDerivedMetricVersion> = {}): ResolvedDerivedMetricVersion {
  return {
    namespaceId: NAMESPACE_ID,
    definitionId: DERIVED_DEFINITION,
    sourceVersionId: DERIVED_VERSION,
    version: 3,
    driverSlot: 6,
    outputDimensions: [{ id: REGION, name: "region", driverSourceLabelName: "datacenter" }],
    formulaAst: { kind: "binary", op: "+", left: { kind: "input", slot: 6 }, right: { kind: "input", slot: 1 } },
    outputUnit: null,
    minimumGranularitySeconds: 60,
    dependencyStatus: { status: "current", issues: [] },
    inputs: [input(6, { alias: "errors" }), input(1, { alias: "successes" })],
    ...overrides,
  };
}

function request(overrides: Partial<DerivedQueryExecutionRequest> = {}): DerivedQueryExecutionRequest {
  return {
    namespaceId: NAMESPACE_ID,
    definitionId: DERIVED_DEFINITION,
    version: { mode: "current" },
    from: "2026-01-01T00:00:00Z",
    to: "2026-01-01T01:00:00Z",
    groupBy: ["region"],
    filters: [],
    seriesLimit: 100,
    pointLimit: 50_000,
    excludeInProgress: false,
    ...overrides,
  };
}

function rows(...lines: object[]): string {
  return lines.map((line) => JSON.stringify(line)).join("\n");
}

type Executed = { sql: string; maximumBytes?: number; budget?: unknown };

function dependencies(
  resolved: ResolvedDerivedMetricVersion,
  body: string | (() => never),
  observations: DerivedQueryObservation[] = [],
  executed: Executed[] = [],
): DerivedQueryDependencies {
  return {
    resolve: async () => resolved,
    execute: async (sql, _parameters, maximumBytes, budget) => {
      executed.push({ sql, maximumBytes, budget });
      if (typeof body === "function") return body();
      return body;
    },
    observe: (observation) => observations.push(observation),
    now: () => 1_000,
  };
}

describe("executeDerivedQueryUsing", () => {
  test("executes exactly one statement under the derived budget", async () => {
    const executed: Executed[] = [];
    const result = await executeDerivedQueryUsing(
      request(),
      dependencies(version(), rows({ bucket: "2026-01-01T00:00:00Z", labels: { region: "us-east" }, value: 3 }), [], executed), "default",
    );
    expect(executed.length).toBe(1);
    expect(executed[0]?.budget).toBe(DERIVED_CLICKHOUSE_BUDGET);
    expect(result).toEqual({
      bucketSeconds: 60,
      sourceVersionId: DERIVED_VERSION,
      version: 3,
      series: [{ labels: { region: "us-east" }, points: [{ bucket: "2026-01-01T00:00:00.000Z", value: 3 }] }],
    });
  });

  test("resolves the version inside the namespace the request named", async () => {
    const seen: unknown[] = [];
    await executeDerivedQueryUsing(request(), {
      ...dependencies(version(), ""),
      resolve: async (namespaceId, definitionId, selection) => {
        seen.push([namespaceId, definitionId, selection]);
        return version();
      },
    }, "default");
    expect(seen).toEqual([[NAMESPACE_ID, DERIVED_DEFINITION, { mode: "current" }]]);
  });

  /**
   * The same-namespace pin rule is enforced at authoring time, so a pin that
   * points out of scope can only be corruption. It has to stop here rather
   * than in ClickHouse, which sees globally unique version UUIDs and would
   * happily return numbers from a namespace the caller may not read.
   */
  test("a cross-namespace pin is rejected before any ClickHouse execution", async () => {
    const executed: Executed[] = [];
    const corrupted = version({
      dependencyStatus: {
        status: "needs_review",
        issues: [{
          slot: 1,
          alias: "successes",
          sourceDefinitionId: "11111111-1111-4111-8111-111111111111",
          sourceMetricVersionId: SOURCE_B_VERSION,
          issue: "unavailable",
          unavailableReason: "namespace_mismatch",
        }],
      },
    });
    const error = await executeDerivedQueryUsing(request(), dependencies(corrupted, rows({ bucket: "2026-01-01T00:00:00Z", labels: {}, value: 1 }), [], executed), "default")
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "validation" });
    expect((error as ApplicationError).fieldErrors).toEqual({
      inputs: ["input successes cannot be queried: its pinned source is namespace_mismatch"],
    });
    expect(executed).toEqual([]);
  });

  test("an empty read is an empty series list, not an error", async () => {
    const result = await executeDerivedQueryUsing(request(), dependencies(version(), ""), "default");
    expect(result.series).toEqual([]);
  });

  test("groups rows into series and keeps label and series order deterministic", async () => {
    const result = await executeDerivedQueryUsing(
      request(),
      dependencies(
        version(),
        rows(
          { bucket: "2026-01-01T00:00:00Z", labels: { zone: "b", region: "us-west" }, value: 1 },
          { bucket: "2026-01-01T00:01:00Z", labels: { zone: "b", region: "us-west" }, value: 2 },
          { bucket: "2026-01-01T00:00:00Z", labels: { zone: "a", region: "us-east" }, value: 5 },
        ),
      ), "default",
    );
    // Labels are sorted by UTF-8 byte order within a series, and series by the
    // byte order of that canonical label object.
    expect(result.series.map((series) => Object.keys(series.labels))).toEqual([
      ["region", "zone"],
      ["region", "zone"],
    ]);
    expect(result.series.map((series) => series.labels.region)).toEqual(["us-east", "us-west"]);
    expect(result.series[1]?.points.map((point) => point.value)).toEqual([1, 2]);
  });

  test("an unavailable dependency fails before any statement is executed", async () => {
    const executed: Executed[] = [];
    const broken = version({
      dependencyStatus: {
        status: "needs_review",
        issues: [
          {
            slot: 1,
            alias: "successes",
            sourceDefinitionId: "11111111-1111-4111-8111-111111111111",
            sourceMetricVersionId: SOURCE_B_VERSION,
            issue: "unavailable",
            unavailableReason: "missing_version",
          },
        ],
      },
    });
    await expect(
      executeDerivedQueryUsing(request(), dependencies(broken, "", [], executed), "default"),
    ).rejects.toMatchObject({ code: "validation" });
    expect(executed).toEqual([]);
  });

  test.each([["deleted"], ["disabled"], ["superseded"]] as const)(
    "an intact pin on a %s source stays queryable",
    async (issue) => {
      const flagged = version({
        dependencyStatus: {
          status: "needs_review",
          issues: [
            {
              slot: 1,
              alias: "successes",
              sourceDefinitionId: "11111111-1111-4111-8111-111111111111",
              sourceMetricVersionId: SOURCE_B_VERSION,
              issue,
            },
          ],
        },
      });
      const result = await executeDerivedQueryUsing(
        request(),
        dependencies(flagged, rows({ bucket: "2026-01-01T00:00:00Z", labels: {}, value: 1 })), "default",
      );
      expect(result.series.length).toBe(1);
    },
  );

  test.each([
    ["a non-numeric value", rows({ bucket: "2026-01-01T00:00:00Z", labels: {}, value: "abc" })],
    ...[false, "", "  ", [], {}].map(value => ["a coerced zero", rows({ bucket: "2026-01-01T00:00:00Z", labels: {}, value })]),
    ["a null value", rows({ bucket: "2026-01-01T00:00:00Z", labels: {}, value: null })],
    ["an impossible bucket", rows({ bucket: "2026-02-30T00:00:00.123000Z", labels: {}, value: 1 })],
    ["an unparseable bucket", rows({ bucket: "not-a-time", labels: {}, value: 1 })],
    ["a non-object label map", rows({ bucket: "2026-01-01T00:00:00Z", labels: [], value: 1 })],
    ["malformed JSON", "{not json"],
  ])("rejects %s from upstream", async (_label, body) => {
    await expect(executeDerivedQueryUsing(request(), dependencies(version(), body), "default")).rejects.toMatchObject({
      code: "upstream",
    });
  });

  test("records upstream byte exhaustion as a limit failure", async () => {
    const observations: DerivedQueryObservation[] = [];
    const failing = dependencies(version(), () => { throw new UpstreamLimitError(); }, observations);
    await expect(executeDerivedQueryUsing(request(), failing, "default")).rejects.toThrow(UpstreamLimitError);
    expect(observations).toMatchObject([{ outcome: "failed", failure: "limit_exceeded" }]);
  });

  test("an upstream failure is reported generically and never leaks the cause", async () => {
    const observations: DerivedQueryObservation[] = [];
    const failing = dependencies(version(), () => {
      throw new Error("Code: 241. DB::Exception: Memory limit exceeded");
    }, observations);
    const error = await executeDerivedQueryUsing(request(), failing, "default").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApplicationError);
    expect((error as ApplicationError).message).toBe("Aggregate query service unavailable");
    expect(JSON.stringify(observations)).not.toContain("Memory limit");
    expect(observations[0]).toMatchObject({ outcome: "failed", failure: "upstream_unavailable" });
  });

  test("enforces the requested point and series limits", async () => {
    const manyPoints = rows(
      { bucket: "2026-01-01T00:00:00Z", labels: {}, value: 1 },
      { bucket: "2026-01-01T00:01:00Z", labels: {}, value: 2 },
    );
    await expect(
      executeDerivedQueryUsing(request({ pointLimit: 1 }), dependencies(version(), manyPoints), "default"),
    ).rejects.toMatchObject({ code: "validation" });

    const manySeries = rows(
      { bucket: "2026-01-01T00:00:00Z", labels: { region: "a" }, value: 1 },
      { bucket: "2026-01-01T00:00:00Z", labels: { region: "b" }, value: 2 },
    );
    await expect(
      executeDerivedQueryUsing(request({ seriesLimit: 1 }), dependencies(version(), manySeries), "default"),
    ).rejects.toMatchObject({ code: "validation" });
  });

  test("emits one safe observation carrying cost but no query text or filter data", async () => {
    const observations: DerivedQueryObservation[] = [];
    await executeDerivedQueryUsing(
      request({ filters: [{ label: "region", op: "in", values: ["secret-tenant"] }] }),
      dependencies(version(), rows({ bucket: "2026-01-01T00:00:00Z", labels: { region: "a" }, value: 1 }), observations), "default",
    );
    expect(observations.length).toBe(1);
    expect(observations[0]).toEqual({
      timeMode: "series",
      outcome: "completed",
      definitionId: DERIVED_DEFINITION,
      sourceVersionId: DERIVED_VERSION,
      version: 3,
      sourceCount: 2,
      from: "2026-01-01T00:00:00Z",
      to: "2026-01-01T01:00:00Z",
      bucketSeconds: 60,
      outputRows: 1,
      durationMs: 0,
    });
    const serialized = JSON.stringify(observations);
    expect(serialized).not.toContain("secret-tenant");
    expect(serialized).not.toContain("SELECT");
  });

  test("a structural rejection from the builder surfaces as validation, not upstream", async () => {
    await expect(
      executeDerivedQueryUsing(request({ groupBy: ["nope"] }), dependencies(version(), ""), "default"),
    ).rejects.toMatchObject({ code: "validation" });
  });
});

test("pass-through chart sampling preserves the saved equation unit in Grafana frames", () => hegel.testAsync(async tc => {
  const outputUnit = tc.draw(gs.sampledFrom(["s", "bytes", "percentunit", "ms"]));
  const values = tc.draw(gs.arrays(gs.integers(), { minSize: 1, maxSize: 8 }));
  const region = tc.draw(gs.text({ maxSize: 12 }));
  const labels = { region };
  const resolved = version({ outputUnit });
  const target = { refId: "A", namespaceId: NAMESPACE_ID, definitionId: DERIVED_DEFINITION, sourceKind: "derived_metric" as const };
  const from = new Date(request().from);
  const to = new Date(request().to);
  const points = values.map((value, index) => ({ bucket: new Date(from.getTime() + index * 60_000).toISOString(), value }));
  const off = buildDerivedApiRequest({ ...target, sampling: "off" }, from, to, false, values.length);
  const auto = buildDerivedApiRequest({ ...target, sampling: "auto" }, from, to, false, values.length);
  const frame = async (body: unknown) => {
    const response = await executeQueryUsing(parseQueryRequest(body), {
      resolve: async () => { throw new Error("unexpected base query"); },
      execute: async () => { throw new Error("unexpected base query"); },
      executeDerived: req => executeDerivedQueryUsing(req, dependencies(resolved, req.downsample ? rows({
        identity: DERIVED_VERSION, labels, measurement_index: 0, run_index: 1, run_count: 1,
        original_points: values.length, per_run_budget: values.length, effective_budget: values.length, sampling_error: "",
        points: points.map(point => [Date.parse(point.bucket) / 1_000, point.value]),
      }) : rows(...points.map(point => ({ ...point, labels })))), "default"),
    }, "default");
    return responseToFrames(response, target.refId)[0]!;
  };
  const unsampled = await frame(off);
  const sampled = await frame(auto);
  expect(unsampled.fields.at(-1)).toMatchObject({ values, labels, config: { unit: outputUnit } });
  expect(sampled.fields).toEqual(unsampled.fields);
  expect(sampled.meta?.custom.sampling?.applied).toBe(false);
}));

test("derived series reject duplicate, reversed and misanchored range buckets", async () => {
  const { from } = request();
  const later = "2026-01-01T00:01:00Z";
  const run = (timeMode: "series" | "range", buckets: string[]) =>
    executeDerivedQueryUsing(request({ timeMode }), dependencies(version(),
      rows(...buckets.map(bucket => ({ bucket, labels: {}, value: 1 })))), "default");
  for (const buckets of [[from, from], [later, from]]) await expect(run("series", buckets)).rejects.toMatchObject({ code: "upstream" });
  for (const buckets of [[later], [from, later], [from, from]]) await expect(run("range", buckets)).rejects.toMatchObject({ code: "upstream" });
  expect((await run("range", [from])).series[0]!.points).toHaveLength(1);
});
