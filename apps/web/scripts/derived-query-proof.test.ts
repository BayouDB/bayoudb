import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  CLICKHOUSE_MAX_MEMORY_BYTES,
  DerivedQueryRejection,
  MAX_QUERY_POINTS,
  MAX_RESPONSE_BYTES,
  SHARED_SCAN_AGGREGATE_COLUMNS,
  buildBaselineReadRowsQuery,
  buildDriverKeySetQuery,
  buildPerInputSubqueryQuery,
  buildRowBoundsQuery,
  buildSharedScanQuery,
  definitionFromFixture,
  encodeJoinKey,
  minimumBucketSeconds,
  proofFormula,
  resolveBucketSeconds,
  responseByteLength,
  responsePointCount,
  selectCandidate,
  serializeDerivedResponse,
  type CellRecord,
  type DerivedDefinition,
  type DerivedInput,
  type DerivedQueryRequest,
  type ProofFixture,
} from "./derived-query-proof";

const FIXTURE_PATH = path.resolve(
  import.meta.dir,
  "../../../crates/bayou-bench/fixtures/derived-query-proof.json",
);

const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as ProofFixture;

const METRIC_A = "00000000-0000-4000-8000-00000000000a";
const METRIC_B = "00000000-0000-4000-8000-00000000000b";
const METRIC_C = "00000000-0000-4000-8000-00000000000c";
const METRIC_D = "00000000-0000-4000-8000-00000000000d";

function input(overrides: Partial<DerivedInput> & Pick<DerivedInput, "alias" | "metricVersionId">): DerivedInput {
  return {
    aggregation: "sum",
    filters: [],
    mappings: { region: "region", platform: "platform" },
    missingPolicy: "omit",
    granularitySeconds: 30,
    ...overrides,
  };
}

/** driver `sum` + one renamed-and-zero-filled non-driver: the smallest real shape. */
const twoInput: DerivedDefinition = {
  namespaceId: "33333333-3333-4333-8333-333333333333",
  definitionId: "11111111-1111-4111-8111-111111111111",
  derivedVersionId: "22222222-2222-4222-8222-222222222222",
  version: 3,
  dimensions: ["region", "platform"],
  driverSlot: 0,
  inputs: [
    input({ alias: "successes", metricVersionId: METRIC_A, aggregation: "sum" }),
    input({
      alias: "errors",
      metricVersionId: METRIC_B,
      aggregation: "count",
      mappings: { region: "datacenter", platform: "platform" },
      missingPolicy: "zero",
    }),
  ],
  formula: proofFormula([1], [0, 1]),
};

/**
 * The smallest legal shape: one pinned input scaled by a constant. The sole
 * input is necessarily the driver, so there is nothing to join to.
 */
const oneInput: DerivedDefinition = {
  ...twoInput,
  driverSlot: 0,
  inputs: [input({ alias: "requests", metricVersionId: METRIC_A })],
  formula: { kind: "binary", op: "*", left: { kind: "input", slot: 0 }, right: { kind: "constant", value: 100 } },
};

/** Adds a partially mapped filtered input and a fully broadcast percentile input. */
const fourInput: DerivedDefinition = {
  ...twoInput,
  inputs: [
    ...twoInput.inputs,
    input({
      alias: "cost",
      metricVersionId: METRIC_C,
      aggregation: "avg",
      mappings: { region: "region" },
      filters: [{ label: "environment", op: "in", values: ["prod"] }],
    }),
    input({
      alias: "target",
      metricVersionId: METRIC_D,
      aggregation: { kind: "percentile", level: 0.99 },
      mappings: {},
    }),
  ],
  formula: proofFormula([1, 2], [0, 1, 2, 3]),
};

const request: DerivedQueryRequest = {
  from: "2027-01-15T08:00:00Z",
  to: "2027-01-15T09:00:00Z",
  bucketSeconds: 300,
  groupBy: ["region", "platform"],
  filters: [],
  seriesLimit: 100,
  pointLimit: MAX_QUERY_POINTS,
  excludeInProgress: false,
};

