import { instant, timestamp } from "./time";
import { test, expect } from "bun:test";
import * as p from "./generated/query";
import * as adapter from "./adapter";

const namespaceId = "11111111-1111-4111-8111-111111111111";
const definitionId = "22222222-2222-4222-8222-222222222222";
const window = p.Window.create({
  namespaceId,
  start: timestamp(new Date("2026-01-01")),
  end: timestamp(new Date("2026-01-02")),
});
const metric = {
  definitionId,
  version: p.Version.create({ selection: { $case: "all", value: {} } }),
};

test("protobuf preserves version, percentile ranking, predicates, offset and sampling", () => {
  const request = p.QueryRequest.create({
    window,
    source: {
      $case: "metric",
      value: {
        ...metric,
        aggregation: {
          function: { $case: "percentiles", value: { values: [0.5, 0.99] } },
        },
      },
    },
    filters: [{ label: "region", op: p.Predicate.NOT_LIKE, values: ["test%"] }],
    groupBy: ["region"],
    offset: { seconds: 3600 },
    ranking: {
      direction: p.Ranking_Direction.BOTTOM,
      by: p.Ranking_Score.PEAK,
      limit: 5,
      percentile: 0.99,
    },
    lttbMaxPoints: 100,
  });
  const parsed = adapter.query(
    p.QueryRequest.decode(p.QueryRequest.encode(request).finish()),
  );
  expect(parsed).toMatchObject({
    source: {
      kind: "metric",
      version: { mode: "all" },
      aggregation: { kind: "percentiles", values: [0.5, 0.99] },
    },
    offsetSeconds: 3600,
    filters: [{ label: "region", op: "not_like", values: ["test%"] }],
    ranking: { direction: "bottom", by: "peak", percentile: 0.99 },
    downsample: { method: "lttb", maxPointsPerSeries: 100 },
  });
  expect(() =>
    adapter.query({ ...request, offset: { seconds: 0, nanos: 1 } }),
  ).toThrow();
  expect(() =>
    adapter.query({ ...request, window: { ...window, seriesLimit: 0 } }),
  ).toThrow();
});

test("derived selections, zero-valued expressions, and empty results retain presence", () => {
  const derived = adapter.query(
    p.QueryRequest.create({
      window,
      source: { $case: "derived", value: { definitionId, version: 3 } },
    }),
  );
  expect(derived.source).toEqual({
    kind: "derived_metric",
    definitionId,
    version: { mode: "number", number: 3 },
  });
  const q = p.EquationRequest.create({
    window,
    inputs: [
      {
        slot: 0,
        definitionId,
        version: 1,
        aggregation: { function: { $case: "scalar", value: p.Scalar.COUNT } },
      },
    ],
    formula: {
      node: {
        $case: "binary",
        value: {
          op: p.Binary_Operator.SUBTRACT,
          left: { node: { $case: "input", value: 0 } },
          right: { node: { $case: "constant", value: 0 } },
        },
      },
    },
  });
  expect(
    adapter.equation(
      p.EquationRequest.decode(p.EquationRequest.encode(q).finish()),
    ).formulaAst,
  ).toEqual({
    kind: "binary",
    op: "-",
    left: { kind: "input", slot: 0 },
    right: { kind: "constant", value: 0 },
  });
  const events = Array.from(
    adapter.results(
      {
        apiVersion: "v1",
        from: derived.from,
        to: derived.to,
        source: { namespaceId, kind: "derived_metric", definitionId },
        series: [],
      },
      window,
    ),
  );
  expect(events.map((e) => e.event?.$case)).toEqual(["header", "summary"]);
  expect(events[1].event?.value).toEqual({ series: 0, points: 0 });
});

test("top values preserve empty category strings, gap boundaries and estimates", () => {
  const result = Array.from(
    adapter.results(
      {
        apiVersion: "v1",
        from: instant(window.start!).toISOString(),
        to: instant(window.end!).toISOString(),
        source: { namespaceId, kind: "metric", definitionId },
        series: [
          {
            sourceVersionId: definitionId,
            version: 1,
            measurement: { kind: "top_values", value: "" },
            labels: {},
            points: [
              {
                bucket: instant(window.start!).toISOString(),
                value: 5,
                estimate: { error: 1, total: 10 },
                breakBefore: true,
              },
            ],
          },
        ],
      },
      window,
    ),
  ).map((e) => p.Result.decode(p.Result.encode(e).finish()).event);
  expect(result[1]?.value).toMatchObject({
    measurement: { measurement: { $case: "topValues", value: "" } },
  });
  expect(result[2]?.value).toMatchObject({
    points: [
      { value: 5, estimate: { error: 1, total: 10 }, breakBefore: true },
    ],
  });
});

