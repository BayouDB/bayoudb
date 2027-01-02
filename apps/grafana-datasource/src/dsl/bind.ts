import { minimumBucketSeconds } from "../../../web/lib/derived/formula";
import { MAX_QUERY_VERSIONS, MAX_VERSION, parseQueryRequest, QueryValidationError } from "../../../web/lib/query/contract";
import { parseChartEquationRequest } from "../../../web/lib/query/equation-contract";
import { parseOffsetDuration, validOffsetSeconds } from "../../../web/lib/query/offset";
import { MAX_ANALYSIS_LEGEND_LENGTH, MAX_FORMULA_LEGEND_LENGTH, TOP_VALUES_CATEGORY_LABEL } from "../alert-contract";
import { buildAnalysisApiRequest } from "../analysis";
import { buildApiRequest, buildDerivedApiRequest } from "../contract";
import { buildEquationApiRequest } from "../equation";
import { bucketSeconds, MAX_ROLLUP_SECONDS } from "../interval";
import { selectedVersions, versionsAreCompatible } from "../metadata";
import { hasTemplate, isSelectorUuid, type BayouTemplating } from "../templating";
import type { BayouAggregation, BayouDefinitionMetadata, BayouDerivedVersionMetadata, BayouEquationInput, BayouFilter, BayouFunction, BayouMetricVersionMetadata, BayouNamespaceSummary, BayouQuery, BayouSourceKind } from "../types";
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
const from = new Date("2026-01-01T00:00:00Z");
const to = new Date("2026-01-02T00:00:00Z");

