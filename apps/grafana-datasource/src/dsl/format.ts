import type { SeriesRanking } from "../../../web/lib/query/ranking";
import { formatOffset, parseOffsetDuration } from "../../../web/lib/query/offset";
import { bucketSeconds } from "../interval";
import { hasTemplate, isSelectorUuid } from "../templating";
import type { BayouAggregation, BayouEquationInput, BayouFilter, BayouQuery, BayouSourceKind, BayouVersion } from "../types";
import type { BayouQLCatalog } from "./bind";
import { bareVariable, BayouQLFailure, parseBayouQL, type BayouQLResult } from "./syntax";

export type BayouQLFormatOptions = { catalog?: BayouQLCatalog; identity?: "name" | "id"; currentInputSlots?: ReadonlySet<number> };
type ActiveTarget = Omit<BayouQuery, "refId" | "hide">;
const distinct = <T>(items: T[] = []): T[] => [...new Set(items)];
const complete = (items: BayouFilter[] = []): BayouFilter[] => items.filter(item => item.label && item.values.length).map(({ label, op, values }) => ({ label, op, values: distinct(values) }));
const aggregate = (fn: BayouAggregation): BayouAggregation => fn.kind === "percentiles" ? { kind: fn.kind, values: distinct(fn.values).sort((a, b) => a - b) }
  : fn.kind === "top_values" ? { kind: fn.kind, limit: fn.limit } : { kind: fn.kind };
const sameId = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
const quote = (value: string) => JSON.stringify(value);
const text = (value: string) => bareVariable.test(value) ? value : quote(value);
const fieldDuration = (value: number | string | undefined, offset = false) => typeof value === "string" && hasTemplate(value) ? value : offset ? parseOffsetDuration(value) : bucketSeconds(value);
const withDuration = <K extends string>(key: K, value: number | string | undefined) => value === undefined ? {} : { [key]: value };

/** Ignore inactive Builder drafts and panel state; retain ordered, templated active fields. */
export function normalizeBayouQLTarget(query: BayouQuery): ActiveTarget {
  const kind = query.sourceKind ?? "metric";
  const timeMode = query.timeMode ?? "series";
  const range = timeMode === "range";
  const rank = (ranking?: SeriesRanking) => ranking && { ...ranking, by: range ? "range" as const : ranking.by };
  const offset = kind === "analysis" ? undefined : fieldDuration(query.offsetSeconds, true);
  const sampling = !range && kind !== "analysis" && query.sampling === "off" && (kind !== "metric" || query.aggregations?.some(fn => fn.kind !== "top_values"));
  const common: ActiveTarget = { namespaceId: query.namespaceId, sourceKind: kind, timeMode, ...withDuration("offsetSeconds", offset), ...(sampling ? { sampling: "off" } : {}) };
  const input = (item: BayouEquationInput): BayouEquationInput => ({
    slot: item.slot, definitionId: item.definitionId, version: item.version, aggregation: item.aggregation, groupBy: distinct(item.groupBy), filters: complete(item.filters),
    ...withDuration("offsetSeconds", fieldDuration(item.offsetSeconds, true)),
  });
  if (kind === "analysis" || kind === "inline_equation") {
    const mode = kind === "analysis" ? query.analysis : query.equation;
    if (!mode) return common;
    const fields = { inputs: mode.inputs.map(input), ...withDuration("bucketSeconds", range ? undefined : fieldDuration(mode.bucketSeconds)), ...(mode.name === undefined ? {} : { name: mode.name }) };
    if (kind === "analysis" && query.analysis) return { ...common, analysis: { ...fields, operation: query.analysis.operation } };
    return { ...common, equation: { ...fields, expression: query.equation!.expression.trim() }, ...(query.ranking ? { ranking: rank(query.ranking) } : {}) };
  }
  const version = kind === "derived_metric" && query.version?.mode === "all" ? undefined : query.version;
  const source = { ...common, definitionId: query.definitionId, version: version ?? { mode: "current" as const }, filters: complete(query.filters),
    ...withDuration("bucketSeconds", range ? undefined : fieldDuration(query.bucketSeconds)) };
  if (kind === "derived_metric") return { ...source, groupBy: distinct(query.groupBy), ...(query.ranking ? { ranking: rank(query.ranking) } : {}) };
  return { ...source, aggregations: (query.aggregations ?? []).map(fn => ({ ...aggregate(fn), groupBy: distinct(fn.groupBy), ...(fn.ranking ? { ranking: rank(fn.ranking) } : {}) })) };
}

function missing(message: string): never { throw new BayouQLFailure(message, { start: 0, end: 0 }); }
function selector(value: string | undefined, name: string | undefined, subject: string): string {
  if (!value) missing(`Choose ${subject} in Builder or enter it in Code`);
  if (hasTemplate(value)) return bareVariable.test(value) ? value : `id(${quote(value)})`;
  if (!isSelectorUuid(value)) missing(`Expected a UUID for ${subject}`);
  return name === undefined ? `id(${quote(value)})` : quote(name);
}
function uniqueName<T>(items: readonly T[], id: string, identify: (item: T) => string, name: (item: T) => string): string | undefined {
  const target = items.find(item => sameId(identify(item), id));
  if (!target) return;
  const result = name(target);
  if (result && items.filter(item => name(item) === result).length === 1) return result;
}
const version = (value: BayouVersion) => `@${value.mode === "number" ? value.number : value.mode}`;
function predicates(items: BayouFilter[] = []) {
  if (!items.length) return "";
  return ` {${items.map(({ label, op, values }) => {
    if (op === "not_like") missing("not_like is not supported in BayouQL or Builder");
    return `${text(label)} ${op === "in" ? "in" : "not in"} (${values.map(text).join(", ")})`;
  }).join(", ")}}`;
}
const group = (items: string[] = []) => items.length ? ` by (${items.map(text).join(", ")})` : "";
const ranking = (value?: SeriesRanking) => value ? ` ${value.direction} ${value.limit} by ${value.by}${value.percentile === undefined ? "" : ` at ${value.percentile}`}` : "";
const aggregation = (value: BayouAggregation) => `${value.kind}(${value.kind === "percentiles" ? value.values.join(", ") : value.kind === "top_values" ? value.limit : ""})`;
const duration = (value: number | string) => typeof value === "number" ? formatOffset(value) : text(value);
const offset = (value?: number | string) => value === undefined ? "" : ` offset ${duration(value)}`;

