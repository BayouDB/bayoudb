import { MAX_VERSION } from "../../../web/lib/query/contract";
import { parseOffsetDuration } from "../../../web/lib/query/offset";
import { MAX_ANALYSIS_LEGEND_LENGTH, MAX_FORMULA_LEGEND_LENGTH } from "../alert-contract";
import { bucketSeconds } from "../interval";
import { selectedVersions } from "../metadata";
import { queryValidationMessage, TargetValidationError, validateChartTarget, validateDerivedTarget, validateMetricTarget, validateMetricVersions } from "../target-validation";
import { hasTemplate, isSelectorUuid, type BayouTemplating } from "../templating";
import type { BayouDefinitionMetadata, BayouDerivedVersionMetadata, BayouEquationInput, BayouFilter, BayouFunction, BayouMetricVersionMetadata, BayouNamespaceSummary, BayouQuery, BayouSourceKind } from "../types";
import { BayouQLFailure, type BayouQLAst, type BayouQLResult, type BayouQLSpan, type ChartFunction, type Input, type Located, type Predicate, type Selector } from "./syntax";

export type BayouQLCatalog = {
  namespaces: readonly BayouNamespaceSummary[];
  definitions: readonly BayouDefinitionMetadata[];
};
type MaybePromise<T> = T | Promise<T>;
export type BayouQLBindingContext = {
  namespaces: readonly BayouNamespaceSummary[];
  getDefinitions(namespaceId: string): MaybePromise<readonly BayouDefinitionMetadata[]>;
  getDerivedVersions?(namespaceId: string, definitionId: string): MaybePromise<readonly BayouDerivedVersionMetadata[]>;
  templating?: Pick<BayouTemplating, "query">;
  priorCatalog?: BayouQLCatalog;
};
const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const distinct = <T>(values: T[]): T[] => [...new Set(values)];
const labels = (items: Located<string>[]) => distinct(items.map(item => item.value));
const filters = (items: Predicate[]): BayouFilter[] => items.map(item => ({ label: item.label.value, op: item.op, values: labels(item.values) }));

function checked<T>(span: BayouQLSpan, action: () => T): T {
  try { return action(); }
  catch (error) {
    if (error instanceof BayouQLFailure) throw error;
    throw new BayouQLFailure(queryValidationMessage(error), span);
  }
}
function fail(message: string, span: BayouQLSpan): never { throw new BayouQLFailure(message, span); }
function duration(item: Located<number | string> | undefined, offset = false) {
  if (item === undefined) return;
  const { value, span } = item;
  if (typeof value === "string" && hasTemplate(value)) return value;
  if (typeof value === "string" && !value.trim()) fail("Expected a non-empty duration", span);
  return checked(span, () => offset ? parseOffsetDuration(value) : bucketSeconds(value));
}
function select<T>(selector: Selector, resolved: string, candidates: readonly T[], previous: readonly T[], key: (candidate: T) => string, name: (candidate: T) => string, description: string): T {
  const matches = candidates.filter(candidate => selector.kind === "name" ? name(candidate) === selector.value : sameId(key(candidate), resolved));
  if (!matches.length) fail(`Unavailable ${description}: ${JSON.stringify(resolved)}`, selector.span);
  if (matches.length > 1) fail(`Ambiguous ${description}: ${JSON.stringify(resolved)}; use id("…")`, selector.span);
  if (selector.kind === "name" && previous.some(candidate => name(candidate) === selector.value && !sameId(key(candidate), key(matches[0]!)))) {
    fail(`This ${description} name now identifies a different source; select it explicitly with id("…")`, selector.span);
  }
  return matches[0]!;
}
function chartFunction(fn: ChartFunction): BayouFunction {
  const source = fn.aggregation.value;
  const aggregation = source.kind === "percentiles" ? { ...source, values: distinct(source.values).sort((a, b) => a - b) } : source;
  const ranking = fn.ranking?.value;
  return { ...aggregation, groupBy: labels(fn.groupBy), ...(ranking ? { ranking } : {}) };
}
function validate(action: () => void, span: (error: TargetValidationError) => BayouQLSpan) {
  try { action(); }
  catch (error) {
    if (!(error instanceof TargetValidationError)) throw error;
    fail(error.message, span(error));
  }
}