function checked<T>(span: BayouQLSpan, action: () => T): T {
  try { return action(); }
  catch (error) {
    if (error instanceof BayouQLFailure) throw error;
    const message = error instanceof QueryValidationError ? Object.values(error.fields).flat().join("; ") : error instanceof Error ? error.message : "Validation failed";
    throw new BayouQLFailure(message, span);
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
function checkLabels(names: ReadonlySet<string>, group: string[], predicates: BayouFilter[], syntax: Located<string>[], filterSyntax: Predicate[], context: BayouQLBindingContext, topValues = false) {
  for (const label of group) {
    const message = topValues && label === TOP_VALUES_CATEGORY_LABEL ? `top_values reserves ${TOP_VALUES_CATEGORY_LABEL} for the category label`
      : !names.has(label) ? `${JSON.stringify(label)} is not a grouping label on the selected version` : undefined;
    if (!message) continue;
    // A grouping token can expand to several labels and the full scope deduplicates them.
    // On failure, resolve tokens individually to find the first one that supplied the label.
    const origin = syntax.find(item => hasTemplate(item.value)
      ? scope({ refId: "", sourceKind: "derived_metric", groupBy: [item.value] }, context, item.span).groupBy?.includes(label)
      : item.value === label);
    fail(message, (origin ?? syntax[0]!).span);
  }
  // Templating resolves filter labels in place without changing predicate order.
  for (const [index, { label }] of predicates.entries()) if (!names.has(label)) {
    fail(`${JSON.stringify(label)} is not a filter label on the selected version`, filterSyntax[index]!.label.span);
  }
}
function checkGranularities(granularities: number[], span: BayouQLSpan) {
  if (granularities.some(width => !Number.isSafeInteger(width) || width <= 0)) fail("Selected version has no usable stored granularity", span);
}
function checkWidth(width: number | undefined, granularities: number[], span: BayouQLSpan) {
  if (width === undefined) return;
  if (!Number.isSafeInteger(width) || width > MAX_ROLLUP_SECONDS) fail("Selected versions cannot share a bucket within 31 days", span);
  const wrong = granularities.find(granularity => width < granularity || width % granularity !== 0);
  if (wrong !== undefined) fail(`Bucket must be a multiple of stored granularity ${wrong}s`, span);
}
function checkOffset(offset: number | undefined, granularities: number[], span: BayouQLSpan) {
  if (offset !== undefined && (!validOffsetSeconds(offset) || granularities.some(granularity => offset % granularity !== 0))) {
    fail("Offset must be within 366 days and a multiple of each input's stored granularity", span);
  }
}
function checkAggregate(fn: BayouAggregation, valueType: BayouMetricVersionMetadata["valueType"], span: BayouQLSpan, formula = false) {
  if (valueType === "string" ? !(formula ? ["approx_distinct"] : ["approx_distinct", "count", "top_values"]).includes(fn.kind) : ["approx_distinct", "top_values"].includes(fn.kind)) {
    fail(`${fn.kind} is incompatible with a ${valueType} metric in this query`, span);
  }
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
  const range = time.value === "range";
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
      if (!versions.length) fail("Selected metric version is unavailable", body.version.span);
      if (versions.length > MAX_QUERY_VERSIONS) fail(`Select at most ${MAX_QUERY_VERSIONS} metric versions`, body.version.span);
      if (!versionsAreCompatible(versions)) fail("Selected versions have incompatible value types or label declarations", body.version.span);
      catalogTarget.aggregations = body.functions.map(chartFunction);
      scoped = scope(catalogTarget, context, ast.span);
      checkSelection(scoped.namespaceId, namespace.id, ast.namespace);
      checkSelection(scoped.definitionId, selected.definitionId, body.selector);
      const granularities = versions.map(version => version.granularitySeconds);
      checkGranularities(granularities, body.version.span);
      if (!range && scoped.bucketSeconds === undefined && new Set(granularities).size > 1) fail("Choose an explicit interval for history with different stored granularities", widthSpan);
      checkWidth(bucketSeconds(scoped.bucketSeconds), granularities, widthSpan);
      checkOffset(parseOffsetDuration(scoped.offsetSeconds), granularities, ast.offset?.span ?? ast.span);
      const names = new Set(versions[0]!.labels.map(label => label.name));
      for (const [index, fn] of scoped.aggregations!.entries()) {
        const syntax = body.functions[index]!;
        checkAggregate(fn, versions[0]!.valueType, syntax.aggregation.span);
        checkLabels(names, fn.groupBy ?? [], scoped.filters ?? [], syntax.groupBy, body.filters, context, fn.kind === "top_values");
        checked(syntax.ranking?.span ?? syntax.aggregation.span, () => parseQueryRequest(buildApiRequest(scoped, fn, from, to, false, 1000)));
      }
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
      const unavailable = version.dependencyIssues.find(issue => issue.issue === "unavailable");
      if (unavailable) fail(`Input ${unavailable.alias} cannot be queried: its pinned source is unavailable${unavailable.unavailableReason ? ` (${unavailable.unavailableReason})` : ""}`, body.version.span);
      checkLabels(new Set(version.dimensions.map(item => item.name)), scoped.groupBy ?? [], scoped.filters ?? [], body.groupBy, body.filters, context);
      const request = checked(body.ranking?.span ?? ast.span, () => parseQueryRequest(buildDerivedApiRequest(scoped, from, to, false, 1000)));
      const granularities = [version.minimumGranularitySeconds];
      if (!range || request.offsetSeconds) checkGranularities(granularities, body.version.span);
      // Published input offsets already align with their own inputs. The
      // additional shift must align with their common stored granularity.
      if (request.offsetSeconds) checkOffset(request.offsetSeconds, granularities, ast.offset?.span ?? ast.span);
      if (!range) checkWidth(request.bucketSeconds ?? version.minimumGranularitySeconds, granularities, widthSpan);
      if (version.analysis && (request.downsample || request.ranking)) fail("Saved analysis requires sampling and ranking to be off", body.ranking?.span ?? ast.sampling?.span ?? ast.span);
      if (version.analysis?.timeMode && version.analysis.timeMode !== request.timeMode) fail(`This saved analysis requires ${version.analysis.timeMode === "range" ? "range" : "a series interval"}`, time.span);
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
  const granularities = inputVersions.map(version => version.granularitySeconds);
  granularities.forEach((granularity, index) => checkGranularities([granularity], body.inputs[index]!.version.span));
  const width = range ? undefined : bucketSeconds(resolvedFields.bucketSeconds) ?? minimumBucketSeconds(granularities);
  checkWidth(width, granularities, widthSpan);
  for (const [index, input] of resolvedFields.inputs.entries()) {
    const syntax = body.inputs[index]!;
    const version = inputVersions[index]!;
    checkSelection(input.definitionId, version.definitionId, syntax.selector);
    checkAggregate(input.aggregation, version.valueType, syntax.chart.aggregation.span, body.kind === "inline_equation");
    if (body.kind === "analysis" && ((body.operation.value.kind === "set" && version.valueType !== "string") ||
        (["trend", "correlation"].includes(body.operation.value.kind) && version.valueType !== "numeric"))) {
      fail(`Metric value type is incompatible with ${body.operation.value.kind}`, syntax.selector.span);
    }
    checkLabels(new Set(version.labels.map(label => label.name)), input.groupBy, input.filters, syntax.chart.groupBy, syntax.filters, context);
    const inputOffset = parseOffsetDuration(input.offsetSeconds);
    const globalOffset = parseOffsetDuration(scoped.offsetSeconds);
    checkOffset(inputOffset === undefined && globalOffset === undefined ? undefined : (inputOffset ?? 0) + (globalOffset ?? 0), [version.granularitySeconds], syntax.offset?.span ?? ast.offset?.span ?? syntax.span);
  }
  if (body.kind === "analysis") checked(body.operation.span, () => buildAnalysisApiRequest(scoped, from, to));
  else checked(body.ranking?.span ?? body.expression.span, () => parseChartEquationRequest(buildEquationApiRequest(scoped, from, to, false, 1000)));
  return { target, scoped };
}
