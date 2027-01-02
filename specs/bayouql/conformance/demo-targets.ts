import type { ScopedVars } from "@grafana/data";
import type { BayouDefinitionMetadata, BayouLabelDeclaration, BayouQuery } from "../../../apps/grafana-datasource/src/types";
import { derivedVersion, metricDefinition, namespace } from "./builder-targets";
// @ts-expect-error The production demo provisioner is an untyped JavaScript script.
import { buildDemoDashboards } from "../../../scripts/demo-dashboards.mjs";
// @ts-expect-error The production demo seeds are untyped JavaScript data.
import { EQUATIONS, METRICS } from "../../../scripts/demo-game.mjs";

type DemoMetric = { name: string; valueType: "numeric" | "string"; labels: BayouLabelDeclaration[] };
type DemoEquation = { name: string; outputUnit: string };
type DemoPanel = { id: number; repeat?: string; targets?: BayouQuery[] };
const demoId = (number: number) => `ab000001-0000-4000-8000-${String(number).padStart(12, "0")}`;
const metrics = (METRICS as DemoMetric[]).map((metric, index) =>
  metricDefinition(demoId(index + 1), metric.name, metric.valueType, metric.labels, [1]));
const equations = (EQUATIONS as DemoEquation[]).map((equation, index): BayouDefinitionMetadata => {
  const definitionId = demoId(metrics.length + index + 1);
  const version = derivedVersion(definitionId, 1, ["region", "platform"]);
  return { ...version, kind: "derived_metric", namespaceId: namespace.id, definitionId, name: equation.name,
    description: null, currentVersion: version.version, outputUnit: equation.outputUnit };
});
export const demoDefinitions = [...metrics, ...equations];
const catalog = {
  metrics: Object.fromEntries(metrics.map(metric => [metric.name, { id: metric.definitionId, version: metric.currentVersion }])),
  equations: Object.fromEntries(equations.map(equation => [equation.name, { id: equation.definitionId }])),
};
const dashboards = buildDemoDashboards(namespace.id, catalog) as { uid: string; panels: DemoPanel[] }[];

// Keep these targets tied to provisioning, so added panels and changed saved shapes enter parity coverage.
export const demoPanels = dashboards.flatMap(({ uid, panels }) => panels.flatMap(({ id, targets, repeat }) => {
  if (!targets?.length) return [];
  const scopedVars: ScopedVars = repeat === "region" ? { region: { value: "eu-west", text: "EU West" } } : {};
  return [{ name: `${uid}/panel-${id}`, targets, scopedVars,
    requests: targets.reduce((total, target) => total + (target.sourceKind === "metric" ? target.aggregations!.length : 1), 0) }];
}));
