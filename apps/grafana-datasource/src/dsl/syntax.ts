import { MAX_FILTER_VALUES, MAX_GROUP_BY_LABELS, MAX_LABEL_FILTERS, MAX_PERCENTILES, MAX_QUERY_SERIES, MAX_VERSION } from "../../../web/lib/query/contract";
import type { AnalysisOperation } from "../../../web/lib/query/analysis-contract";
import type { SeriesRanking } from "../../../web/lib/query/ranking";
import { compileFormulaExpression } from "../../../web/lib/derived/expression";
import { SCALAR_KINDS } from "../contract";
import { hasTemplate, isSelectorUuid } from "../templating";
import type { BayouAggregation, BayouVersion } from "../types";

export type BayouQLSpan = { start: number; end: number };
export type BayouQLDiagnostic = { message: string; span: BayouQLSpan };
export type BayouQLResult<T> = { ok: true; value: T } | { ok: false; diagnostics: BayouQLDiagnostic[] };
export const MAX_BAYOUQL_LENGTH = 32768;
const MAX_TOKENS = 4096;
export const MAX_METRIC_FUNCTIONS = 11;

export type Located<T> = { value: T; span: BayouQLSpan };
export type Selector = { kind: "name" | "id" | "variable"; value: string; span: BayouQLSpan };
export type Predicate = { label: Located<string>; op: "in" | "not_in"; values: Located<string>[]; span: BayouQLSpan };
export type ChartFunction = { aggregation: Located<BayouAggregation>; groupBy: Located<string>[]; ranking?: Located<SeriesRanking> };
export type Source = { selector: Selector; version: Located<BayouVersion>; filters: Predicate[] };
export type Input = Source & { slot: number; chart: ChartFunction; offset?: Located<number | string>; span: BayouQLSpan };
export type QueryBody =
  | ({ kind: "metric"; functions: ChartFunction[] } & Source)
  | ({ kind: "derived_metric"; groupBy: Located<string>[]; ranking?: Located<SeriesRanking> } & Source)
  | { kind: "inline_equation"; inputs: Input[]; expression: Located<string>; ranking?: Located<SeriesRanking> }
  | { kind: "analysis"; inputs: Input[]; operation: Located<AnalysisOperation> };
export type BayouQLAst = {
  namespace: Selector;
  body: QueryBody;
  time: Located<"series" | "range">;
  interval?: Located<number | string>;
  offset?: Located<number | string>;
  legend?: Located<string>;
  sampling?: Located<"auto" | "off">;
  span: BayouQLSpan;
};

export class BayouQLFailure extends Error {
  constructor(message: string, readonly span: BayouQLSpan) { super(message); }
  diagnostic(): BayouQLDiagnostic { return { message: this.message, span: this.span }; }
}

const tokenPatterns = {
  variable: /\$\w+|\$\{[^}]+\}|\[\[[^\]]+\]\]/y,
  number: /(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[smhdw]?/y,
  word: /[A-Za-z_][A-Za-z_0-9]*/y,
};
export const bareVariable = /^(?:\$\w+|\$\{[^}]+\}|\[\[[^\]]+\]\])$/;
const number = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const TIME_TAIL = ["every", "range", "offset", "legend", "sampling"];
const FORMULA_TAIL = [...TIME_TAIL, "top", "bottom"];

type Token = Located<string> & { kind: keyof typeof tokenPatterns | "string" | "symbol" | "end" | "completion" };
type CompletionKind = "namespace_keyword" | "namespace" | "source_keyword" | "selector" | "version" |
  "function" | "analysis" | "label" | "value" | "interval" | "variable";
type CompletionSource = Partial<Source> & { kind: "metric" | "derived_metric"; input: boolean; offset?: Located<string> };
type CompletionSite = {
  kind: CompletionKind;
  namespace?: Selector;
  source?: CompletionSource;
  label?: string;
  analysisInputs?: number;
};

