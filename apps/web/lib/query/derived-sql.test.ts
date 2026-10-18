import { describe, expect, test } from "bun:test";

import type { ResolvedDerivedInput, ResolvedDerivedMetricVersion } from "../db/derived";
import type { DerivedFormulaNode } from "../db/metadata-types";
import { ApplicationError } from "../errors/application-error";
import { buildDerivedQuery, resolveDerivedBucketSeconds, type DerivedQueryExecutionRequest } from "./derived-sql";

const DERIVED_DEFINITION = "d0000000-0000-4000-8000-00000000d001";
const DERIVED_VERSION = "d0000000-0000-4000-8000-00000000d002";
const SOURCE_A_DEFINITION = "11111111-1111-4111-8111-111111111111";
const SOURCE_A_VERSION = "aaaaaaaa-1111-4111-8111-111111111111";
const SOURCE_B_DEFINITION = "22222222-2222-4222-8222-222222222222";
const SOURCE_B_VERSION = "bbbbbbbb-2222-4222-8222-222222222222";
const REGION = "dim00000-0000-4000-8000-000000000001";
const TIER = "dim00000-0000-4000-8000-000000000002";
const NAMESPACE_ID = "01234567-89ab-4cde-8f01-23456789abcd";

/** `100 × errors ÷ (errors + successes)` over slots 6 and 1. */
const ERROR_SHARE: DerivedFormulaNode = {
  kind: "binary",
  op: "/",
  left: { kind: "binary", op: "*", left: { kind: "constant", value: 100 }, right: { kind: "input", slot: 6 } },
  right: { kind: "binary", op: "+", left: { kind: "input", slot: 6 }, right: { kind: "input", slot: 1 } },
};

function input(overrides: Partial<ResolvedDerivedInput> & Pick<ResolvedDerivedInput, "slot">): ResolvedDerivedInput {
  return {
    alias: `slot${overrides.slot}`,
    sourceDefinitionId: SOURCE_A_DEFINITION,
    sourceMetricVersionId: SOURCE_A_VERSION,
    sourceDefinitionName: null,
    sourceMetricVersion: null,
    aggregation: "sum",
    percentileLevel: null,
    filters: [],
    labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "datacenter" }],
    missingPolicy: "omit",
    valueType: "numeric",
    granularitySeconds: 30,
    sourceLabels: [{ name: "datacenter", path: "payload.dc" }],
    ...overrides,
  };
}

/**
 * Inputs are stored `[slot 6, slot 1]` with slot 6 as the driver. Production
 * must resolve everything through the slot map: array position would name the
 * wrong input for exactly this shape.
 */
function version(overrides: Partial<ResolvedDerivedMetricVersion> = {}): ResolvedDerivedMetricVersion {
  return {
    namespaceId: NAMESPACE_ID,
    definitionId: DERIVED_DEFINITION,
    sourceVersionId: DERIVED_VERSION,
    version: 1,
    driverSlot: 6,
    outputDimensions: [{ id: REGION, name: "region", driverSourceLabelName: "datacenter" }],
    formulaAst: ERROR_SHARE,
    outputUnit: "percent",
    minimumGranularitySeconds: 90,
    dependencyStatus: { status: "current", issues: [] },
    inputs: [
      input({ slot: 6, alias: "errors", missingPolicy: "zero" }),
      input({
        slot: 1,
        alias: "successes",
        sourceDefinitionId: SOURCE_B_DEFINITION,
        sourceMetricVersionId: SOURCE_B_VERSION,
        granularitySeconds: 45,
        labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "region" }],
        sourceLabels: [{ name: "region", path: "payload.region" }],
      }),
    ],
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

/** The bound value behind a `{pN:Type}` placeholder found in the statement. */
function boundValues(built: { sql: string; parameters: Readonly<Record<string, { type: string; value: string }>> }): string[] {
  return Object.entries(built.parameters)
    .filter(([name]) => built.sql.includes(`{${name}:`))
    .map(([, parameter]) => parameter.value);
}

