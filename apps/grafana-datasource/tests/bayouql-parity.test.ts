import { expect, mock, test } from "bun:test";
import * as hegel from "@hegeldev/hegel";
import * as gs from "@hegeldev/hegel/generators";
import type { ScopedVars } from "@grafana/data";
import { parseAnalysisRequest } from "../../web/lib/query/analysis-contract";
import { parseQueryRequest } from "../../web/lib/query/contract";
import { parseChartEquationRequest } from "../../web/lib/query/equation-contract";
import {
  builderFixtures, definitions, derivedId, historicalDerived, namespace, numericId, templateValues,
} from "../../../specs/bayouql/conformance/builder-targets";
import { demoDefinitions, demoPanels } from "../../../specs/bayouql/conformance/demo-targets";
import { compileBayouQL, formatBayouQL, normalizeBayouQLTarget, type BayouQLCatalog, type BayouQLResult } from "../src/dsl";
import type { DashboardRequest, ResultEvent } from "../src/grpc";
import { BayouTemplating } from "../src/templating";
import type { BayouEquationInput, BayouFunction, BayouQuery } from "../src/types";
import { templateService } from "./template-service";

mock.module("@grafana/data", () => ({ DataSourceApi: class { constructor(_: unknown) {} }, CustomVariableSupport: class { getType() { return "custom"; } } }));
mock.module("../src/variable-editor", () => ({ VariableQueryEditor: () => null }));
mock.module("@grafana/runtime", () => ({ getTemplateSrv: () => ({ replace: (value: string) => value, getVariables: () => [] }), getBackendSrv: () => { throw new Error("test must inject the backend service"); } }));

const from = new Date("2027-01-15T08:00:00Z");
const to = new Date("2027-01-15T09:00:00Z");
const range = { from: { toDate: () => from }, to: { toDate: () => to } };
type Transport = "http" | "grpc";
type Request = { url: string; method: string; data?: unknown };

async function recordDashboardQuery(targets: BayouQuery[], transport: Transport, scopedVars?: ScopedVars) {
  const { BayouDataSource } = await import("../src/datasource");
  const posts: { url: string; body: unknown }[] = [];
  const grpc = transport === "grpc";
  const datasource = new BayouDataSource({ uid: "bayou parity", jsonData: { grpcUrl: grpc ? "http://bayou:9090" : undefined, excludeInProgress: true } }, {
    async datasourceRequest<T>({ url, method, data }: Request) {
      if (method === "GET") return { data: { namespaces: [namespace] } as T };
      expect(method).toBe("POST");
      // Capture the actual Grafana request, after request building and, for
      // resources, protobuf-JSON encoding. Serialization drops optional undefined fields.
      posts.push({ url, body: JSON.parse(JSON.stringify(data)) });
      if (grpc) {
        const { window } = data as { window: { start: string; end: string; timeMode?: "SERIES" | "RANGE"; bucket?: string } };
        const events: ResultEvent[] = [{ header: { ...window, timeMode: window.timeMode ?? "SERIES", bucket: window.bucket ?? "60s", notices: [] } },
          { summary: { series: 0, points: 0 } }];
        return { data: events as T };
      }
      const body = data as DashboardRequest;
      const parsed = "source" in body ? parseQueryRequest(body) : "operation" in body ? parseAnalysisRequest(body) : parseChartEquationRequest(body);
      const source = "source" in parsed ? parsed.source : { namespaceId: parsed.namespaceId, kind: "operation" in parsed ? "analysis" : "inline_equation" };
      return { data: { ...parsed, source, apiVersion: "v1", bucketSeconds: parsed.bucketSeconds ?? 60, notices: [], series: [] } as T };
    },
  }, templateService(templateValues));
  const result = await datasource.query({ targets, range, maxDataPoints: 317, scopedVars });
  return { result, posts };
}

async function recordDashboardPosts(targets: BayouQuery[], transport: Transport, scopedVars?: ScopedVars) {
  const { result, posts } = await recordDashboardQuery(targets, transport, scopedVars);
  expect(result).toEqual({ data: [] });
  return posts;
}

const builderCatalog: BayouQLCatalog = { namespaces: [namespace], definitions };
const demoCatalog: BayouQLCatalog = { namespaces: [namespace], definitions: demoDefinitions };

function unwrap<T>(result: BayouQLResult<T>, text?: string): T {
  if (result.ok) return result.value;
  throw new Error(`${result.diagnostics.map(d => `${d.span.start}–${d.span.end}: ${d.message}`).join("\n")}${text ? `\n${text}` : ""}`);
}