function labelSpan(error: TargetValidationError, group: Located<string>[], predicates: Predicate[], context: BayouQLBindingContext) {
  if (error.location.field === "filter") return predicates[error.detail.filterIndex!]!.label.span;
  const label = error.detail.label!;
  // A grouping token can expand to several labels; find the token that supplied this one.
  const origin = group.find(item => hasTemplate(item.value)
    ? scope({ refId: "", sourceKind: "derived_metric", groupBy: [item.value] }, context, item.span).groupBy?.includes(label)
    : item.value === label);
  return (origin ?? group[0]!).span;
}
function scope(target: BayouQuery, context: BayouQLBindingContext, span: BayouQLSpan) {
  // This is a view of the target; none of the resolved values are stored back into it.
  const containsVariable = (value: unknown): boolean => typeof value === "string" ? hasTemplate(value)
    : value !== null && typeof value === "object" && Object.values(value).some(containsVariable);
  if (!context.templating) {
    if (containsVariable(target)) fail("Scoped dashboard variables are required to validate this query", span);
    return target;
  }
  return checked(span, () => context.templating!.query(target));
}
function checkSelection(resolved: string | undefined, selected: string, selector: Selector) {
  if (selector.kind === "variable" && (!resolved || !sameId(resolved, selected))) {
    fail("A dashboard selector changed during discovery; apply again with the new selection", selector.span);
  }
}
function resolveSelector(selector: Selector, context: BayouQLBindingContext) {
  if (selector.kind !== "variable") return selector.value;
  const value = scope({ refId: "", namespaceId: selector.value }, context, selector.span).namespaceId;
  if (!value || !isSelectorUuid(value)) fail("Selector variables must contain one UUID", selector.span);
  return value;
}
async function load<T>(span: BayouQLSpan, subject: string, action: () => MaybePromise<T>): Promise<T> {
  try { return await action(); }
  catch { return fail(`Could not load authorized ${subject}; refresh discovery and try again`, span); }
}

export async function bindBayouQL(ast: BayouQLAst, context: BayouQLBindingContext): Promise<BayouQLResult<BayouQuery>> {
  const result = await bindScopedBayouQL(ast, context);
  return result.ok ? { ok: true, value: result.value.target } : result;
}

type ScopedBinding = { target: BayouQuery; scoped: BayouQuery };

export async function bindScopedBayouQL(ast: BayouQLAst, context: BayouQLBindingContext): Promise<BayouQLResult<ScopedBinding>> {
  try { return { ok: true, value: await bind(ast, context) }; }
  catch (error) {
    if (error instanceof BayouQLFailure) return { ok: false, diagnostics: [error.diagnostic()] };
    throw error;
  }
}