test("catalog message size is independent of history length", () => {
  const versions = Array.from({ length: 500 }, (_, i) => ({
    definitionId,
    sourceVersionId: definitionId,
    version: i + 1,
    granularitySeconds: 30,
    valueType: "numeric" as const,
    labels: [],
  }));
  const entry = adapter.definition(
    { id: namespaceId, name: "default", isDefault: true },
    {
      namespaceId,
      definitionId,
      currentVersion: 500,
      kind: "metric",
      name: "value",
      description: null,
      versions,
    },
  );
  expect(p.Definition.encode(entry).finish().length).toBeLessThan(512);
  expect(entry.details?.$case === "metric" && entry.details.value.version).toBe(
    500,
  );
});

import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import { parseQueryRequest, QueryValidationError } from "../query/contract";
import { ResourceLimitError } from "../errors/application-error";
import { boundedResult } from "../query/budget";

const integer = (minValue: number, maxValue: number) =>
  gs.integers({ minValue, maxValue });
const wireQuery = (q: p.QueryRequest) =>
  adapter.query(p.QueryRequest.decode(p.QueryRequest.encode(q).finish()));
const limits = { testCases: 2000 };

test("all protobuf millisecond instants round-trip including negative epochs", () =>
  hegel.test((tc) => {
    const ms = tc.draw(integer(-62135596800000, 253402300799999));
    const ts = timestamp(new Date(ms));
    expect(ts.nanos).toBeGreaterThanOrEqual(0);
    expect(ts.nanos).toBeLessThan(1e9);
    expect(+instant(ts)).toBe(ms);
  }, limits));

test("submillisecond windows never include the preceding boundary", () =>
  hegel.test((tc) => {
    const nanos =
      tc.draw(integer(0, 999)) * 1000000 + tc.draw(integer(1, 999999));
    const seconds = tc.draw(integer(-62135596800, 253402300799));
    expect(() => instant({ seconds, nanos })).toThrow(RangeError);
  }, limits));

const scalars = [
  p.Scalar.COUNT,
  p.Scalar.MIN,
  p.Scalar.MAX,
  p.Scalar.SUM,
  p.Scalar.AVG,
  p.Scalar.FIRST,
  p.Scalar.LAST,
  p.Scalar.VARIANCE,
  p.Scalar.STDDEV,
  p.Scalar.APPROX_DISTINCT,
] as const;
const instantFields = {
  from: instant(window.start!).toISOString(),
  to: instant(window.end!).toISOString(),
};
test(
  "catalog variants agree with the REST parser after real wire encoding",
  () =>
    hegel.test((tc) => {
      const mode = tc.draw(
        gs.sampledFrom(["current", "number", "all"] as const),
      );
      const n = tc.draw(integer(1, 4294967295));
      const version = mode === "number" ? { mode, number: n } : { mode };
      const kind = tc.draw(
        gs.sampledFrom([
          "scalar",
          "percentiles",
          "top_values",
          "derived",
        ] as const),
      );
      const scalar = tc.draw(gs.sampledFrom(scalars));
      const values = tc
        .draw(gs.arrays(integer(1, 999), { minSize: 1, maxSize: 8 }))
        .map((x) => x / 1000);
      const limit = tc.draw(integer(1, 20));
      const aggregation: p.Aggregation = {
        function:
          kind === "percentiles"
            ? { $case: "percentiles", value: { values } }
            : kind === "top_values"
              ? { $case: "topValues", value: limit }
              : { $case: "scalar", value: scalar },
      };
      const restAggregation =
        kind === "percentiles"
          ? { kind, values }
          : kind === "top_values"
            ? { kind, limit }
            : { kind: scalar.toLowerCase() };
      const derived = kind === "derived";
      const groupBy = tc.draw(
        gs.arrays(gs.text({ minSize: 1, maxSize: 12 }), {
          maxSize: 8,
          unique: true,
        }),
      );
      const op = tc.draw(
        gs.sampledFrom([
          p.Predicate.IN,
          p.Predicate.NOT_IN,
          p.Predicate.NOT_LIKE,
        ]),
      );
      const filter = {
        op,
        values: tc.draw(
          gs.arrays(gs.text({ maxSize: 10 }), {
            minSize: 1,
            maxSize: 5,
            unique: true,
          }),
        ),
        label: "region",
      };
      const seconds = tc.draw(integer(0, 366 * 86400));
      const range = tc.draw(gs.booleans());
      const req = p.QueryRequest.create({
        window: {
          ...window,
          timeMode: range ? p.TimeMode.RANGE : p.TimeMode.SERIES,
        },
        groupBy,
        filters: [filter],
        offset: { seconds },
        source: derived
          ? {
              $case: "derived",
              value: {
                definitionId,
                version: mode === "number" ? n : undefined,
              },
            }
          : {
              $case: "metric",
              value: {
                definitionId,
                aggregation,
                version: {
                  selection:
                    mode === "number"
                      ? { $case: mode, value: n }
                      : { $case: mode, value: {} },
                },
              },
            },
      });
      const parseRest = () =>
        parseQueryRequest({
          namespaceId,
          ...instantFields,
          timeMode: range ? "range" : "series",
          groupBy,
          filters: [{ ...filter, op: op.toLowerCase() }],
          offsetSeconds: seconds,
          source: derived
            ? {
                kind: "derived_metric",
                definitionId,
                version: mode === "number" ? version : { mode: "current" },
              }
            : {
                kind: "metric",
                definitionId,
                version,
                aggregation: restAggregation,
              },
        });
      if (mode === "number" && n > 0x7fffffff) {
        expect(parseRest).toThrow();
        expect(() => wireQuery(req)).toThrow();
      } else expect(wireQuery(req)).toEqual(parseRest());
    }, limits),
  30000,
);