describe("derived proof — deterministic parameterized SQL", () => {
  test("the same definition and request always compile to the same bytes", () => {
    for (const build of [buildPerInputSubqueryQuery, buildSharedScanQuery]) {
      const first = build(fourInput, request);
      const second = build(fourInput, request);
      expect(second.sql).toBe(first.sql);
      expect(second.parameters).toEqual(first.parameters);
    }
  });

  test("every metric id, time, label name, and filter value is a typed parameter", () => {
    for (const build of [buildPerInputSubqueryQuery, buildSharedScanQuery]) {
      const { sql, parameters } = build(fourInput, request);
      for (const literal of [METRIC_A, METRIC_B, METRIC_C, METRIC_D, "prod", "datacenter", "environment"]) {
        expect(sql).not.toContain(literal);
      }
      expect(Object.values(parameters)).toContain(METRIC_A);
      expect(Object.values(parameters)).toContain("datacenter");
      expect(Object.values(parameters)).toContain("['prod']");
      // ClickHouse's DateTime64 parser rejects the ISO `T`/`Z` form.
      expect(Object.values(parameters)).toContain("2027-01-15 08:00:00");
      expect(Object.values(parameters)).toContain("2027-01-15 09:00:00");
    }
  });

  test("only generated slot identifiers appear as bare SQL names", () => {
    const { sql } = buildPerInputSubqueryQuery(fourInput, request);
    expect(sql).toContain("input_0 AS (");
    expect(sql).toContain("input_3 AS (");
    // Aliases are presentation metadata; compilation uses generated identifiers.
    for (const alias of ["successes", "errors", "cost", "target"]) {
      expect(sql).not.toContain(alias);
    }
  });
});

describe("derived proof — physical scan count", () => {
  test("per-input subqueries scan `metrics` once per input", () => {
    const compiled = buildPerInputSubqueryQuery(fourInput, request);
    expect(compiled.physicalScans).toBe(4);
    expect(compiled.sql.match(/FROM metrics/g)).toHaveLength(4);
  });

  test("the shared scan reads `metrics` exactly once", () => {
    const compiled = buildSharedScanQuery(fourInput, request);
    expect(compiled.physicalScans).toBe(1);
    expect(compiled.sql.match(/FROM metrics/g)).toHaveLength(1);
    expect(compiled.sql).toContain("ARRAY JOIN arrayFilter(s ->");
    expect(compiled.sql).toContain("range(4)) AS slot");
  });

  test("one input compiles to one scan and no join", () => {
    const compiled = buildPerInputSubqueryQuery(oneInput, request);
    expect(compiled.physicalScans).toBe(1);
    expect(compiled.sql.match(/FROM metrics/g)).toHaveLength(1);
    expect(compiled.sql).toContain("FROM input_0 AS driver\n");
    expect(compiled.sql).not.toContain("LEFT JOIN");
    expect(compiled.sql).toContain("CAST(100, 'Float64')");
  });

  test("reusing one base metric still produces two independent input slots", () => {
    const reused: DerivedDefinition = {
      ...twoInput,
      inputs: [
        input({ alias: "total", metricVersionId: METRIC_A, aggregation: "sum" }),
        input({ alias: "observations", metricVersionId: METRIC_A, aggregation: "count" }),
      ],
    };
    const perInput = buildPerInputSubqueryQuery(reused, request);
    expect(perInput.sql).toContain("sumMerge(num_sum) AS value");
    expect(perInput.sql).toContain("countMerge(num_count) AS value");

    const shared = buildSharedScanQuery(reused, request);
    // One physical scan, but the row is expanded into both slots, and the
    // PREWHERE id list collapses to the single distinct pinned version.
    expect(shared.sql.match(/FROM metrics/g)).toHaveLength(1);
    expect(shared.sql).toContain("range(2)) AS slot");
    expect(shared.sql).toMatch(/PREWHERE tenant_id = \{p\d+:String\} AND metric_id IN \(\{p\d+:UUID\}\)\n/);
  });
});