function tokenize(text: string, tokens: Token[] = [], start = 0): Token[] {
  if (text.length > MAX_BAYOUQL_LENGTH) throw new BayouQLFailure(`Query holds at most ${MAX_BAYOUQL_LENGTH} characters`, { start: MAX_BAYOUQL_LENGTH, end: text.length });
  while (start < text.length) {
    const ch = text[start]!;
    let token: Token | undefined;
    if (/\s/.test(ch)) { start++; continue; }
    if (ch === '"') {
      let end = start + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      if (end >= text.length) throw new BayouQLFailure("Unterminated string", { start, end: text.length });
      end++;
      try { token = { kind: "string", value: JSON.parse(text.slice(start, end)) as string, span: { start, end } }; }
      catch { throw new BayouQLFailure("Invalid JSON string escape or control character", { start, end }); }
    } else {
      for (const kind of ["variable", "number", "word"] as const) {
        const pattern = tokenPatterns[kind];
        pattern.lastIndex = start;
        const match = pattern.exec(text);
        if (!match) continue;
        const end = pattern.lastIndex;
        token = { kind, value: match[0], span: { start, end } };
        break;
      }
      if (!token && "{}(),@=+-*/×÷−".includes(ch)) token = { kind: "symbol", value: ch, span: { start, end: start + 1 } };
      if (!token) throw new BayouQLFailure(`Unexpected character ${JSON.stringify(ch)}`, { start, end: start + 1 });
    }
    if (tokens.length >= MAX_TOKENS) throw new BayouQLFailure(`Query holds at most ${MAX_TOKENS} tokens`, token.span);
    tokens.push(token);
    start = token.span.end;
  }
  tokens.push({ kind: "end", value: "", span: { start: text.length, end: text.length } });
  return tokens;
}

class Parser {
  private position = 0;
  completion?: CompletionSite;
  queryOffset?: Located<string>;
  missingMetricFunction = false;
  private completionNamespace?: Selector;
  private completionSource?: CompletionSource;

  private complete(kind: CompletionKind, extra: Pick<CompletionSite, "label" | "analysisInputs"> = {}): BayouQLSpan | undefined {
    if (this.token.kind !== "completion") return;
    this.completion = { kind, namespace: this.completionNamespace, source: this.completionSource, ...extra };
    return this.take().span;
  }
  constructor(private readonly text: string, private readonly tokens: Token[]) {}
  private get token() { return this.tokens[this.position]!; }
  failedAtEnd(error: BayouQLFailure) { return this.token.kind === "end" && error.span === this.token.span; }
  private get last() { return this.tokens[this.position - 1]!; }
  private at(value: string) { return (this.token.kind === "word" || this.token.kind === "symbol") && this.token.value === value; }
  private take() { return this.tokens[this.position++]!; }
  private accept(value: string) { return this.at(value) ? this.take() : undefined; }
  private fail(message: string, span = this.token.span): never { throw new BayouQLFailure(message, span); }
  private expect(value: string) { return this.accept(value) ?? this.fail(`Expected ${JSON.stringify(value)}`); }
  private choice<T extends string>(choices: readonly T[]): Located<T> {
    const value = choices.find(choice => this.at(choice));
    if (value === undefined) this.fail(`Expected ${choices.join(", ")}`);
    return { value, span: this.take().span };
  }
  private extent(start: BayouQLSpan): BayouQLSpan { return { start: start.start, end: this.last.span.end }; }