test("request bounds include the endpoint and reject the adjacent value", () =>
  hegel.test((tc) => {
    const feature = tc.draw(
      gs.sampledFrom([
        "series",
        "points",
        "groups",
        "filters",
        "values",
        "levels",
        "categories",
        "days",
        "offset",
      ] as const),
    );
    const delta = tc.draw(integer(-1, 1));
    const threshold =
      {
        series: 1000,
        points: 50000,
        groups: 32,
        filters: 20,
        values: 50,
        levels: 8,
        categories: 20,
        days: 31 * 86400000,
        offset: 366 * 86400,
      }[feature] + delta;
    const names = (n: number) => Array.from({ length: n }, (_, i) => String(i));
    const q = p.QueryRequest.create({
      window,
      source: {
        $case: "metric",
        value: {
          definitionId,
          aggregation: {
            function:
              feature === "levels"
                ? {
                    $case: "percentiles",
                    value: {
                      values: names(threshold).map((x) => (Number(x) + 1) / 10),
                    },
                  }
                : {
                    $case: "topValues",
                    value: feature === "categories" ? threshold : 1,
                  },
          },
        },
      },
    });
    switch (feature) {
      case "series":
        q.window!.seriesLimit = threshold;
        break;
      case "points":
        q.window!.pointLimit = threshold;
        break;
      case "groups":
        q.groupBy = names(threshold);
        break;
      case "filters":
        q.filters = names(threshold).map((label) => ({
          label,
          op: p.Predicate.IN,
          values: ["x"],
        }));
        break;
      case "values":
        q.filters = [
          { label: "x", op: p.Predicate.IN, values: names(threshold) },
        ];
        break;
      case "days":
        q.window!.end = timestamp(
          new Date(+instant(window.start!) + threshold),
        );
        break;
      case "offset":
        q.offset = { seconds: threshold, nanos: 0 };
        break;
    }
    if (delta > 0) expect(() => wireQuery(q)).toThrow(QueryValidationError);
    else expect(wireQuery(q).namespaceId).toBe(namespaceId);
  }, limits));