describe("derived proof — join keys", () => {
  test("length-prefixed encoding cannot collide across value boundaries", () => {
    expect(encodeJoinKey(["ab", "c"])).toBe("2:ab1:c");
    expect(encodeJoinKey(["a", "bc"])).toBe("1:a2:bc");
    expect(encodeJoinKey(["ab", "c"])).not.toBe(encodeJoinKey(["a", "bc"]));
    // A delimiter-joined encoding would collide here; length prefixes do not.
    expect(encodeJoinKey(["a:b", "c"])).not.toBe(encodeJoinKey(["a", "b:c"]));
    expect(encodeJoinKey([])).toBe("");
  });

  test("SQL join keys are length-prefixed in canonical dimension order", () => {
    const { sql } = buildSharedScanQuery(fourInput, request);
    expect(sql).toMatch(
      /concat\(toString\(length\(labels\[\{p\d+:String\}\]\)\), ':', labels\[\{p\d+:String\}\], toString\(length\(labels\[\{p\d+:String\}\]\)\), ':', labels\[\{p\d+:String\}\]\)/,
    );
    // A fully broadcast input joins on bucket alone, so its key is empty.
    expect(sql).toContain("'' AS k_3");
  });

  test("a non-driver's key is derived from the driver's dimension values", () => {
    const { sql } = buildSharedScanQuery(fourInput, request);
    expect(sql).toContain("ARRAY JOIN driver_rows AS driver_row");
    expect(sql).toMatch(/concat\(toString\(length\(driver_row\.1\[1\]\)\), ':', driver_row\.1\[1\]\) AS k_2/);
  });
});

describe("derived proof — mapping, broadcast, and filter placement", () => {
  test("a matched dimension joins on it; a broadcast dimension does not", () => {
    const { sql } = buildPerInputSubqueryQuery(fourInput, request);
    expect(sql).toContain(
      "LEFT JOIN input_1 ON driver.output_bucket = input_1.output_bucket AND driver.d_0 = input_1.d_0 AND driver.d_1 = input_1.d_1",
    );
    // Slot 2 matches region and broadcasts platform.
    expect(sql).toContain(
      "LEFT JOIN input_2 ON driver.output_bucket = input_2.output_bucket AND driver.d_0 = input_2.d_0",
    );
    // Slot 3 is fully broadcast: bucket only.
    expect(sql).toContain("LEFT JOIN input_3 ON driver.output_bucket = input_3.output_bucket");
  });

  test("stored filters are applied to their own input before rollup", () => {
    const { sql, parameters } = buildPerInputSubqueryQuery(fourInput, request);
    const environmentParam = Object.entries(parameters).find(([, v]) => v === "environment")?.[0];
    expect(environmentParam).toBeDefined();
    const cte = sql.slice(sql.indexOf("input_2 AS ("), sql.indexOf("input_3 AS ("));
    expect(cte).toContain(`mapContains(labels, {${environmentParam}:String})`);
    expect(cte).toContain("GROUP BY output_bucket, d_0");
  });

  test("a canonical request filter reaches every owner and never a broadcaster", () => {
    const filtered = { ...request, groupBy: [], filters: [{ label: "region" as const, op: "in" as const, values: ["us"] }] };
    const { sql } = buildPerInputSubqueryQuery(fourInput, filtered);
    const cteFor = (slot: number): string => {
      const start = sql.indexOf(`input_${slot} AS (`);
      const next = sql.indexOf(`input_${slot + 1} AS (`);
      return sql.slice(start, next === -1 ? sql.indexOf("\nSELECT\n", start) : next);
    };
    // The driver and both region owners are filtered, even though groupBy is [].
    expect(cteFor(0)).toContain("mapContains(labels,");
    expect(cteFor(1)).toContain("mapContains(labels,");
    expect(cteFor(2)).toContain("mapContains(labels,");
    // Slot 3 owns no key for `region`, so it is not independently filtered.
    expect(cteFor(3)).not.toContain("mapContains(labels,");
  });

  test("an omitted dimension is rolled up rather than grouped", () => {
    const { sql } = buildPerInputSubqueryQuery(fourInput, { ...request, groupBy: ["region"] });
    expect(sql).toContain("GROUP BY output_bucket, d_0");
    expect(sql).not.toContain("d_1");
    expect(sql).toContain("map('region', driver.d_0) AS labels");
  });

  test("a global rollup emits an empty label map", () => {
    for (const build of [buildPerInputSubqueryQuery, buildSharedScanQuery]) {
      expect(build(fourInput, { ...request, groupBy: [] }).sql).toContain("map() AS labels");
    }
  });
});