  parse(): BayouQLAst {
    const start = this.complete("namespace_keyword") ?? this.expect("namespace").span;
    const namespace = this.selector("namespace");
    this.completionNamespace = namespace;
    if (this.complete("source_keyword")) this.fail("Choose a source");
    let body: QueryBody;
    if (this.accept("metric")) {
      const source = this.source("metric");
      this.expect("select");
      this.missingMetricFunction = !!this.completion && this.token.kind === "end";
      body = { kind: "metric", ...source, functions: this.list(() => this.chartFunction(), MAX_METRIC_FUNCTIONS) };
    } else if (this.accept("derived")) {
      const source = this.source("derived_metric");
      if (source.version.value.mode === "all") this.fail("Saved derived metrics do not support @all", source.version.span);
      body = { kind: "derived_metric", ...source, groupBy: this.groupBy(), ranking: this.ranking() };
    } else if (this.at("let")) {
      const inputs: Input[] = [];
      while (this.at("let")) {
        if (inputs.length === 4) this.fail("Declare at most four inputs (A–D)");
        const input = this.input();
        if (inputs.some(other => other.slot === input.slot)) this.fail("Input slots must be distinct", input.span);
        inputs.push(input);
      }
      if (this.accept("formula")) body = { kind: "inline_equation", inputs, expression: this.formula(inputs), ranking: this.ranking() };
      else {
        this.expect("analysis");
        body = { kind: "analysis", inputs, operation: this.analysis(inputs) };
      }
    } else this.fail("Expected metric, derived, or a let declaration");

    let time: BayouQLAst["time"] = { value: "series", span: this.token.span };
    let interval: BayouQLAst["interval"];
    const range = this.accept("range");
    if (range) time = { value: "range", span: range.span };
    else if (this.accept("every")) {
      time = { value: "series", span: this.last.span };
      if (!this.accept("auto")) interval = this.duration("interval");
    }
    if (range) {
      const ranks = body.kind === "metric" ? body.functions.map(fn => fn.ranking) : "ranking" in body ? [body.ranking] : [];
      const incompatible = ranks.find(rank => rank && rank.value.by !== "range");
      if (incompatible) this.fail("Entire-range queries must rank by range, not peak or latest", incompatible.span);
    }
    const offset = this.accept("offset") && this.duration();
    this.queryOffset = offset || undefined;
    const legend = this.accept("legend") && this.textValue(false, "variable");
    const sampling = this.accept("sampling") && this.choice(["auto", "off"] as const);
    if (body.kind === "analysis" && offset) this.fail("Use offsets on individual analysis inputs", offset.span);
    if (body.kind === "analysis" && sampling) this.fail("Analysis is always unsampled", sampling.span);
    if (legend && (body.kind === "metric" || body.kind === "derived_metric")) this.fail("Only formulas and analyses support a legend", legend.span);
    if (this.token.kind !== "end") this.fail("Unexpected clause or trailing text");
    return { namespace, body, time, interval, offset, legend, sampling, span: this.extent(start) };
  }