test("sparse equation slots and noncommutative operands survive traversal", () =>
  hegel.test((tc) => {
    const [left, right] = tc.draw(gs.permutations([0, 1, 2, 3]));
    const [op, symbol] = tc.draw(
      gs.sampledFrom([
        [p.Binary_Operator.ADD, "+"],
        [p.Binary_Operator.SUBTRACT, "-"],
        [p.Binary_Operator.MULTIPLY, "*"],
        [p.Binary_Operator.DIVIDE, "/"],
      ] as const),
    );
    const inputs = [right, left].map((slot) => ({
      slot,
      definitionId,
      version: 1,
      aggregation: {
        function: { $case: "scalar" as const, value: p.Scalar.AVG },
      },
    }));
    const formula: p.Expression = {
      node: {
        $case: "binary",
        value: {
          op,
          left: { node: { $case: "input", value: left } },
          right: { node: { $case: "input", value: right } },
        },
      },
    };
    const q = p.EquationRequest.create({ window, inputs, formula });
    const parsed = adapter.equation(
      p.EquationRequest.decode(p.EquationRequest.encode(q).finish()),
    );
    expect(parsed.inputs.map((i) => i.slot)).toEqual([right, left]);
    expect(parsed.formulaAst).toEqual({
      kind: "binary",
      op: symbol,
      left: { kind: "input", slot: left },
      right: { kind: "input", slot: right },
    });
  }, limits));

test("analysis outputs and normalized operation metadata agree", () =>
  hegel.test((tc) => {
    const operation = tc.draw(
      gs.sampledFrom(["trend", "set", "slo", "correlation"] as const),
    );
    const trend = tc.draw(
      gs.sampledFrom([
        p.Trend_Output.LINE,
        p.Trend_Output.SLOPE,
        p.Trend_Output.TIME_TO_THRESHOLD,
      ]),
    );
    const set = tc.draw(
      gs.sampledFrom([
        p.SetOperation_Output.UNION,
        p.SetOperation_Output.DIFFERENCE,
        p.SetOperation_Output.INTERSECTION,
        p.SetOperation_Output.INTERSECTION_RATIO,
        p.SetOperation_Output.JACCARD,
      ]),
    );
    const slo = tc.draw(
      gs.sampledFrom([
        p.Slo_Output.BURN_RATE,
        p.Slo_Output.COMPLIANCE,
        p.Slo_Output.BUDGET_REMAINING,
      ]),
    );
    const objective = tc.draw(integer(1, 999)) / 1000;
    const threshold = tc.draw(integer(-100, 100));
    const op: p.Operation = {
      operation:
        operation === "trend"
          ? {
              $case: operation,
              value: {
                output: trend,
                threshold:
                  trend === p.Trend_Output.TIME_TO_THRESHOLD
                    ? threshold
                    : undefined,
              },
            }
          : operation === "set"
            ? {
                $case: operation,
                value: { output: set, identityDomain: " users " },
              }
            : operation === "slo"
              ? { $case: operation, value: { objective, output: slo } }
              : { $case: operation, value: {} },
    };
    const inputs = Array.from(
      { length: operation === "trend" ? 1 : 2 },
      (_, slot) => ({
        slot,
        version: 1,
        definitionId,
        aggregation: {
          function: {
            $case: "scalar" as const,
            value:
              operation === "set" ? p.Scalar.APPROX_DISTINCT : p.Scalar.COUNT,
          },
        },
      }),
    );
    const request = p.AnalysisRequest.create({ window, inputs, operation: op });
    const parsed = adapter.analysis(
      p.AnalysisRequest.decode(p.AnalysisRequest.encode(request).finish()),
    );
    const response = {
      apiVersion: "v1" as const,
      source: { kind: "analysis" as const, namespaceId },
      operation: parsed.operation,
      timeMode: "range" as const,
      ...instantFields,
      notices: [],
      series: [],
    };
    const header = Array.from(adapter.results(response, window))[0].event;
    expect(header?.$case).toBe("header");
    if (header?.$case === "header") {
      const normalized = header.value.operation?.operation;
      expect(normalized?.$case).toBe(operation);
      if (normalized?.$case === "set")
        expect(normalized.value.identityDomain).toBe("users");
      if (normalized?.$case === "slo")
        expect(normalized.value).toEqual({ objective, output: slo });
      if (normalized?.$case === "trend")
        expect(normalized.value.threshold).toBe(
          trend === p.Trend_Output.TIME_TO_THRESHOLD ? threshold : undefined,
        );
    }
  }, limits));