describe("derived proof — missing values and safe division", () => {
  test("join_use_nulls keeps `omit` nullable and `zero` explicit", () => {
    const { sql } = buildPerInputSubqueryQuery(fourInput, request);
    // Slot 1 asserted zero; slots 2 and 3 propagate NULL.
    expect(sql).toContain("ifNull(input_1.value, 0)");
    expect(sql).toContain("(input_2.value)");
    expect(sql).not.toContain("ifNull(input_2.value, 0)");
  });

  test("the shared scan separates absence from a genuine numeric zero", () => {
    const { sql } = buildSharedScanQuery(fourInput, request);
    expect(sql).toContain("if(mapContains(m_1, k_1), m_1[k_1], 0) AS v_1");
    expect(sql).toContain(
      "if(mapContains(m_2, k_2), toNullable(m_2[k_2]), CAST(NULL, 'Nullable(Float64)')) AS v_2",
    );
  });

  test("division is safe and non-finite results are dropped", () => {
    for (const build of [buildPerInputSubqueryQuery, buildSharedScanQuery]) {
      const { sql } = build(fourInput, request);
      expect(sql).toContain("/ nullIf(");
      expect(sql).toContain("WHERE isFinite(value)");
    }
  });

  test("the shared-scan selector is pinned to Float64 with an exhaustive else", () => {
    const { sql } = buildSharedScanQuery(fourInput, request);
    expect(sql).toContain(
      "multiIf(slot = 0, toFloat64(agg_sum), slot = 1, toFloat64(agg_count), slot = 2, toFloat64(agg_avg), toFloat64(agg_percentile_3))",
    );
    // No fabricated fallback value: `slot` comes from range(N).
    expect(sql).not.toContain("CAST(NULL, 'Nullable(Float64)'))))");
  });

  test("the fixed allowlisted aggregate block is materialised once per group", () => {
    const { sql } = buildSharedScanQuery(fourInput, request);
    for (const column of SHARED_SCAN_AGGREGATE_COLUMNS) {
      expect(sql).toContain(`${column.expression} AS ${column.name}`);
    }
    expect(sql).toContain(
      "arrayElement(quantilesDDMerge(0.01, 0.99)(num_quantiles), 1) AS agg_percentile_3",
    );
  });
});

describe("derived proof — time alignment", () => {
  const at = (seconds: number): DerivedInput =>
    input({ alias: `g${seconds}`, metricVersionId: METRIC_A, granularitySeconds: seconds });

  const withGranularities = (...seconds: number[]): DerivedDefinition => ({
    ...twoInput,
    inputs: seconds.map(at).map((i, index) => ({ ...i, alias: `slot_${index}` })),
    formula: proofFormula([1], seconds.map((_, index) => index)),
  });

  test("the minimum bucket is the least common multiple, not the larger width", () => {
    expect(minimumBucketSeconds(withGranularities(5, 60))).toBe(60);
    expect(minimumBucketSeconds(withGranularities(60, 5))).toBe(60);
    expect(minimumBucketSeconds(withGranularities(30, 45))).toBe(90);
    expect(minimumBucketSeconds(withGranularities(60, 300))).toBe(300);
  });

  test("a finer request is rejected in either driver direction", () => {
    for (const definition of [withGranularities(5, 60), withGranularities(60, 5)]) {
      expect(() => resolveBucketSeconds(definition, { ...request, bucketSeconds: 5 })).toThrow(
        DerivedQueryRejection,
      );
      expect(resolveBucketSeconds(definition, { ...request, bucketSeconds: 60 })).toBe(60);
    }
  });

  test("a request that is not an exact multiple of the minimum is rejected", () => {
    const definition = withGranularities(30, 45);
    expect(() => resolveBucketSeconds(definition, { ...request, bucketSeconds: 45 })).toThrow(
      /finer than the 90s minimum/,
    );
    expect(() => resolveBucketSeconds(definition, { ...request, bucketSeconds: 120 })).toThrow(
      /not an exact multiple of the 90s/,
    );
    expect(resolveBucketSeconds(definition, { ...request, bucketSeconds: 180 })).toBe(180);
  });

  test("every bucket is aligned on the Unix epoch, never on the range start", () => {
    for (const build of [buildPerInputSubqueryQuery, buildSharedScanQuery]) {
      const { sql } = build(fourInput, { ...request, from: "2027-01-15T08:00:30Z" });
      expect(sql).toContain("toStartOfInterval(bucket_ts, INTERVAL 300 SECOND, 'UTC')");
    }
  });

  test("excludeInProgress applies once, to the derived output bucket", () => {
    const { sql } = buildSharedScanQuery(fourInput, { ...request, excludeInProgress: true });
    expect(sql.match(/INTERVAL 300 SECOND <=/g)).toHaveLength(1);
  });
});