  private selector(kind: "namespace" | "selector"): Selector {
    const completion = this.complete(kind);
    if (completion) return { kind: "name", value: "completion", span: completion };
    const next = this.tokens[this.position + 1];
    if (this.at("id") && next?.kind === "symbol" && next.value === "(") {
      const id = this.take();
      this.expect("(");
      if (this.token.kind !== "string" || (!isSelectorUuid(this.token.value) && !hasTemplate(this.token.value))) this.fail('Expected a quoted UUID or dashboard template in id("…")');
      const value = this.take().value;
      this.expect(")");
      return { kind: isSelectorUuid(value) ? "id" : "variable", value, span: this.extent(id.span) };
    }
    const variable = this.token.kind === "variable";
    if (!variable && this.token.kind !== "word" && this.token.kind !== "string") this.fail("Expected a catalog name, id(\"UUID\"), or dashboard variable");
    const { value, span } = this.take();
    if (!value) this.fail("A catalog name cannot be empty", span);
    return { kind: variable ? "variable" : "name", value, span };
  }
  private source(kind: CompletionSource["kind"], input = false): Source {
    const scope: CompletionSource = { kind, input };
    this.completionSource = scope;
    const selector = this.selector("selector");
    scope.selector = selector;
    const marker = this.accept("@");
    let version: Located<BayouVersion> = { value: { mode: "current" }, span: selector.span };
    if (marker) {
      if (this.complete("version") || this.accept("current")) version = { value: { mode: "current" }, span: this.extent(marker.span) };
      else if (this.accept("all")) version = { value: { mode: "all" }, span: this.extent(marker.span) };
      else version = { value: { mode: "number", number: this.integer(1, MAX_VERSION).value }, span: this.extent(marker.span) };
    } else if (input) this.fail("Choose a version for this input (@number or @current)");
    scope.version = version;
    const filters: Predicate[] = [];
    scope.filters = filters;
    if (this.accept("{")) {
      this.list(() => this.predicate(), MAX_LABEL_FILTERS, filters);
      this.expect("}");
    }
    return { selector, version, filters };
  }
  private predicate(): Predicate {
    const label = this.textValue(true, "label");
    const not = this.accept("not");
    this.expect("in");
    this.expect("(");
    const values = this.list(() => this.textValue(false, "value", label.value), MAX_FILTER_VALUES);
    this.expect(")");
    return { label, op: not ? "not_in" : "in", values, span: this.extent(label.span) };
  }
  private list<T>(item: () => T, maximum: number, items: T[] = []): T[] {
    items.push(item());
    while (this.accept(",")) {
      if (items.length === maximum) this.fail(`Use at most ${maximum} entries here`);
      items.push(item());
    }
    return items;
  }
  private textValue(nonEmpty = false, kind?: CompletionKind, label?: string): Located<string> {
    const completion = kind && this.complete(kind, { label });
    if (completion) return { value: "completion", span: completion };
    if (!["word", "string", "variable"].includes(this.token.kind)) this.fail("Expected text or a dashboard variable (quote literal values with double quotes)");
    const { value, span } = this.take();
    if (nonEmpty && !value) this.fail("A label name cannot be empty", span);
    return { value, span };
  }
  private groupBy(): Located<string>[] {
    if (!this.accept("by")) return [];
    this.expect("(");
    const labels = this.list(() => this.textValue(true, "label"), MAX_GROUP_BY_LABELS);
    this.expect(")");
    return labels;
  }
  private numeric(): Located<number> {
    const sign = this.accept("-") ?? this.accept("+");
    const token = this.token;
    if (token.kind !== "number" || !number.test(token.value)) this.fail("Expected a finite number");
    this.take();
    const value = Number((sign?.value ?? "") + token.value);
    const span = { start: sign?.span.start ?? token.span.start, end: token.span.end };
    if (!Number.isFinite(value)) this.fail("Expected a finite number", span);
    return { value, span };
  }
  private integer(min: number, max: number): Located<number> {
    const { value: text, span } = this.token;
    const value = Number(text);
    if (this.token.kind !== "number" || !/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < min || value > max) this.fail(`Expected a whole number from ${min} through ${max}`);
    this.take();
    return { value, span };
  }
  private duration(kind: "interval" | "variable" = "variable"): Located<string> {
    const completion = this.complete(kind);
    if (completion) return { value: "0", span: completion };
    if (!["number", "variable", "string"].includes(this.token.kind)) this.fail("Expected a duration or dashboard variable");
    return this.take();
  }
  private ranking(): Located<SeriesRanking> | undefined {
    if (!this.at("top") && !this.at("bottom")) return;
    const direction = this.choice(["top", "bottom"] as const);
    const limit = this.integer(1, MAX_QUERY_SERIES).value;
    this.expect("by");
    const by = this.choice(["range", "peak", "latest"] as const).value;
    const percentile = this.accept("at") && this.numeric().value;
    return { value: { direction: direction.value, limit, by, ...(percentile === undefined ? {} : { percentile }) }, span: this.extent(direction.span) };
  }
  private chartFunction(input = false): ChartFunction {
    const completion = this.complete("function");
    if (completion) return { aggregation: { value: { kind: "count" }, span: completion }, groupBy: this.groupBy(), ranking: input ? undefined : this.ranking() };
    const kind = this.choice([...SCALAR_KINDS, "percentiles", "top_values"] as const);
    this.expect("(");
    let aggregation: BayouAggregation;
    if (kind.value === "percentiles") {
      const levels = this.list(() => this.numeric(), input ? 1 : MAX_PERCENTILES);
      for (const { value, span } of levels) if (value <= 0 || value >= 1) this.fail("Percentiles must be strictly between 0 and 1", span);
      aggregation = { kind: "percentiles", values: levels.map(level => level.value) };
    } else if (kind.value === "top_values") {
      if (input) this.fail("top_values is not a scalar input", kind.span);
      aggregation = { kind: "top_values", limit: this.integer(1, 20).value };
    } else aggregation = { kind: kind.value };
    this.expect(")");
    const span = this.extent(kind.span);
    return { aggregation: { value: aggregation, span }, groupBy: this.groupBy(), ranking: input ? undefined : this.ranking() };
  }
  private input(): Input {
    const start = this.expect("let").span;
    const letter = this.choice(["A", "B", "C", "D"] as const);
    this.expect("=");
    this.expect("metric");
    const source = this.source("metric", true);
    const scope = this.completionSource!;
    if (source.version.value.mode === "all") this.fail("An input must pin one metric version", source.version.span);
    this.expect("select");
    const chart = this.chartFunction(true);
    const offset = this.accept("offset") && this.duration();
    scope.offset = offset || undefined;
    return { ...source, slot: letter.value.charCodeAt(0) - 65, chart, offset, span: this.extent(start) };
  }
  private formula(inputs: Input[]): Located<string> {
    const start = this.token.span;
    const tokens: Token[] = [];
    while (this.token.kind !== "end" && !FORMULA_TAIL.some(word => this.at(word))) {
      const completion = this.complete("variable");
      tokens.push(completion ? { kind: "variable", value: "", span: completion } : this.take());
    }
    if (!tokens.length) this.fail("Enter a formula");
    const span = this.extent(start);
    const value = this.text.slice(span.start, span.end);
    if (value.length > 2048) this.fail("A formula holds at most 2048 characters", span);
    // Preserve the source expression and use harmless stand-ins only to validate its grammar before lookup.
    let skeleton = value;
    const variables = tokens.filter(token => token.kind === "variable");
    for (const { span: variable } of [...variables].reverse()) skeleton = skeleton.slice(0, variable.start - span.start) + "(0)" + skeleton.slice(variable.end - span.start);
    const compiled = compileFormulaExpression(skeleton.toLowerCase(), inputs.map(({ slot }) => ({ slot, alias: String.fromCharCode(97 + slot) })));
    if (!compiled.ok) this.fail(compiled.message, variables.length ? span : { start: span.start + compiled.start, end: span.start + compiled.end });
    return { value, span };
  }
  private analysis(inputs: readonly { slot: number }[]): Located<AnalysisOperation> {
    const completion = this.complete("analysis", { analysisInputs: inputs.length });
    if (completion) {
      if ((inputs.length !== 1 && inputs.length !== 2) || inputs.some((input, i) => input.slot !== i)) this.fail("Declare input A or inputs A and B", completion);
      return { value: { kind: "trend", output: "slope" }, span: completion };
    }
    const { value: kind, span } = this.choice(["trend", "correlation", "slo", "set"] as const);
    this.expect("(");
    this.expect("A");
    if (kind !== "trend") { this.expect(","); this.expect("B"); }
    this.expect(")");
    const expected = kind === "trend" ? 1 : 2;
    if (inputs.length !== expected || inputs.some((input, i) => input.slot !== i)) this.fail(`Declare ${expected === 1 ? "only input A" : "inputs A and B in order"} for ${kind}`, span);
    let operation: AnalysisOperation;
    if (kind === "trend") {
      const output = this.choice(["slope", "line", "time_to_threshold"] as const).value;
      if (output === "time_to_threshold") {
        this.expect("threshold");
        operation = { kind, output, threshold: this.numeric().value };
      } else operation = { kind, output };
    } else if (kind === "slo") {
      const output = this.choice(["compliance", "burn_rate", "budget_remaining"] as const).value;
      this.expect("objective");
      const objective = this.numeric();
      if (objective.value <= 0 || objective.value >= 1) this.fail("SLO objective must be strictly between 0 and 1", objective.span);
      operation = { kind, output, objective: objective.value };
    } else if (kind === "set") {
      const output = this.choice(["union", "intersection", "difference", "jaccard", "intersection_ratio"] as const).value;
      const identity = this.accept("identity") && this.textValue(false, "variable");
      operation = { kind, output, ...(identity ? { identityDomain: identity.value } : {}) };
    } else operation = { kind };
    return { value: operation, span: this.extent(span) };
  }
}