test("Grafana cells preserve missing values, numeric zero and labels", () =>
  hegel.test((tc) => {
    const values = tc.draw(
      gs.arrays(
        gs.oneOf(
          gs.just(null),
          gs.just(0),
          gs.floats({ allowNan: false, allowInfinity: false }),
        ),
        { minSize: 1, maxSize: 20 },
      ),
    );
    const label = tc.draw(
      gs.sampledFrom(["__proto__", "constructor", "toString", "π", "region"]),
    );
    const labels = { [label]: tc.draw(gs.text({ maxSize: 40 })) };
    const f = adapter.frame({
      name: "frame",
      refId: "A",
      length: values.length,
      fields: [
        { name: "v", type: "number", config: { unit: "ms" }, labels, values },
      ],
    });
    const field = p.Frame.decode(p.Frame.encode(f).finish()).fields[0];
    expect(field.labels).toEqual(labels);
    expect(field.values.map((x) => x.value ?? null)).toEqual(values);
  }, limits));

test("whole-result limit counts UTF-8 bytes including JSON framing", () => {
  for (const delta of [-1, 0, 1]) {
    const value = "é".repeat(4194302) + "x".repeat(2 + delta);
    if (delta > 0)
      expect(() => boundedResult(value)).toThrow(ResourceLimitError);
    else expect(Buffer.byteLength(boundedResult(value))).toBe(8388608 + delta);
  }
});

test("maximum response partitions preserve gaps and estimates", () => {
  for (const size of [0, 1, 2047, 2048, 2049, 50000]) {
    const points = Array.from({ length: size }, (_, i) => ({
      bucket: new Date(i * 1000).toISOString(),
      value: i,
      breakBefore: i % 7 === 0,
      estimate: { error: 0, total: 50000 },
    }));
    const series = {
      sourceVersionId: definitionId,
      version: 1,
      measurement: { kind: "top_values" as const, value: "" },
      labels: {},
      points,
    };
    const response = {
      apiVersion: "v1" as const,
      source: { namespaceId, kind: "metric" as const, definitionId },
      ...instantFields,
      series: size ? [series] : Array(1000).fill(series),
    };
    let index = 0;
    for (const event of adapter.results(response, window)) {
      const bytes = p.Result.encode(event).finish();
      expect(bytes.length).toBeLessThan(256 * 1024);
      const e = p.Result.decode(bytes).event;
      if (e?.$case === "chunk") {
        expect(e.value.points.length).toBeLessThanOrEqual(2048);
        for (const point of e.value.points) {
          expect([
            +instant(point.timestamp!),
            point.value,
            point.breakBefore,
            point.estimate?.total,
          ]).toEqual([index * 1000, index, index % 7 === 0, 50000]);
          index++;
        }
      }
      if (e?.$case === "summary")
        expect(e.value).toEqual({
          series: response.series.length,
          points: size,
        });
    }
    expect(index).toBe(size);
  }
});

test("Grafana ignores unfinished drafts from other modes", () =>
  hegel.test((tc) => {
    const sourceKind = tc.draw(
      gs.sampledFrom([p.Kind.METRIC, p.Kind.DERIVED_METRIC]),
    );
    const timeMode = tc.draw(
      gs.sampledFrom([p.TimeMode.RANGE, p.TimeMode.SERIES]),
    );
    const active = p.GrafanaRequest.create({
      window: { ...window, timeMode },
      refId: "A",
      sourceKind,
      definitionId,
      aggregations:
        sourceKind === p.Kind.METRIC
          ? [
              {
                aggregation: {
                  function: {
                    $case: "scalar",
                    value: tc.draw(gs.sampledFrom(scalars)),
                  },
                },
              },
            ]
          : [],
    });
    const draft = p.GrafanaRequest.create({
      ...active,
      inputs: [{ slot: tc.draw(integer(0, 3)) }],
      aggregations: sourceKind === p.Kind.METRIC ? active.aggregations : [{}],
      operation: {},
      expression: tc.draw(gs.text({ maxSize: 30 })),
    });
    expect(adapter.grafana(draft)).toEqual(adapter.grafana(active));
  }, limits));