async function compileTarget(text: string, refId: string, catalog: BayouQLCatalog, scopedVars?: ScopedVars): Promise<BayouQuery> {
  const target = unwrap(await compileBayouQL(text, {
    namespaces: catalog.namespaces,
    getDefinitions: namespaceId => namespaceId === namespace.id ? catalog.definitions : [],
    getDerivedVersions: (namespaceId, definitionId) => namespaceId === namespace.id && definitionId === derivedId ? [historicalDerived] : [],
    templating: new BayouTemplating(templateService(templateValues), scopedVars),
  }), text);
  // Grafana's target slot is outside the BayouQL contract.
  return { ...target, refId };
}

async function roundTrip(target: BayouQuery, catalog: BayouQLCatalog, scopedVars?: ScopedVars): Promise<BayouQuery> {
  const original = structuredClone(target);
  const text = unwrap(formatBayouQL(target, { catalog }));
  const compiled = await compileTarget(text, target.refId, catalog, scopedVars);
  expect(normalizeBayouQLTarget(compiled)).toEqual(normalizeBayouQLTarget(original));
  expect(unwrap(formatBayouQL(compiled, { catalog }))).toBe(text);
  expect(target).toEqual(original);
  return compiled;
}

async function expectOrderedPosts(builder: BayouQuery[], compiled: BayouQuery[], requests: number, scopedVars?: ScopedVars) {
  for (const transport of ["http", "grpc"] as const) {
    const before = await recordDashboardPosts(builder, transport, scopedVars);
    expect(before).toHaveLength(requests);
    expect(await recordDashboardPosts(compiled, transport, scopedVars)).toEqual(before);
  }
}

const conformanceDir = new URL("../../../specs/bayouql/conformance/", import.meta.url);
for (const { name, target, requests, scopedVars, hasGolden } of builderFixtures) {
  test(`Builder → BayouQL preserves ordered requests: ${name}`, async () => {
    const compiled = await roundTrip(target, builderCatalog, scopedVars);
    await expectOrderedPosts([target], [compiled], requests, scopedVars);
  });
  if (hasGolden) {
    test(`hand-authored BayouQL agrees with Builder: ${name}`, async () => {
      const golden = Bun.file(new URL(`${name}.bayouql`, conformanceDir));
      const compiled = await compileTarget(await golden.text(), target.refId, builderCatalog, scopedVars);
      expect(normalizeBayouQLTarget(compiled)).toEqual(normalizeBayouQLTarget(target));
      await expectOrderedPosts([target], [compiled], requests, scopedVars);
    });
  }
}

for (const { name, targets, requests, scopedVars } of demoPanels) {
  test(`provisioned panel preserves ordered requests: ${name}`, async () => {
    const compiled = await Promise.all(targets.map(target => roundTrip(target, demoCatalog, scopedVars)));
    await expectOrderedPosts(targets, compiled, requests, scopedVars);
  });
}

test("persisted compiled filters keep late scoped selections literal and refuse oversized or empty expansions", async () => {
  const { target } = builderFixtures.find(fixture => fixture.name === "templates-with-dynamic-selectors-and-repeated-panel")!;
  const compiled = await roundTrip(target, builderCatalog);
  const saved: BayouQuery = JSON.parse(JSON.stringify(compiled));

  // Grafana's formatter yields selected options for default Include All, or
  // a scalar for a customized All value. Neither is BayouQL source text.
  for (const selection of [["us-east", 'quote" } select avg()'], "*%_"] as const) {
    const scopedVars = { region: { value: selection } };
    await expectOrderedPosts([target], [saved], 1, scopedVars);
    const [post] = await recordDashboardPosts([saved], "http", scopedVars);
    const options = typeof selection === "string" ? [selection] : selection;
    expect(post!.body).toMatchObject({ filters: [{ label: "platform", op: "in", values: templateValues.platform },
      { label: "region", op: "not_in", values: [...options.map(value => `prefix-${value}-suffix`), JSON.stringify(selection), ""] }] });
  }

  for (const [selection, message] of [[[], "has no selected values"],
    [Array.from({ length: 51 }, (_, index) => `region-${index}`), "more than 50 values"]] as const) {
    for (const transport of ["http", "grpc"] as const) {
      const scopedVars = { region: { value: selection } };
      const before = await recordDashboardQuery([target], transport, scopedVars);
      expect(before.result.error?.message).toContain(message);
      expect(before.posts).toEqual([]);
      expect(await recordDashboardQuery([saved], transport, scopedVars)).toEqual(before);
    }
  }
});