async function bind(ast: BayouQLAst, context: BayouQLBindingContext): Promise<ScopedBinding> {
  const { body, time } = ast;
  const sourceSelectors = body.kind === "metric" || body.kind === "derived_metric" ? [body.selector] : body.inputs.map(input => input.selector);
  const dynamicNamespace = ast.namespace.kind === "variable";
  if (dynamicNamespace) for (const selector of sourceSelectors) {
    if (selector.kind === "name") fail("A variable namespace requires an explicit id(\"…\") or definition variable", selector.span);
  }
  const namespace = select(ast.namespace, resolveSelector(ast.namespace, context), context.namespaces, context.priorCatalog?.namespaces ?? [], item => item.id, item => item.name, "namespace");
  const catalog = await load(ast.namespace.span, "definitions", () => context.getDefinitions(namespace.id));
  const definitions = (items: readonly BayouDefinitionMetadata[], kind: BayouSourceKind) => items.filter(item => item.kind === kind && sameId(item.namespaceId, namespace.id));
  const definition = (selector: Selector, kind: BayouSourceKind) => select(selector, resolveSelector(selector, context), definitions(catalog, kind), definitions(context.priorCatalog?.definitions ?? [], kind), item => item.definitionId, item => item.name, kind === "metric" ? "metric" : "derived metric");
  const interval = duration(ast.interval);
  const widthSpan = ast.interval?.span ?? time.span;
  const ranking = "ranking" in body ? body.ranking?.value : undefined;
  const target: BayouQuery = { refId: "", namespaceId: dynamicNamespace ? ast.namespace.value : namespace.id, sourceKind: body.kind, timeMode: time.value,
    ...(ast.offset ? { offsetSeconds: duration(ast.offset, true) } : {}), ...(ast.sampling ? { sampling: ast.sampling.value } : {}), ...(ranking ? { ranking } : {}) };

  if (body.kind === "metric" || body.kind === "derived_metric") {
    const selected = definition(body.selector, body.kind);
    const catalogTarget: BayouQuery = { ...target, definitionId: body.selector.kind === "variable" ? body.selector.value : selected.definitionId,
      version: body.version.value, bucketSeconds: interval, filters: filters(body.filters) };
    let scoped: BayouQuery;
    if (body.kind === "metric" && selected.kind === "metric") {
      const versions = selectedVersions(selected, body.version.value);
      validate(() => validateMetricVersions(versions), () => body.version.span);
      catalogTarget.aggregations = body.functions.map(chartFunction);
      scoped = scope(catalogTarget, context, ast.span);
      checkSelection(scoped.namespaceId, namespace.id, ast.namespace);
      checkSelection(scoped.definitionId, selected.definitionId, body.selector);
      validate(() => validateMetricTarget(scoped, versions), error => {
        switch (error.location.field) {
          case "version": return body.version.span;
          case "interval": return widthSpan;
          case "offset": return ast.offset?.span ?? ast.span;
        }
        const fn = body.functions[error.location.functionIndex!]!;
        if (error.location.field === "group" || error.location.field === "filter") return labelSpan(error, fn.groupBy, body.filters, context);
        return error.location.field === "aggregate" ? fn.aggregation.span : fn.ranking?.span ?? fn.aggregation.span;
      });
    } else if (body.kind === "derived_metric" && selected.kind === "derived_metric") {
      let version: typeof selected | BayouDerivedVersionMetadata = selected;
      if (body.version.value.mode === "number") {
        const pinned = body.version.value.number;
        if (!context.getDerivedVersions) fail("Numbered derived versions require version-specific discovery", body.version.span);
        const history = await load(body.version.span, "derived versions", () => context.getDerivedVersions!(namespace.id, selected.definitionId));
        version = history.find(item => item.version === pinned) ?? fail("Selected derived version is unavailable", body.version.span);
      }
      catalogTarget.groupBy = labels(body.groupBy);
      scoped = scope(catalogTarget, context, ast.span);
      checkSelection(scoped.namespaceId, namespace.id, ast.namespace);
      checkSelection(scoped.definitionId, selected.definitionId, body.selector);
      validate(() => validateDerivedTarget(scoped, version), error => {
        switch (error.location.field) {
          case "version": return body.version.span;
          case "group": case "filter": return labelSpan(error, body.groupBy, body.filters, context);
          case "interval": return widthSpan;
          case "offset": return ast.offset?.span ?? ast.span;
          case "sampling": case "ranking": return body.ranking?.span ?? ast.sampling?.span ?? ast.span;
          case "time": return time.span;
          default: return body.ranking?.span ?? ast.span;
        }
      });
    } else return fail("Selected source has a different kind", body.selector.span);
    return { target: catalogTarget, scoped };
  }

  if (ast.legend) {
    const limit = body.kind === "analysis" ? MAX_ANALYSIS_LEGEND_LENGTH : MAX_FORMULA_LEGEND_LENGTH;
    if (ast.legend.value.length > limit) fail(`Legend holds at most ${limit} characters`, ast.legend.span);
  }
  const inputVersions: BayouMetricVersionMetadata[] = [];
  const inputs = body.inputs.map((input: Input): BayouEquationInput => {
    const selected = definition(input.selector, "metric");
    if (selected.kind !== "metric") fail("Inputs must select base metrics", input.selector.span);
    const versions = selectedVersions(selected, input.version.value);
    const version = versions[0];
    if (versions.length !== 1 || !version || version.version < 1 || version.version > MAX_VERSION) fail("Selected input version is unavailable", input.version.span);
    inputVersions.push(version);
    const fn = input.chart.aggregation.value;
    if (fn.kind === "top_values") fail("Choose a scalar aggregate for this input", input.chart.aggregation.span);
    return { slot: input.slot, definitionId: input.selector.kind === "variable" ? input.selector.value : selected.definitionId, version: version.version,
      aggregation: fn, groupBy: labels(input.chart.groupBy), filters: filters(input.filters), ...(input.offset ? { offsetSeconds: duration(input.offset, true) } : {}) };
  });
  const fields = { inputs, bucketSeconds: interval, ...(ast.legend ? { name: ast.legend.value } : {}) };
  if (body.kind === "analysis") target.analysis = { ...fields, operation: body.operation.value };
  else target.equation = { ...fields, expression: body.expression.value };
  const scoped = scope(target, context, ast.span);
  const resolvedFields = scoped.analysis ?? scoped.equation!;
  checkSelection(scoped.namespaceId, namespace.id, ast.namespace);
  for (const [index, input] of resolvedFields.inputs.entries()) {
    checkSelection(input.definitionId, inputVersions[index]!.definitionId, body.inputs[index]!.selector);
  }
  validate(() => validateChartTarget(scoped, inputVersions), error => {
    if (error.location.field === "interval") return widthSpan;
    if (error.location.inputIndex === undefined) return body.kind === "analysis" ? body.operation.span : body.ranking?.span ?? body.expression.span;
    const input = body.inputs[error.location.inputIndex]!;
    switch (error.location.field) {
      case "version": return input.version.span;
      case "selector": return input.selector.span;
      case "aggregate": return input.chart.aggregation.span;
      case "group": case "filter": return labelSpan(error, input.chart.groupBy, input.filters, context);
      case "offset": return input.offset?.span ?? ast.offset?.span ?? input.span;
      default: return input.span;
    }
  });
  return { target, scoped };
}
