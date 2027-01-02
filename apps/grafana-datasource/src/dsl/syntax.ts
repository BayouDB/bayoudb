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
type LabelDiscoveryScope = Source & {
  namespace: Selector;
  kind: "metric" | "derived_metric";
  inputOffset?: Located<number | string>;
  queryOffset?: Located<number | string>;
};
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
const DISCOVERY_BOUNDARY = [...TIME_TAIL, "let", "formula", "analysis"];

type Token = Located<string> & { kind: keyof typeof tokenPatterns | "string" | "symbol" | "end" };
function tokenize(text: string): Token[] {
  if (text.length > MAX_BAYOUQL_LENGTH) throw new BayouQLFailure(`Query holds at most ${MAX_BAYOUQL_LENGTH} characters`, { start: MAX_BAYOUQL_LENGTH, end: text.length });
  const tokens: Token[] = [];
  for (let start = 0; start < text.length;) {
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
  constructor(private readonly text: string, private readonly tokens: Token[]) {}
  private get token() { return this.tokens[this.position]!; }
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
    const start = this.expect("namespace").span;
    const namespace = this.selector();
    let body: QueryBody;
    if (this.accept("metric")) {
      const source = this.source();
      this.expect("select");
      body = { kind: "metric", ...source, functions: this.list(() => this.chartFunction(), MAX_METRIC_FUNCTIONS) };
    } else if (this.accept("derived")) {
      const source = this.source();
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
      if (!this.accept("auto")) interval = this.duration();
    }
    if (range) {
      const ranks = body.kind === "metric" ? body.functions.map(fn => fn.ranking) : "ranking" in body ? [body.ranking] : [];
      const incompatible = ranks.find(rank => rank && rank.value.by !== "range");
      if (incompatible) this.fail("Entire-range queries must rank by range, not peak or latest", incompatible.span);
    }
    const offset = this.accept("offset") && this.duration();
    const legend = this.accept("legend") && this.textValue();
    const sampling = this.accept("sampling") && this.choice(["auto", "off"] as const);
    if (body.kind === "analysis" && offset) this.fail("Use offsets on individual analysis inputs", offset.span);
    if (body.kind === "analysis" && sampling) this.fail("Analysis is always unsampled", sampling.span);
    if (legend && (body.kind === "metric" || body.kind === "derived_metric")) this.fail("Only formulas and analyses support a legend", legend.span);
    if (this.token.kind !== "end") this.fail("Unexpected clause or trailing text");
    return { namespace, body, time, interval, offset, legend, sampling, span: this.extent(start) };
  }

  discoveryScope(selectorStart: number): LabelDiscoveryScope | undefined {
    this.expect("namespace");
    const namespace = this.selector();
    let source: Source | undefined;
    let inputOffset: LabelDiscoveryScope["inputOffset"];
    let kind: LabelDiscoveryScope["kind"] = "metric";
    let analysis = false;
    if (this.accept("metric")) {
      source = this.source();
      if (this.accept("select")) this.discoveryClause(() => this.list(() => this.chartFunction(), MAX_METRIC_FUNCTIONS));
      else if (this.token.kind !== "end") return;
    } else if (this.accept("derived")) {
      kind = "derived_metric";
      source = this.source();
      if (source.version.value.mode === "all") return;
      this.groupBy();
      this.ranking();
    } else {
      const inputs: { slot: number }[] = [];
      while (this.at("let")) {
        const { slot, source: input } = this.inputSource();
        if (inputs.some(other => other.slot === slot)) return;
        inputs.push({ slot });
        if (this.accept("select")) this.discoveryClause(() => this.chartFunction(true));
        else if (this.token.kind !== "end") return;
        const offset = this.accept("offset") && this.duration();
        if (input.selector.span.start === selectorStart) {
          source = input;
          inputOffset = offset;
        }
      }
      if (this.accept("formula")) {
        // Like formula(), stop at the first trailing clause keyword even if
        // the arithmetic is not yet complete.
        while (this.token.kind !== "end" && !FORMULA_TAIL.some(word => this.at(word))) {
          if (["{", "}", "@", "=", "let", "formula", "analysis"].some(token => this.at(token))) return;
          this.take();
        }
        this.ranking();
      } else if (this.accept("analysis")) {
        analysis = true;
        this.discoveryClause(() => this.analysis(inputs));
      } else if (this.token.kind !== "end") return;
    }
    if (source?.selector.span.start !== selectorStart) return;
    if (!this.accept("range") && this.accept("every") && !this.accept("auto")) this.duration();
    const queryOffset = this.accept("offset") && this.duration();
    if (analysis && queryOffset) return;
    if (this.accept("legend")) this.textValue();
    if (this.accept("sampling")) this.choice(["auto", "off"] as const);
    if (this.token.kind !== "end") return;
    return { ...source, namespace, kind, inputOffset, queryOffset };
  }

  private discoveryClause(parse: () => unknown) {
    const start = this.position;
    try { parse(); return; }
    catch (error) {
      if (!(error instanceof BayouQLFailure)) throw error;
      this.position = start;
    }
    // An unfinished chart or analysis operation does not affect discovery.
    // Stop at scope clauses; never guess across unbalanced delimiters.
    let depth = 0;
    while (this.token.kind !== "end") {
      if (DISCOVERY_BOUNDARY.some(word => this.at(word))) {
        if (depth === 0) return;
        this.fail("Ambiguous discovery scope");
      }
      if (["{", "}", "@", "="].some(symbol => this.at(symbol))) this.fail("Ambiguous discovery scope");
      if (this.at("(")) depth++;
      if (this.at(")")) depth--;
      if (depth < 0) this.fail("Ambiguous discovery scope");
      this.take();
    }
    if (depth) this.fail("Ambiguous discovery scope");
  }

  private selector(): Selector {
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
  private source(requireVersion = false): Source {
    const selector = this.selector();
    const marker = this.accept("@");
    let version: Located<BayouVersion> = { value: { mode: "current" }, span: selector.span };
    if (marker) {
      if (this.accept("current")) version = { value: { mode: "current" }, span: this.extent(marker.span) };
      else if (this.accept("all")) version = { value: { mode: "all" }, span: this.extent(marker.span) };
      else version = { value: { mode: "number", number: this.integer(1, MAX_VERSION).value }, span: this.extent(marker.span) };
    } else if (requireVersion) this.fail("Choose a version for this input (@number or @current)");
    const filters = this.accept("{") ? this.list(() => this.predicate(), MAX_LABEL_FILTERS) : [];
    if (filters.length) this.expect("}");
    return { selector, version, filters };
  }
  private predicate(): Predicate {
    const label = this.textValue(true);
    const not = this.accept("not");
    this.expect("in");
    this.expect("(");
    const values = this.list(() => this.textValue(), MAX_FILTER_VALUES);
    this.expect(")");
    return { label, op: not ? "not_in" : "in", values, span: this.extent(label.span) };
  }
  private list<T>(item: () => T, maximum: number): T[] {
    const items = [item()];
    while (this.accept(",")) {
      if (items.length === maximum) this.fail(`Use at most ${maximum} entries here`);
      items.push(item());
    }
    return items;
  }
  private textValue(nonEmpty = false): Located<string> {
    if (!["word", "string", "variable"].includes(this.token.kind)) this.fail("Expected text or a dashboard variable (quote literal values with double quotes)");
    const { value, span } = this.take();
    if (nonEmpty && !value) this.fail("A label name cannot be empty", span);
    return { value, span };
  }
  private groupBy(): Located<string>[] {
    if (!this.accept("by")) return [];
    this.expect("(");
    const labels = this.list(() => this.textValue(true), MAX_GROUP_BY_LABELS);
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
  private duration(): Located<string> {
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
  private inputSource() {
    const start = this.expect("let").span;
    const letter = this.choice(["A", "B", "C", "D"] as const);
    this.expect("=");
    this.expect("metric");
    const source = this.source(true);
    if (source.version.value.mode === "all") this.fail("An input must pin one metric version", source.version.span);
    return { start, slot: letter.value.charCodeAt(0) - 65, source };
  }
  private input(): Input {
    const { start, slot, source } = this.inputSource();
    this.expect("select");
    const chart = this.chartFunction(true);
    const offset = this.accept("offset") && this.duration();
    return { ...source, slot, chart, offset, span: this.extent(start) };
  }
  private formula(inputs: Input[]): Located<string> {
    const start = this.token.span;
    const tokens: Token[] = [];
    while (this.token.kind !== "end" && !FORMULA_TAIL.some(word => this.at(word))) tokens.push(this.take());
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
      const identity = this.accept("identity") && this.textValue();
      operation = { kind, output, ...(identity ? { identityDomain: identity.value } : {}) };
    } else operation = { kind };
    return { value: operation, span: this.extent(span) };
  }
}

// Expose lexer spans only after the parser has accepted their interpretation.
export function parseBayouQLWithTokens(text: string): BayouQLResult<{ ast: BayouQLAst; tokens: readonly Token[] }> {
  try {
    const tokens = tokenize(text);
    const ast = new Parser(text, tokens).parse();
    tokens.pop(); // The synthetic EOF token has no source text.
    return { ok: true, value: { ast, tokens } };
  } catch (error) {
    if (error instanceof BayouQLFailure) return { ok: false, diagnostics: [error.diagnostic()] };
    throw error;
  }
}

export function recoverLabelDiscoveryScope(text: string, selectorStart: number): LabelDiscoveryScope | undefined {
  try { return new Parser(text, tokenize(text)).discoveryScope(selectorStart); }
  catch (error) {
    if (!(error instanceof BayouQLFailure)) throw error;
    return undefined;
  }
}

export function parseBayouQL(text: string): BayouQLResult<BayouQLAst> {
  const parsed = parseBayouQLWithTokens(text);
  return parsed.ok ? { ok: true, value: parsed.value.ast } : parsed;
}