const literalValue = gs.text({ alphabet: 'azé雪💠,"\\%_{}\n\t\0', maxSize: 24 });
const offsetValue = gs.sampledFrom([undefined, 5, "1.5h", "$delay", "1w"]);
const timeMode = gs.sampledFrom(["series", "range"] as const);

function generatedMetric(tc: hegel.TestCase): BayouQuery {
  const groups = tc.draw(gs.permutations(["region", "platform", "mode"]), "labels");
  const kind = tc.draw(gs.sampledFrom(["sum", "avg", "max", "count", "variance", "last"] as const), "scalar");
  const levels = tc.draw(gs.arrays(gs.sampledFrom([0.5, 0.75, 0.9, 0.95, 0.99, 0.999]), { minSize: 1, maxSize: 6, unique: true }), "percentiles")
    .sort((a, b) => a - b); // Builder keeps selected percentiles ascending.
  const mode = tc.draw(timeMode, "time mode");
  const functions: BayouFunction[] = [
    { kind, groupBy: tc.draw(gs.subsequences(groups), "scalar grouping") },
    { kind: "percentiles", values: levels, groupBy: groups, ranking: {
      direction: tc.draw(gs.sampledFrom(["top", "bottom"] as const)), limit: tc.draw(gs.integers({ minValue: 1, maxValue: 100 })),
      by: mode === "range" ? "range" : tc.draw(gs.sampledFrom(["peak", "latest"] as const)), percentile: tc.draw(gs.sampledFrom(levels)),
    } },
  ];
  return {
    refId: "M", namespaceId: namespace.id, definitionId: numericId, timeMode: mode,
    bucketSeconds: tc.draw(gs.sampledFrom([undefined, 5, "5m", "$granularity"])),
    sampling: tc.draw(gs.sampledFrom(["auto", "off"] as const)), offsetSeconds: tc.draw(offsetValue),
    version: tc.draw(gs.sampledFrom([undefined, { mode: "current" }, { mode: "all" }, { mode: "number", number: 1 }] as const)),
    aggregations: tc.draw(gs.permutations(functions), "function order"),
    filters: [{ label: "region", op: tc.draw(gs.sampledFrom(["in", "not_in"] as const)),
      values: tc.draw(gs.arrays(literalValue, { minSize: 1, maxSize: 5, unique: true }), "filter literals") }],
  };
}

function generatedFormula(tc: hegel.TestCase): BayouQuery {
  const slots = tc.draw(gs.permutations([0, 1, 2, 3]), "input order").slice(0, tc.draw(gs.integers({ minValue: 1, maxValue: 4 }), "inputs"));
  const inputs = slots.map((slot, index): BayouEquationInput => ({
    slot, definitionId: numericId, version: tc.draw(gs.integers({ minValue: 1, maxValue: 2 })),
    aggregation: tc.draw(gs.sampledFrom([{ kind: "sum" }, { kind: "count" }, { kind: "percentiles", values: [0.95] }] as BayouEquationInput["aggregation"][])),
    groupBy: index === 0 ? ["region", "platform"] : tc.draw(gs.subsequences(["region", "platform"])),
    filters: [{ label: "region", op: "in", values: ["$region", tc.draw(literalValue)] }], offsetSeconds: tc.draw(offsetValue),
  }));
  const aliases = slots.map(slot => String.fromCharCode(65 + slot));
  return { refId: "F", namespaceId: namespace.id, sourceKind: "inline_equation", timeMode: tc.draw(timeMode),
    equation: { inputs, expression: `-(${aliases.join(" - ")}) / $multiplier`, bucketSeconds: "$granularity", name: tc.draw(literalValue) },
  };
}

test("generated Builder metric projections preserve ordered requests across a BayouQL round trip", async () => {
  await hegel.testAsync(async tc => {
    const target = generatedMetric(tc);
    await expectOrderedPosts([target], [await roundTrip(target, builderCatalog)], 2);
  });
});

test("generated Builder formula slot orders preserve ordered requests across a BayouQL round trip", async () => {
  await hegel.testAsync(async tc => {
    const target = generatedFormula(tc);
    await expectOrderedPosts([target], [await roundTrip(target, builderCatalog)], 1);
  });
});