describe("derived proof — hard rejections", () => {
  test("no inputs at all, or more than eight, is rejected", () => {
    expect(() =>
      buildPerInputSubqueryQuery(
        { ...twoInput, inputs: [], formula: { kind: "constant", value: 1 } },
        request,
      ),
    ).toThrow(/between one and eight inputs, got 0/);
    const nine = Array.from({ length: 9 }, (_, i) =>
      input({ alias: `a${i}`, metricVersionId: METRIC_A }),
    );
    expect(() =>
      buildPerInputSubqueryQuery(
        { ...twoInput, inputs: nine, formula: proofFormula([1], nine.map((_, i) => i)) },
        request,
      ),
    ).toThrow(/between one and eight inputs, got 9/);
  });

  test("a non-driver may not add a dimension the driver does not own", () => {
    const bad: DerivedDefinition = {
      ...twoInput,
      dimensions: ["region", "platform", "service"],
    };
    expect(() => buildPerInputSubqueryQuery(bad, request)).toThrow(/driver must own every canonical dimension/);
  });

  test("mapping several source labels from one input to one dimension is rejected", () => {
    const bad: DerivedDefinition = {
      ...twoInput,
      inputs: [
        twoInput.inputs[0]!,
        { ...twoInput.inputs[1]!, mappings: { region: "region", platform: "region" } },
      ],
    };
    expect(() => buildPerInputSubqueryQuery(bad, request)).toThrow(/more than one dimension/);
  });

  test("an unused input, a duplicate alias, and a foreign reference are rejected", () => {
    expect(() =>
      buildPerInputSubqueryQuery({ ...fourInput, formula: proofFormula([1], [0, 1]) }, request),
    ).toThrow(/every configured input must be used/);
    expect(() =>
      buildPerInputSubqueryQuery(
        { ...twoInput, inputs: [twoInput.inputs[0]!, { ...twoInput.inputs[1]!, alias: "successes" }] },
        request,
      ),
    ).toThrow(/aliases must be unique/);
    expect(() =>
      buildPerInputSubqueryQuery({ ...twoInput, formula: proofFormula([5], [0, 1]) }, request),
    ).toThrow(/unknown input/);
  });

  test("grouping or filtering on an undeclared dimension is rejected", () => {
    expect(() => buildPerInputSubqueryQuery(twoInput, { ...request, groupBy: ["tier"] })).toThrow(
      /undeclared dimension tier/,
    );
    expect(() =>
      buildPerInputSubqueryQuery(twoInput, {
        ...request,
        filters: [{ label: "tier", op: "in", values: ["a"] }],
      }),
    ).toThrow(/undeclared dimension tier/);
  });

  test("a percentile input needs one finite level strictly between 0 and 1", () => {
    for (const level of [0, 1, 1.5, Number.NaN]) {
      const bad: DerivedDefinition = {
        ...twoInput,
        inputs: [
          twoInput.inputs[0]!,
          { ...twoInput.inputs[1]!, aggregation: { kind: "percentile", level } },
        ],
      };
      expect(() => buildPerInputSubqueryQuery(bad, request)).toThrow(/strictly between 0 and 1/);
    }
  });
});