test("unexpected tags cannot hide subsequent predicates at any message depth", () =>
  hegel.test((tc) => {
    const tag = tc.draw(
      gs.sampledFrom([0, 4, 12, 20, 28, 36, 44, 52, 60, 68, 76]),
    );
    const q = p.QueryRequest.create({
      window,
      source: {
        $case: "metric",
        value: {
          definitionId,
          aggregation: { function: { $case: "scalar", value: p.Scalar.SUM } },
        },
      },
    });
    const prefix = p.QueryRequest.encode(q).finish();
    const tail = p.QueryRequest.encode(
      p.QueryRequest.create({
        filters: [
          {
            label: "region",
            op: p.Predicate.IN,
            values: [tc.draw(gs.text({ maxSize: 18 }))],
          },
        ],
      }),
    ).finish();
    const insertion = tc.draw(
      gs.sampledFrom([[tag], [42, 1, tag], [42, 3, 10, 0, tag], [42, 1, 10]]),
    );
    expect(() =>
      p.QueryRequest.decode(
        Uint8Array.from([...prefix, ...insertion, ...tail]),
      ),
    ).toThrow();
  }, limits));

test("finite formula constants retain their exact double representation", () =>
  hegel.test((tc) => {
    const constant = tc.draw(
      gs.floats({ allowNan: false, allowInfinity: false }),
    );
    const node: p.Expression = { node: { $case: "constant", value: constant } };
    expect(
      p.Expression.decode(p.Expression.encode(node).finish()).node?.value,
    ).toBe(constant);
  }, limits));

test("number of formula nodes is bounded even for deep unary chains", () =>
  hegel.test((tc) => {
    const count = tc.draw(integer(1, 90));
    const slot = tc.draw(integer(0, 3));
    let formula: p.Expression = { node: { $case: "input", value: slot } };
    for (let i = 1; i < count; i++)
      formula = { node: { $case: "negate", value: formula } };
    const request = p.EquationRequest.create({
      window,
      inputs: [
        {
          slot,
          version: 1,
          definitionId,
          aggregation: { function: { $case: "scalar", value: p.Scalar.SUM } },
        },
      ],
      formula,
    });
    const decoded = p.EquationRequest.decode(
      p.EquationRequest.encode(request).finish(),
    );
    if (count > 64)
      expect(() => adapter.equation(decoded)).toThrow(QueryValidationError);
    else {
      let node = adapter.equation(decoded).formulaAst;
      for (let i = 1; i < count; i++) {
        if (node.kind !== "negate") throw Error("missing negate");
        node = node.operand;
      }
      expect(node).toEqual({ kind: "input", slot });
    }
  }, limits));

test("split singular messages preserve windows and pinned versions", () =>
  hegel.test((tc) => {
    const number = tc.draw(integer(1, 0xffffffff));
    const seriesLimit = tc.draw(integer(1, 1000));
    const first = p.QueryRequest.create({
      window: { seriesLimit },
      source: {
        $case: "metric",
        value: { version: { selection: { $case: "number", value: number } } },
      },
    });
    const second = p.QueryRequest.create({
      window,
      source: {
        $case: "metric",
        value: {
          definitionId,
          aggregation: { function: { $case: "scalar", value: p.Scalar.SUM } },
        },
      },
    });
    const split = p.QueryRequest.decode(
      Buffer.concat(
        [first, second].map((q) => p.QueryRequest.encode(q).finish()),
      ),
    );
    expect(split.window).toEqual({ ...window, seriesLimit });
    expect(split.source).toEqual({
      $case: "metric",
      value: {
        ...second.source!.value,
        version: { selection: { $case: "number", value: number } },
      },
    });
  }, limits));

test("UTF-8 replacement characters are distinct from invalid strings", () => {
  expect(() => p.QueryRequest.decode(Uint8Array.of(0x22, 1, 0xff))).toThrow();
  expect(
    p.QueryRequest.decode(Uint8Array.of(0x22, 3, 0xef, 0xbf, 0xbd)).groupBy,
  ).toEqual(["�"]);
});
test("version numbers must fit signed database integers", () => {
  const query = (version: number) =>
    wireQuery(
      p.QueryRequest.create({
        window,
        source: { $case: "derived", value: { definitionId, version } },
      }),
    );
  expect(query(2147483647).source.version).toEqual({
    mode: "number",
    number: 2147483647,
  });
  expect(() => query(2147483648)).toThrow(QueryValidationError);
});

test("length overflow cannot alias a valid low 32-bit length", () => {
  for (const tag of [0x22, 0x2a, 0x7a]) {
    // groupBy (string), filter (nested message), unknown length-delimited field
    expect(() =>
      p.QueryRequest.decode(Uint8Array.of(tag, 0x80, 0x80, 0x80, 0x80, 0x10)),
    ).toThrow("overflow");
  }
  expect(() =>
    p.Levels.decode(
      Uint8Array.of(10, 0x88, 0x80, 0x80, 0x80, 0x10, 0, 0, 0, 0, 0, 0, 0, 0),
    ),
  ).toThrow("overflow");
});