export function formatBayouQL(target: BayouQuery, options: BayouQLFormatOptions = {}): BayouQLResult<string> {
  try {
    const query = normalizeBayouQLTarget(target);
    const catalog = options.identity === "id" ? undefined : options.catalog;
    const namespaceId = query.namespaceId;
    const namespaceName = catalog && namespaceId && uniqueName(catalog.namespaces, namespaceId, item => item.id, item => item.name);
    const namespace = selector(namespaceId, namespaceName || undefined, "a namespace");
    const definition = (id: string | undefined, kind: BayouSourceKind) => {
      const candidates = catalog && id && namespaceId && !hasTemplate(namespaceId) ? catalog.definitions.filter(item => item.kind === kind && sameId(item.namespaceId, namespaceId)) : [];
      const name = id && uniqueName(candidates, id, item => item.definitionId, item => item.name);
      return selector(id, name || undefined, kind === "metric" ? "a metric" : "a saved derived metric");
    };
    const lines = [`namespace ${namespace}`];
    let interval = query.bucketSeconds;
    let name: string | undefined;
    if (query.sourceKind === "analysis" || query.sourceKind === "inline_equation") {
      const mode = query.sourceKind === "analysis" ? query.analysis : query.equation;
      if (!mode?.inputs.length) missing("Choose at least one configured input before formatting");
      for (const input of mode.inputs) {
        if (!input.version) missing("Choose a numbered version for each input before formatting");
        const inputVersion = options.currentInputSlots?.has(input.slot) ? "current" : input.version;
        lines.push(`let ${String.fromCharCode(65 + input.slot)} = metric ${definition(input.definitionId, "metric")} @${inputVersion}${predicates(input.filters)} select ${aggregation(input.aggregation)}${group(input.groupBy)}${offset(input.offsetSeconds)}`);
      }
      if (query.sourceKind === "analysis") {
        const op = query.analysis!.operation;
        if (op.kind === "trend") {
          if (op.output === "time_to_threshold" && op.threshold === undefined) missing("Choose a trend threshold before formatting");
          lines.push(`analysis trend(A) ${op.output}${op.output === "time_to_threshold" ? ` threshold ${op.threshold}` : ""}`);
        } else if (op.kind === "slo") lines.push(`analysis slo(A, B) ${op.output} objective ${op.objective}`);
        else if (op.kind === "set") lines.push(`analysis set(A, B) ${op.output}${op.identityDomain === undefined ? "" : ` identity ${text(op.identityDomain)}`}`);
        else lines.push("analysis correlation(A, B)");
      } else lines.push(`formula ${query.equation!.expression}${ranking(query.ranking)}`);
      interval = mode.bucketSeconds;
      name = mode.name;
    } else if (query.sourceKind === "derived_metric") {
      lines.push(`derived ${definition(query.definitionId, "derived_metric")} ${version(query.version!)}${predicates(query.filters)}${group(query.groupBy)}${ranking(query.ranking)}`);
    } else {
      if (!query.aggregations?.length) missing("Choose at least one metric function before formatting");
      lines.push(`metric ${definition(query.definitionId, "metric")} ${version(query.version!)}${predicates(query.filters)}`);
      lines.push(`select ${query.aggregations.map(fn => `${aggregation(fn)}${group(fn.groupBy)}${ranking(fn.ranking)}`).join(", ")}`);
    }
    lines.push(`${query.timeMode === "range" ? "range" : `every ${interval === undefined ? "auto" : duration(interval)}`}${offset(query.offsetSeconds)}${name === undefined ? "" : ` legend ${text(name)}`}${query.sampling === "off" ? " sampling off" : ""}`);
    const output = lines.join("\n");
    const parsed = parseBayouQL(output);
    if (!parsed.ok) return parsed;
    if (query.sourceKind === "inline_equation") {
      const { body } = parsed.value;
      const originalRank = query.ranking;
      if (body.kind !== "inline_equation" || body.expression.value !== query.equation!.expression ||
          body.ranking?.value.direction !== originalRank?.direction || body.ranking?.value.limit !== originalRank?.limit ||
          body.ranking?.value.by !== originalRank?.by || body.ranking?.value.percentile !== originalRank?.percentile) {
        missing("Formula must contain only an arithmetic expression; set ranking separately");
      }
    }
    return { ok: true, value: output };
  } catch (error) {
    return { ok: false, diagnostics: [error instanceof BayouQLFailure ? error.diagnostic() : { message: error instanceof Error ? error.message : "Unable to format target", span: { start: 0, end: 0 } }] };
  }
}