describe("derived proof — evidence queries", () => {
  test("row bounds report distinct join keys per slot", () => {
    const { sql } = buildRowBoundsQuery(fourInput, request);
    expect(sql.match(/UNION ALL/g)).toHaveLength(3);
    expect(sql).toContain("uniqExact(tuple(output_bucket, join_key)) AS distinct_keys");
    expect(sql).toContain("count() AS group_rows");
  });

  test("the driver key set query reads only the driver", () => {
    const { sql, physicalScans } = buildDriverKeySetQuery(fourInput, request);
    expect(physicalScans).toBe(1);
    expect(sql.match(/FROM metrics/g)).toHaveLength(1);
  });

  test("the baseline counts one unexpanded scan over the distinct pinned versions", () => {
    const { sql } = buildBaselineReadRowsQuery(fourInput, request);
    expect(sql).toContain("count() AS baseline_rows");
    expect(sql.match(/\{p\d+:UUID\}/g)).toHaveLength(4);
  });
});

describe("derived proof — response envelope", () => {
  const rows = [
    { bucket: "2027-01-15T08:00:00Z", labels: { region: "us", platform: "ios" }, value: 1.5 },
    { bucket: "2027-01-15T08:05:00Z", labels: { region: "us", platform: "ios" }, value: 2.5 },
    { bucket: "2027-01-15T08:00:00Z", labels: { region: "eu", platform: "ios" }, value: 3 },
  ];

  test("serializes the fixed generic envelope with a derived measurement", () => {
    const envelope = serializeDerivedResponse(twoInput, request, rows);
    expect(envelope).toEqual({
      apiVersion: "v1",
      source: {
        namespaceId: "33333333-3333-4333-8333-333333333333",
        kind: "derived_metric",
        definitionId: "11111111-1111-4111-8111-111111111111",
      },
      from: "2027-01-15T08:00:00Z",
      to: "2027-01-15T09:00:00Z",
      series: [
        {
          sourceVersionId: "22222222-2222-4222-8222-222222222222",
          version: 3,
          measurement: { kind: "derived" },
          labels: { platform: "ios", region: "eu" },
          points: [{ bucket: "2027-01-15T08:00:00Z", value: 3 }],
        },
        {
          sourceVersionId: "22222222-2222-4222-8222-222222222222",
          version: 3,
          measurement: { kind: "derived" },
          labels: { platform: "ios", region: "us" },
          points: [
            { bucket: "2027-01-15T08:00:00Z", value: 1.5 },
            { bucket: "2027-01-15T08:05:00Z", value: 2.5 },
          ],
        },
      ],
    });
  });

  test("byte count is exact UTF-8 and point count is the sum across series", () => {
    const envelope = serializeDerivedResponse(twoInput, request, rows);
    const serialized = JSON.stringify(envelope);
    expect(responseByteLength(envelope)).toBe(Buffer.byteLength(serialized, "utf8"));
    expect(responseByteLength(envelope)).toBe(serialized.length);
    expect(responsePointCount(envelope)).toBe(3);

    const wide = serializeDerivedResponse(twoInput, request, [
      { bucket: "2027-01-15T08:00:00Z", labels: { region: "münchen" }, value: 1 },
    ]);
    // Two-byte code point: byte length must exceed the UTF-16 length.
    expect(responseByteLength(wide)).toBe(JSON.stringify(wide).length + 1);
  });

  test("an empty read serializes to an empty series list", () => {
    expect(serializeDerivedResponse(twoInput, request, []).series).toEqual([]);
  });

  test("non-finite values and limit overruns are rejected, not serialized", () => {
    expect(() =>
      serializeDerivedResponse(twoInput, request, [
        { bucket: "2027-01-15T08:00:00Z", labels: {}, value: Number.POSITIVE_INFINITY },
      ]),
    ).toThrow(/non-finite/);
    expect(() => serializeDerivedResponse(twoInput, { ...request, pointLimit: 2 }, rows)).toThrow(
      /point limit/,
    );
    expect(() => serializeDerivedResponse(twoInput, { ...request, seriesLimit: 1 }, rows)).toThrow(
      /series limit/,
    );
  });
});