/** The text of one input's CTE. CTEs are emitted in ascending slot order. */
function cteFor(sql: string, slot: number): string {
  const start = sql.indexOf(`input_${slot} AS (`);
  const end = sql.indexOf("\n)", start);
  return sql.slice(start, end);
}

describe("buildDerivedQuery", () => {
  test("range inputs merge before alignment, preserve empty inputs, and need no LCM", () => {
    const definition = version();
    definition.inputs[0]!.granularitySeconds = 2_000_000;
    definition.inputs[1]!.granularitySeconds = 2_000_001;
    const built = buildDerivedQuery(definition, request({ timeMode: "range", groupBy: [], excludeInProgress: true }), "result", "default");
    expect(built.bucketSeconds).toBeUndefined();
    expect(built.sql).not.toContain("toStartOfInterval");
    expect(built.sql).not.toContain("driver.output_bucket + INTERVAL");
    expect(built.sql.match(/HAVING count\(\) > 0/g)).toHaveLength(2);
    for (const input of definition.inputs) expect(cteFor(built.sql, input.slot)).toContain(`bucket_ts + INTERVAL ${input.granularitySeconds} SECOND <= now64(3)`);
    expect(built.sql).toContain("LEFT JOIN input_1 ON driver.output_bucket = input_1.output_bucket");
    expect(built.sql).toContain("nullIf");
  });

  test("emits byte-deterministic parameterized SQL for the reference definition", () => {
    const first = buildDerivedQuery(version(), request(), "result", "default");
    const second = buildDerivedQuery(version(), request(), "result", "default");
    expect(first.parameters).toEqual(second.parameters);
    expect(second.sql).toBe(first.sql);
    expect(first.sql).toBe(
      `WITH
input_1 AS (
  SELECT
    toStartOfInterval(bucket_ts, INTERVAL 90 SECOND, 'UTC') AS output_bucket,
    labels[{p3:String}] AS d_0,
    sumMerge(num_sum) AS value
  FROM metrics
  PREWHERE tenant_id = {p0:String} AND metric_id = {p4:UUID}
  WHERE bucket_ts >= {p1:DateTime64(3, 'UTC')} AND bucket_ts < {p2:DateTime64(3, 'UTC')}
  GROUP BY output_bucket, d_0
),
input_6 AS (
  SELECT
    toStartOfInterval(bucket_ts, INTERVAL 90 SECOND, 'UTC') AS output_bucket,
    labels[{p5:String}] AS d_0,
    sumMerge(num_sum) AS value
  FROM metrics
  PREWHERE tenant_id = {p0:String} AND metric_id = {p6:UUID}
  WHERE bucket_ts >= {p1:DateTime64(3, 'UTC')} AND bucket_ts < {p2:DateTime64(3, 'UTC')}
  GROUP BY output_bucket, d_0
)
SELECT
  formatDateTime(driver.output_bucket, '%Y-%m-%dT%H:%i:%SZ', 'UTC') AS bucket,
  map({p7:String}, driver.d_0) AS labels,
  ((((CAST({p8:Float64}, 'Float64')) * (driver.value))) / nullIf((((driver.value) + (input_1.value))), 0)) AS value
FROM input_6 AS driver
LEFT JOIN input_1 ON driver.output_bucket = input_1.output_bucket AND driver.d_0 = input_1.d_0
WHERE isFinite(value)
ORDER BY bucket ASC, labels ASC
LIMIT 50001
FORMAT JSONEachRow`,
    );
  });

  test("carries no namespace predicate into ClickHouse", () => {
    // Membership is settled in Postgres and the pinned version UUIDs are
    // globally unique, so a namespace term here would only be dead weight —
    // and a second, weaker place for the scope rule to be wrong.
    const built = buildDerivedQuery(version(), request(), "result", "default");
    expect(built.sql).not.toContain("namespace");
    expect(boundValues(built)).not.toContain(NAMESPACE_ID);
  });

  test("scans metrics exactly once per pinned input", () => {
    const built = buildDerivedQuery(version(), request(), "result", "default");
    expect(built.physicalScans).toBe(2);
    expect(built.sql.match(/FROM metrics/g)?.length).toBe(2);
    expect(built.sql.match(/^input_\d+ AS \(/gm)?.length).toBe(2);
  });

  test("one input is one CTE the driver reads directly, with nothing to join to", () => {
    const single = version({
      driverSlot: 6,
      minimumGranularitySeconds: 60,
      inputs: [input({ slot: 6, alias: "requests", granularitySeconds: 60 })],
      // `requests * 100` — the sole input is necessarily the driver.
      formulaAst: {
        kind: "binary",
        op: "*",
        left: { kind: "input", slot: 6 },
        right: { kind: "constant", value: 100 },
      },
    });
    const built = buildDerivedQuery(single, request(), "result", "default");
    expect(built.physicalScans).toBe(1);
    expect(built.sql.match(/FROM metrics/g)?.length).toBe(1);
    expect(built.sql.match(/^input_\d+ AS \(/gm)).toEqual(["input_6 AS ("]);
    expect(built.sql).toContain("FROM input_6 AS driver\n");
    expect(built.sql).not.toContain("LEFT JOIN");
    // Its own stored granularity is the whole minimum: there is nothing to
    // take a least common multiple with.
    expect(built.bucketSeconds).toBe(60);
    expect(resolveDerivedBucketSeconds(single, undefined)).toBe(60);
    expect(built.sql).toContain("toStartOfInterval(bucket_ts, INTERVAL 60 SECOND, 'UTC')");
    // The constant is bound, never spliced.
    expect(boundValues(built)).toContain("100");
    expect(built.sql).toMatch(/\(CAST\(\{p\d+:Float64\}, 'Float64'\)\)/);
  });

  test("names CTEs and joins from the persisted slot, never array position", () => {
    const built = buildDerivedQuery(version(), request(), "result", "default");
    expect(built.sql).toContain("input_6 AS (");
    expect(built.sql).toContain("input_1 AS (");
    expect(built.sql).toContain("FROM input_6 AS driver");
    expect(built.sql).toContain("LEFT JOIN input_1 ON driver.output_bucket = input_1.output_bucket AND driver.d_0 = input_1.d_0");
    expect(built.sql).not.toContain("input_0");
  });

  test("binds every source UUID, label name, filter value, and formula constant", () => {
    const built = buildDerivedQuery(
      version(),
      request({ filters: [{ label: "region", op: "in", values: ["us-east"] }] }), "result", "default",
    );
    const values = boundValues(built);
    expect(values).toContain(SOURCE_A_VERSION);
    expect(values).toContain(SOURCE_B_VERSION);
    expect(values).toContain("datacenter");
    expect(values).toContain("region");
    expect(values).toContain("100");
    expect(values).toContain("['us-east']");
    // Nothing user- or storage-supplied is spliced into the statement text.
    expect(built.sql).not.toContain(SOURCE_A_VERSION);
    expect(built.sql).not.toContain("us-east");
    expect(built.sql).not.toContain("'datacenter'");
  });

  test("maps a renamed source label onto the canonical dimension on both sides of the join", () => {
    const built = buildDerivedQuery(version(), request(), "result", "default");
    const parameterFor = (value: string) =>
      Object.entries(built.parameters).find(([, parameter]) => parameter.value === value)?.[0];
    expect(built.sql).toContain(`labels[{${parameterFor("datacenter")}:String}] AS d_0`);
    expect(built.sql).toContain(`labels[{${parameterFor("region")}:String}] AS d_0`);
  });

  test("a full broadcaster joins on the bucket alone and rolls its own labels up", () => {
    const broadcasting = version({
      inputs: [
        input({ slot: 6, alias: "errors" }),
        input({ slot: 1, alias: "budget", labelMappings: [], granularitySeconds: 45 }),
      ],
    });
    const built = buildDerivedQuery(broadcasting, request(), "result", "default");
    expect(built.sql).toContain("LEFT JOIN input_1 ON driver.output_bucket = input_1.output_bucket\n");
    expect(built.sql).toContain("  GROUP BY output_bucket\n");
    expect(built.sql).toContain("  GROUP BY output_bucket, d_0\n");
  });

  test("a partial broadcaster joins only on the dimensions it maps", () => {
    const twoDimensions = version({
      outputDimensions: [
        { id: REGION, name: "region", driverSourceLabelName: "datacenter" },
        { id: TIER, name: "tier", driverSourceLabelName: "tier" },
      ],
      inputs: [
        input({
          slot: 6,
          alias: "errors",
          labelMappings: [
            { outputDimensionId: REGION, sourceLabelName: "datacenter" },
            { outputDimensionId: TIER, sourceLabelName: "tier" },
          ],
          sourceLabels: [{ name: "datacenter", path: "p.dc" }, { name: "tier", path: "p.tier" }],
        }),
        input({ slot: 1, alias: "successes", granularitySeconds: 45 }),
      ],
    });
    const built = buildDerivedQuery(twoDimensions, request({ groupBy: ["region", "tier"] }), "result", "default");
    expect(built.sql).toContain("LEFT JOIN input_1 ON driver.output_bucket = input_1.output_bucket AND driver.d_0 = input_1.d_0\n");
    expect(built.sql).not.toContain("driver.d_1 = input_1.d_1");
    expect(built.sql).toContain("  GROUP BY output_bucket, d_0, d_1\n");
  });

  test("a dimension the request does not group by is rolled up by every input", () => {
    const built = buildDerivedQuery(version(), request({ groupBy: [] }), "result", "default");
    expect(built.sql).toContain("  GROUP BY output_bucket\n");
    expect(built.sql).toContain("map() AS labels");
    expect(built.sql).not.toContain("d_0");
  });

  test("a request filter applies only to the inputs that own the dimension", () => {
    const broadcasting = version({
      inputs: [
        input({ slot: 6, alias: "errors" }),
        input({ slot: 1, alias: "budget", labelMappings: [], granularitySeconds: 45 }),
      ],
    });
    const built = buildDerivedQuery(
      broadcasting,
      request({ filters: [{ label: "region", op: "in", values: ["us-east"] }] }), "result", "default",
    );
    const ownerCte = cteFor(built.sql, 6);
    const broadcastCte = cteFor(built.sql, 1);
    expect(ownerCte).toContain("mapContains(labels,");
    expect(broadcastCte).not.toContain("mapContains(labels,");
  });

  test("a stored filter applies to its own input before the join", () => {
    const filtered = version({
      inputs: [
        input({ slot: 6, alias: "errors", filters: [{ label: "datacenter", op: "not_like", values: ["test-%"] }] }),
        input({ slot: 1, alias: "successes", granularitySeconds: 45, labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "region" }] }),
      ],
    });
    const built = buildDerivedQuery(filtered, request(), "result", "default");
    const ownerCte = cteFor(built.sql, 6);
    expect(ownerCte).toContain("LIKE p");
    expect(ownerCte.indexOf("LIKE p")).toBeLessThan(ownerCte.indexOf("GROUP BY"));
  });

  test("an omit input stays nullable while a zero input collapses after the join", () => {
    const built = buildDerivedQuery(version(), request(), "result", "default");
    // Slot 6 is the driver, so slot 1 carries the omit policy here.
    expect(built.sql).toContain("input_1.value");
    expect(built.sql).not.toContain("ifNull(input_1.value, 0)");

    const zeroed = version({
      inputs: [
        input({ slot: 6, alias: "errors" }),
        input({ slot: 1, alias: "successes", granularitySeconds: 45, missingPolicy: "zero", labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "region" }] }),
      ],
    });
    expect(buildDerivedQuery(zeroed, request(), "result", "default").sql).toContain("ifNull(input_1.value, 0)");
  });

  test("division is safe: a zero denominator yields NULL, never Infinity or a fabricated zero", () => {
    const built = buildDerivedQuery(version(), request(), "result", "default");
    expect(built.sql).toContain("/ nullIf(");
    expect(built.sql).toContain("WHERE isFinite(value)");
  });

  test("the bucket is the least common multiple of every pinned granularity", () => {
    expect(buildDerivedQuery(version(), request(), "result", "default").bucketSeconds).toBe(90);
    expect(resolveDerivedBucketSeconds(version(), undefined)).toBe(90);
    expect(resolveDerivedBucketSeconds(version(), 180)).toBe(180);
  });

  test("a bucket finer than the minimum or not a multiple of it is rejected, not rounded", () => {
    expect(() => resolveDerivedBucketSeconds(version(), 5)).toThrow(ApplicationError);
    expect(() => resolveDerivedBucketSeconds(version(), 120)).toThrow(ApplicationError);
    try {
      resolveDerivedBucketSeconds(version(), 5);
    } catch (error) {
      expect((error as ApplicationError).fieldErrors?.bucketSeconds?.[0]).toContain("at least the 90s");
    }
  });

  test("a combined minimum bucket longer than the maximum query range is rejected", () => {
    const huge = version({
      inputs: [
        input({ slot: 6, granularitySeconds: 2_678_400 }),
        input({ slot: 1, granularitySeconds: 2_678_401, labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "region" }] }),
      ],
    });
    expect(() => resolveDerivedBucketSeconds(huge, undefined)).toThrow(ApplicationError);
  });

  test("bucket alignment is anchored on the epoch, independent of the requested from", () => {
    const early = buildDerivedQuery(version(), request({ from: "2026-01-01T00:00:00Z" }), "result", "default");
    const offset = buildDerivedQuery(version(), request({ from: "2026-01-01T00:07:13Z" }), "result", "default");
    const bucketExpression = "toStartOfInterval(bucket_ts, INTERVAL 90 SECOND, 'UTC')";
    expect(early.sql).toContain(bucketExpression);
    expect(offset.sql).toContain(bucketExpression);
  });

  test("the time range is half-open and excludeInProgress applies once to the derived bucket", () => {
    const plain = buildDerivedQuery(version(), request(), "result", "default");
    expect(plain.sql).toMatch(/bucket_ts >= \{p\d+:DateTime64\(3, 'UTC'\)\} AND bucket_ts < \{p\d+:DateTime64\(3, 'UTC'\)\}/);
    expect(plain.sql).not.toContain("INTERVAL 90 SECOND <=");

    const live = buildDerivedQuery(version(), request({ excludeInProgress: true }), "result", "default");
    expect(live.sql.match(/driver\.output_bucket \+ INTERVAL 90 SECOND <=/g)?.length).toBe(1);
    expect(live.sql).toContain("driver.output_bucket + INTERVAL 90 SECOND <= now64(3)");
  });

  test("join keys are length-prefixed nowhere, because dimensions join as typed columns", () => {
    // The measured winner joins on separate `d_N` columns rather than one
    // concatenated key, so there is no concatenation to collide.
    const built = buildDerivedQuery(version(), request(), "result", "default");
    expect(built.sql).not.toContain("concat(");
    expect(built.sql).toContain("driver.d_0 = input_1.d_0");
  });

  test("ordering and the point ceiling are deterministic", () => {
    const built = buildDerivedQuery(version(), request({ pointLimit: 25 }), "result", "default");
    expect(built.sql).toContain("ORDER BY bucket ASC, labels ASC");
    // One extra row so the caller can detect an overflow rather than truncate.
    expect(built.sql).toContain("LIMIT 26");
    expect(built.sql.endsWith("FORMAT JSONEachRow")).toBe(true);
  });

  test("a percentile input renders its own level at the migration's relative accuracy", () => {
    const percentile = version({
      inputs: [
        input({ slot: 6, alias: "p95", aggregation: "percentile", percentileLevel: 0.95 }),
        input({ slot: 1, alias: "successes", granularitySeconds: 45, labelMappings: [{ outputDimensionId: REGION, sourceLabelName: "region" }] }),
      ],
    });
    expect(buildDerivedQuery(percentile, request(), "result", "default").sql).toContain(
      "arrayElement(quantilesDDMerge(0.01, 0.95)(num_quantiles), 1)",
    );
  });

  test("rejects a groupBy or filter that is not a declared dimension", () => {
    expect(() => buildDerivedQuery(version(), request({ groupBy: ["zone"] }), "result", "default")).toThrow(ApplicationError);
    expect(() =>
      buildDerivedQuery(version(), request({ filters: [{ label: "zone", op: "in", values: ["a"] }] }), "result", "default"),
    ).toThrow(ApplicationError);
  });

  test("the preview projection keeps every driver row and exposes each raw input value", () => {
    const built = buildDerivedQuery(version(), request(), "preview", "default");
    expect(built.sql).toContain("toNullable(driver.value) AS input_6_value");
    expect(built.sql).toContain("toNullable(input_1.value) AS input_1_value");
    expect(built.sql).toContain("AS missing_input");
    expect(built.sql).toContain("WHERE 1");
    expect(built.sql).not.toContain("WHERE isFinite(value)");
  });

  test("the alignment projection emits raw inputs and never compiles the formula", () => {
    const draft = version();
    Object.defineProperty(draft, "formulaAst", { get() { throw new Error("alignment must not read the formula"); } });
    const built = buildDerivedQuery(draft, request(), "alignment_preview", "default");
    // The per-input CTEs still project their own `value`; what matters is the
    // final SELECT list, which is where a compiled formula would appear.
    const projection = built.sql.slice(built.sql.indexOf("\nSELECT\n"), built.sql.indexOf("\nFROM input_"));
    expect(projection).toContain("toNullable(driver.value) AS input_6_value");
    expect(projection).toContain("toNullable(input_1.value) AS input_1_value");
    expect(projection).not.toContain("AS value");
    expect(projection).not.toContain("AS missing_input");
    expect(built.sql).not.toContain("nullIf");
    expect(built.sql).toContain("WHERE 1");
  });

  test("alignment reuses the calculated preview's CTEs, joins, and bounds exactly", () => {
    const alignment = buildDerivedQuery(version(), request(), "alignment_preview", "default");
    const calculation = buildDerivedQuery(version(), request(), "preview", "default");
    const ctesOf = (sql: string) => sql.slice(0, sql.indexOf("\nSELECT\n"));
    const fromOf = (sql: string) => sql.slice(sql.indexOf("\nFROM input_"));
    // Alignment answers a question about the join, so the join has to be the
    // same one the calculation would have run.
    expect(ctesOf(alignment.sql)).toBe(ctesOf(calculation.sql));
    expect(fromOf(alignment.sql)).toBe(fromOf(calculation.sql));
    expect(alignment.bucketSeconds).toBe(calculation.bucketSeconds);
    expect(alignment.physicalScans).toBe(calculation.physicalScans);
  });

  test("alignment executes a draft whose formula names no configured slot", () => {
    // The whole point: an operator checks their alignment before writing one.
    const formulaless = { ...version(), formulaAst: { kind: "constant" as const, value: 0 } };
    const built = buildDerivedQuery(formulaless, request(), "alignment_preview", "default");
    expect(built.sql).toContain("FORMAT JSONEachRow");
    expect(built.physicalScans).toBe(2);
  });
});