test("Grafana analysis requires consecutive input slots in order", () => {
  const request = (slots: number[]) =>
    adapter.grafana(
      p.GrafanaRequest.create({
        window,
        refId: "A",
        sourceKind: p.Kind.ANALYSIS,
        name: "test",
        inputs: slots.map((slot) => ({
          slot,
          definitionId,
          version: 1,
          aggregation: { function: { $case: "scalar", value: p.Scalar.COUNT } },
        })),
        operation: { operation: { $case: "correlation", value: {} } },
      }),
    );
  expect(request([0, 1]).kind).toBe("analysis");
  for (const slots of [
    [0, 0],
    [1, 0],
    [1, 1],
  ])
    expect(() => request(slots)).toThrow();
});

test("Grafana rejects all versions on an active derived metric", () => {
  const request = p.GrafanaRequest.create({
    window,
    refId: "A",
    definitionId,
    sourceKind: p.Kind.DERIVED_METRIC,
    version: metric.version,
  });
  expect(() => adapter.grafana(request)).toThrow();
  expect(adapter.grafana({ ...request, version: undefined })).toMatchObject({
    requests: [
      { source: { kind: "derived_metric", version: { mode: "current" } } },
    ],
  });
});

test("derived discovery preserves optional analysis metadata and version identity", () => {
  const ns = { id: namespaceId, name: "default", isDefault: true };
  for (const minimum of [60, 31 * 86400, 31 * 86400 + 1, 8621573100, 2 ** 60]) {
    for (const timeMode of [undefined, "series", "range"] as const) {
      const metadata = {
        status: "needs_review" as const,
        minimumGranularitySeconds: minimum,
        dimensions: [{ id: "d", name: "region" }],
        outputUnit: timeMode ? "ms" : null,
        formulaSummary: "a / b",
        dependencyIssues: [
          { slot: 1, alias: "b", issue: "superseded" as const },
        ],
        analysis: { timeMode, notices: ["notice"] },
      };
      const current = adapter.definition(ns, {
        ...metadata,
        kind: "derived_metric",
        namespaceId,
        definitionId,
        name: "rate",
        description: null,
        currentVersion: 3,
      });
      const historic = adapter.versionInfo(ns, definitionId, {
        ...metadata,
        version: 2,
        sourceVersionId: "historic",
      });
      const entry = p.Definition.decode(p.Definition.encode(current).finish());
      const version = p.VersionInfo.decode(
        p.VersionInfo.encode(historic).finish(),
      );
      expect(version).toMatchObject({
        version: 2,
        definitionId,
        sourceVersionId: "historic",
        namespace: ns,
      });
      expect(entry.currentVersion).toBe(3);
      for (const details of [entry.details, version.details]) {
        expect(details).toEqual({
          $case: "derived",
          value: {
            ...metadata,
            granularityExceedsRange: minimum > 31 * 86400,
            minimumGranularitySeconds:
              minimum > 31 * 86400 ? undefined : minimum,
            outputUnit: metadata.outputUnit ?? undefined,
            analysis: {
              timeMode:
                timeMode === "series"
                  ? p.TimeMode.SERIES
                  : timeMode === "range"
                    ? p.TimeMode.RANGE
                    : undefined,
              notices: ["notice"],
            },
          },
        });
      }
    }
  }
});

import { Timestamp } from "./generated/google/protobuf/timestamp";
import { Duration } from "./generated/google/protobuf/duration";
test("signed seconds reject tenth-byte overflow without losing negative values", () => {
  for (const codec of [Timestamp, Duration]) {
    const prefix = [8, ...Array(9).fill(255)];
    expect(codec.decode(Uint8Array.from([...prefix, 1])).seconds).toBe(-1);
    for (const last of [2, 3, 127])
      expect(() => codec.decode(Uint8Array.from([...prefix, last]))).toThrow(
        "overflow",
      );
  }
});

test("unknown varints must terminate before subsequent grouping tags", () => {
  const group = [34, 1, 97];
  const unknown = [120, ...Array(9).fill(128)];
  expect(
    p.QueryRequest.decode(Uint8Array.from([...unknown, 1, ...group])).groupBy,
  ).toEqual(["a"]);
  for (const byte of [128, 2])
    expect(() =>
      p.QueryRequest.decode(Uint8Array.from([...unknown, byte, ...group])),
    ).toThrow();
});