describe("derived proof — shared fixture matrix", () => {
  test("the fixture pins the benchmarked server and eight slots", () => {
    expect(fixture.clickHouseVersion).toBe("26.3.17.56");
    expect(fixture.slots).toHaveLength(8);
    expect(fixture.slots.filter((s) => s.driver)).toHaveLength(1);
    expect(fixture.slots[0]!.driver).toBe(true);
    expect(fixture.inputCounts).toEqual([2, 4, 8]);
  });

  test("every measured cell stays under the production point limit", () => {
    for (const cell of fixture.cells) {
      const buckets = (cell.rangeHours * 3600) / cell.bucketSeconds;
      expect(buckets * cell.expectedDriverSeries).toBe(cell.expectedPoints);
      expect(cell.expectedPoints).toBeLessThanOrEqual(MAX_QUERY_POINTS);
      expect(cell.expectedDriverSeries).toBeLessThanOrEqual(1_000);
    }
  });

  test("each input-count prefix compiles under both candidates", () => {
    for (const inputCount of fixture.inputCounts) {
      for (const cell of fixture.cells) {
        const definition = definitionFromFixture(fixture, inputCount, cell.groupBy);
        expect(definition.inputs).toHaveLength(inputCount);
        const cellRequest: DerivedQueryRequest = {
          from: "2024-01-01T00:00:00Z",
          to: "2024-01-01T01:00:00Z",
          bucketSeconds: cell.bucketSeconds,
          groupBy: cell.groupBy,
          filters: [],
          seriesLimit: 1_000,
          pointLimit: MAX_QUERY_POINTS,
          excludeInProgress: false,
        };
        expect(buildPerInputSubqueryQuery(definition, cellRequest).physicalScans).toBe(inputCount);
        expect(buildSharedScanQuery(definition, cellRequest).physicalScans).toBe(1);
      }
    }
  });

  test("the eight-input prefix keeps the driver, the reuse slot, and the string slot", () => {
    const definition = definitionFromFixture(fixture, 8, ["region", "platform", "service"]);
    // Slots 0 and 4 pin the same base metric version under different aggregates.
    expect(definition.inputs[4]!.metricVersionId).toBe(definition.inputs[0]!.metricVersionId);
    expect(definition.inputs[4]!.aggregation).toBe("count");
    expect(definition.inputs[7]!.aggregation).toBe("approx_distinct");
    expect(definition.inputs[3]!.mappings).toEqual({});
  });

  test("narrowing dimensions drops a slot's unused mappings", () => {
    const narrowed = definitionFromFixture(fixture, 8, ["region", "platform"]);
    expect(narrowed.dimensions).toEqual(["region", "platform"]);
    expect(narrowed.inputs[7]!.mappings).toEqual({ region: "region", platform: "platform" });
  });
});