export function parseBayouQL(text: string): BayouQLResult<BayouQLAst> {
  try { return { ok: true, value: new Parser(text, tokenize(text)).parse() }; }
  catch (error) {
    if (error instanceof BayouQLFailure) return { ok: false, diagnostics: [error.diagnostic()] };
    throw error;
  }
}

// Grafana format arguments can swallow BayouQL clauses. Completion only
// trusts simple references and format arguments without opening delimiters.
function ambiguousCompletionVariable({ kind, value }: Token): boolean {
  if (kind !== "variable" || !/^(?:\$\{|\[\[)/.test(value)) return false;
  const body = value.slice(2, value.startsWith("${") ? -1 : -2);
  return !/^[\w.]+(?::[\w-]+(?::[^\s"({}\[\]]*)?)?$/.test(body);
}

export function parseBayouQLCompletion(text: string, pos: number) {
  if (text.length > MAX_BAYOUQL_LENGTH) return;
  const tokens: Token[] = [];
  let lexicalError: BayouQLFailure | undefined;
  let ast: BayouQLAst | undefined;
  try { tokenize(text, tokens); }
  catch (error) {
    if (!(error instanceof BayouQLFailure)) throw error;
    lexicalError = error;
  }
  if (!lexicalError) {
    try { ast = new Parser(text, tokens).parse(); }
    catch (error) { if (!(error instanceof BayouQLFailure)) throw error; }
  }
  if (tokens.some(ambiguousCompletionVariable)) return;

  const partial = tokens.find(({ kind, span, value }) =>
    span.start <= pos && pos <= span.end && ["word", "string", "variable", "number"].includes(kind) &&
    !(span.end === pos && ["select", "analysis"].includes(value) && !text.slice(pos).trim()) &&
    // A missing call can precede an intact grouping or ranking clause.
    !(!ast && span.start === pos && kind === "word" && ["by", "top", "bottom"].includes(value)));
  let from = partial?.span.start ?? pos;
  let to = partial?.span.end ?? pos;
  if (ast && partial) {
    const { namespace, body } = ast;
    const inputs = "inputs" in body ? body.inputs : [];
    const spans = [namespace.span, ...("inputs" in body ? inputs.map(input => input.selector.span) : [body.selector.span]),
      ...(body.kind === "metric" ? body.functions : inputs.map(input => input.chart)).map(fn => fn.aggregation.span),
      ...(body.kind === "analysis" ? [body.operation.span] : [])];
    to = spans.find(span => span.start === from)?.end ?? to;
  } else if (to > pos) {
    // No parser span authorizes replacing text to the right of the cursor.
    return;
  }
  if (lexicalError) {
    from = lexicalError.span.start;
    const prefix = text.slice(from, pos);
    // The only unlexed text we can replace is a partial token at the cursor.
    if (lexicalError.message === "Unterminated string") {
      if (!prefix.startsWith('"') || /[{}]|\)\s*,|@(?:\d|current\b|all\b)|\b(?:in|select\s+\w+)\s*\(/.test(prefix)) return;
    } else if (!/^\$\w*$|^\$\{[\w.]*$|^\[\[[\w.]*$/.test(prefix)) return;
    to = pos;
    try { tokenize(text, tokens, to); }
    catch (error) {
      if (!(error instanceof BayouQLFailure)) throw error;
      return;
    }
    if (tokens.some(ambiguousCompletionVariable)) return;
  }

  if (tokens.some(({ span }) => (span.start < from && from < span.end) || (span.start < to && to < span.end))) return;
  const hole: Token = { kind: "completion", value: "", span: { start: from, end: to } };
  const before = tokens.filter(token => token.kind !== "end" && token.span.end <= from);
  const parser = new Parser(text, [...before, hole, ...tokens.filter(token => token.span.start >= to)]);
  try { parser.parse(); }
  catch (error) {
    if (!(error instanceof BayouQLFailure)) throw error;
    // A grammar-valid prefix at EOF does not hide any later clauses. Also
    // allow predicate editing before a trailing select with no function yet.
    if (!parser.failedAtEnd(error) || (!parser.missingMetricFunction && text.slice(to).trim())) return;
  }
  if (parser.completion) return { ...parser.completion, from, to, queryOffset: parser.queryOffset?.value };
}