test("uint64 estimates reject overflow and preserve safe counts", () => {
  const counts = { error: 1, total: Number.MAX_SAFE_INTEGER };
  expect(p.Estimate.decode(p.Estimate.encode(counts).finish())).toEqual(counts);
  expect(
    p.FrameEstimate.decode(p.FrameEstimate.encode(counts).finish()),
  ).toMatchObject(counts);
  const overflow = [...Array(9).fill(128), 2];
  expect(() => p.Estimate.decode(Uint8Array.from([16, ...overflow]))).toThrow(
    "overflow",
  );
  expect(() =>
    p.FrameEstimate.decode(Uint8Array.from([24, ...overflow])),
  ).toThrow("overflow");
});

import { parseGrafanaQuery } from "../integrations/grafana-query";
test("active Grafana equation preserves formula, both offsets and ranking", () => {
  const expression = "A / B * 100";
  const inputs = [0, 1].map((slot) => ({
    slot,
    definitionId,
    version: slot + 1,
    groupBy: ["region"],
  }));
  const wire = p.GrafanaRequest.create({
    window: { ...window, bucket: { seconds: 60 } },
    refId: "A",
    sourceKind: p.Kind.INLINE_EQUATION,
    expression,
    inputs: inputs.map((i) => ({
      ...i,
      aggregation: { function: { $case: "scalar", value: p.Scalar.SUM } },
      offset: i.slot ? { seconds: 86400 } : undefined,
    })),
    offset: { seconds: 3600 },
    ranking: {
      direction: p.Ranking_Direction.BOTTOM,
      by: p.Ranking_Score.PEAK,
      limit: 3,
    },
  });
  const http = parseGrafanaQuery({
    ...instantFields,
    query: {
      namespaceId,
      refId: "A",
      sourceKind: "inline_equation",
      offsetSeconds: "1h",
      ranking: { direction: "bottom", by: "peak", limit: 3 },
      equation: {
        expression,
        bucketSeconds: "1m",
        inputs: inputs.map((i) => ({
          ...i,
          aggregation: { kind: "sum" },
          filters: [],
          offsetSeconds: i.slot ? "1d" : undefined,
        })),
      },
    },
  });
  const actual = adapter.grafana(
    p.GrafanaRequest.decode(p.GrafanaRequest.encode(wire).finish()),
  );
  if (actual.kind !== "equation" || http.kind !== "equation")
    throw Error("expected equation");
  expect(actual.request).toEqual(http.request);
  expect(actual.request).toMatchObject({
    offsetSeconds: 3600,
    ranking: { direction: "bottom", by: "peak", limit: 3 },
    inputs: [
      { slot: 0, version: { number: 1 } },
      { slot: 1, version: { number: 2 }, offsetSeconds: 86400 },
    ],
  });
});

test("derived points retain their immutable version and resolved bucket on the wire", () => {
  const sourceVersionId = "33333333-3333-4333-8333-333333333333";
  const from = instant(window.start!).toISOString();
  const events = Array.from(
    adapter.results(
      {
        apiVersion: "v1",
        from,
        to: instant(window.end!).toISOString(),
        bucketSeconds: 90,
        source: { namespaceId, kind: "derived_metric", definitionId },
        series: [
          {
            sourceVersionId,
            version: 3,
            measurement: { kind: "derived" },
            labels: { region: "us" },
            points: [
              { bucket: from, value: 0 },
              {
                bucket: new Date(Date.parse(from) + 90000).toISOString(),
                value: 1.25,
              },
            ],
          },
        ],
      },
      window,
    ),
    (e) => p.Result.decode(p.Result.encode(e).finish()).event,
  );
  expect(events).toMatchObject([
    {
      $case: "header",
      value: {
        bucket: { seconds: 90, nanos: 0 },
        source: { kind: p.Kind.DERIVED_METRIC, definitionId },
      },
    },
    {
      $case: "series",
      value: {
        sourceVersionId,
        version: 3,
        measurement: { measurement: { $case: "derived" } },
        pointCount: 2,
      },
    },
    { $case: "chunk", value: { points: [{ value: 0 }, { value: 1.25 }] } },
    { $case: "summary", value: { series: 1, points: 2 } },
  ]);
});