describe("derived proof — global winner calculation", () => {
  const cell = (over: Partial<CellRecord>): CellRecord => ({
    harness: "rust",
    candidate: "per-input-subqueries",
    inputCount: 2,
    cell: "1h",
    wallMsP50: 100,
    wallMsP95: 200,
    wallMsWorst: 250,
    queryDurationMs: 90,
    serverCpuMicroseconds: 1_000,
    peakMemoryBytes: 50_000_000,
    readRows: 1_000,
    baselineReadRows: 1_000,
    readBytes: 10_000,
    inputRows: 100,
    driverRows: 50,
    finalRows: 50,
    responseRows: 50,
    responseBytes: 1_000,
    responsePoints: 50,
    failures: 0,
    resultHash: "hash",
    ...over,
  });

  const matrix = (candidate: CellRecord["candidate"], over: Partial<CellRecord> = {}): CellRecord[] =>
    [2, 4, 8].map((inputCount) => cell({ candidate, inputCount, ...over }));

  test("one complete candidate wins when the other is incomplete", () => {
    const records = [...matrix("per-input-subqueries"), cell({ candidate: "shared-scan", inputCount: 2 })];
    const outcome = selectCandidate(records);
    expect(outcome.winner).toBe("per-input-subqueries");
    expect(outcome.verdicts.find((v) => v.candidate === "shared-scan")!.complete).toBe(false);
  });

  test("lower memory score wins outside the 1% tie band", () => {
    const outcome = selectCandidate([
      ...matrix("per-input-subqueries", { peakMemoryBytes: 100_000_000 }),
      ...matrix("shared-scan", { peakMemoryBytes: 80_000_000 }),
    ]);
    expect(outcome.winner).toBe("shared-scan");
  });

  test("a memory tie falls through to latency, then to per-input subqueries", () => {
    expect(
      selectCandidate([
        ...matrix("per-input-subqueries", { wallMsP95: 300 }),
        ...matrix("shared-scan", { wallMsP95: 200 }),
      ]).winner,
    ).toBe("shared-scan");
    expect(
      selectCandidate([...matrix("per-input-subqueries"), ...matrix("shared-scan")]).winner,
    ).toBe("per-input-subqueries");
  });

  test("a result-hash mismatch rejects both candidates", () => {
    const outcome = selectCandidate([
      ...matrix("per-input-subqueries"),
      ...matrix("shared-scan", { resultHash: "different" }),
    ]);
    expect(outcome.winner).toBeNull();
    for (const verdict of outcome.verdicts) {
      expect(verdict.reasons.join(" ")).toContain("result hash mismatch");
    }
  });

  test("each hard boundary rejects the candidate that crossed it", () => {
    const boundaries: [Partial<CellRecord>, RegExp][] = [
      [{ wallMsP95: 10_000 }, /p95 .* at or above the 10,000 ms boundary/],
      [{ wallMsWorst: 10_000 }, /worst .* at or above the 10,000 ms boundary/],
      [{ peakMemoryBytes: CLICKHOUSE_MAX_MEMORY_BYTES + 1 }, /peak memory .* above 268435456/],
      [{ responsePoints: MAX_QUERY_POINTS + 1 }, /serialized points above 50000/],
      [{ responseBytes: MAX_RESPONSE_BYTES + 1 }, /response bytes above 8388608/],
      [{ finalRows: 51 }, /row multiplication/],
      [{ failures: 1 }, /failed request/],
      [{ rejection: "physically infeasible" }, /physically infeasible/],
    ];
    for (const [over, pattern] of boundaries) {
      const outcome = selectCandidate([
        ...matrix("per-input-subqueries"),
        ...matrix("shared-scan").map((r, index) => (index === 0 ? { ...r, ...over } : r)),
      ]);
      expect(outcome.verdicts.find((v) => v.candidate === "shared-scan")!.reasons.join(" ")).toMatch(
        pattern,
      );
      expect(outcome.winner).toBe("per-input-subqueries");
    }
  });

  test("the shared scan is rejected when it reads over 110% of the single-scan baseline", () => {
    const outcome = selectCandidate([
      ...matrix("per-input-subqueries"),
      ...matrix("shared-scan", { readRows: 1_101, baselineReadRows: 1_000 }),
    ]);
    expect(outcome.winner).toBe("per-input-subqueries");
    expect(outcome.verdicts.find((v) => v.candidate === "shared-scan")!.reasons.join(" ")).toMatch(
      /exceed 110% of the 1000-row single-scan baseline/,
    );
  });

  test("the shared scan is rejected when it is more than 10% worse", () => {
    for (const over of [{ wallMsP95: 221 }, { peakMemoryBytes: 55_000_001 }]) {
      const outcome = selectCandidate([
        ...matrix("per-input-subqueries"),
        ...matrix("shared-scan", over),
      ]);
      expect(outcome.winner).toBe("per-input-subqueries");
      expect(outcome.verdicts.find((v) => v.candidate === "shared-scan")!.reasons.join(" ")).toMatch(
        /more than 10% worse/,
      );
    }
  });

  test("no winner when every candidate is rejected", () => {
    expect(
      selectCandidate([
        ...matrix("per-input-subqueries", { failures: 1 }),
        ...matrix("shared-scan", { failures: 1 }),
      ]).winner,
    ).toBeNull();
  });
});
