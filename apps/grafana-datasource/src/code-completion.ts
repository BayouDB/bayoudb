import { insertCompletionText, pickedCompletion, type Completion, type CompletionSource } from "@codemirror/autocomplete";
import { MAX_QUERY_VERSIONS } from "../../web/lib/query/contract";
import { parseOffsetDuration } from "../../web/lib/query/offset";
import { parseBayouQL, MAX_BAYOUQL_LENGTH, type BayouQLAst, type BayouQLCatalog } from "./dsl";
import { bareVariable, parseBayouQLWithTokens } from "./dsl/syntax";
import type { LabelDiscoveryTarget } from "./datasource";
import { hasTemplate } from "./templating";
import { selectedVersions, versionsAreCompatible } from "./metadata";
import type { BayouDefinitionMetadata, BayouDerivedVersionMetadata, BayouNamespaceSummary, BayouVersion } from "./types";

export const BAYOUQL_FUNCTIONS: readonly Completion[] = [
  { label: "sum()", info: "Sum of the values in each bucket." },
  { label: "avg()", info: "Arithmetic mean of the bucket’s values." },
  { label: "min()", info: "Smallest bucket value." },
  { label: "max()", info: "Largest bucket value." },
  { label: "count()", info: "Number of observations (numeric or string)." },
  { label: "last()", info: "Most recent value in the bucket." },
  { label: "first()", info: "Oldest value in the bucket." },
  { label: "stddev()", info: "Standard deviation of the bucket’s values." },
  { label: "variance()", info: "Variance of the bucket’s values." },
  { label: "percentiles(0.99)", info: "Estimate the value below each requested share. Use levels strictly between 0 and 1; formula inputs take exactly one." },
  { label: "top_values(10)", info: "Most frequent string values, with approximate counts. Choose a limit from 1 to 20." },
  { label: "approx_distinct()", info: "Estimated count of distinct string values." },
].map(item => ({ ...item, type: "function" }));

const ANALYSIS_FUNCTIONS: Completion[] = [
  { label: "trend(A) slope", info: "Fit a straight line to at least three numeric buckets." },
  { label: "correlation(A, B)", info: "Pearson correlation of paired numeric buckets." },
  { label: "slo(A, B) compliance objective 0.99", info: "Compare good and total observations against an objective." },
  { label: "set(A, B) intersection", info: "Compare distinct identities from two string metrics." },
];

export type CodeCompletionSources = {
  namespaces(): Promise<BayouNamespaceSummary[]>;
  definitions(namespaceId: string): Promise<BayouDefinitionMetadata[]>;
  derivedVersions(namespaceId: string, definitionId: string): Promise<BayouDerivedVersionMetadata[]>;
  labelValues(target: LabelDiscoveryTarget, label: string, valueType: "numeric" | "string"): Promise<string[]>;
  resolveTemplate(value: string): string;
  variables: readonly { value: string; label?: string }[];
  priorCatalog?: BayouQLCatalog;
  acceptCatalogName?(namespace: BayouNamespaceSummary, definition?: BayouDefinitionMetadata): void;
};

const WORD = /^[A-Za-z_]\w*$/;
// Recovery tokens provide suggestion context only, never replacement
// boundaries to the right of the cursor.
const DRAFT_TOKEN = /"(?:[^"\\\n]|\\[^\n])*(?:"|\\?(?=\n|$))|\$\{[^}\n]*\}?|\[\[[^\]\n]*(?:\]\])?|\$\w*|\w+|[^\s]/g;
const LOCAL_DRAFT_PREFIX = /^(?:"[\p{L}\p{N}_.-]*"?|\$\{[\w.]*\}?|\[\[[\w.]*\]{0,2})$/u;
type Token = { text: string; from: number; to: number };

function ambiguousVariable(token: Token): boolean {
  if (!/^(?:\$\{|\[\[)/.test(token.text)) return false;
  const opener = token.text.slice(0, 2);
  const closer = opener === "${" ? "}" : "]]";
  if (!token.text.endsWith(closer)) return false;
  const body = token.text.slice(2, -closer.length);
  // Grafana format text can include punctuation. A compiler span is an
  // upper bound, not permission to erase a plausibly swallowed predicate.
  const predicate = /\{|\)\s*,/.exec(body);
  return body.includes(opener) || (predicate !== null && /\bin\s*\(/.test(body.slice(predicate.index)));
}
function text(token?: Token): string | undefined {
  if (!token) return undefined;
  if (!token.text.startsWith('"')) return token.text;
  try { return JSON.parse(token.text) as string; } catch { return undefined; }
}

export function recoveredQuotedValues(source: string): string[] {
  // Template invalidation can conservatively check both interpretations of
  // a quote in a draft. Neither interpretation authorizes a text edit.
  return Array.from(source.matchAll(/"(?:[^"\\\r\n]|\\[^\r\n])*(?=")|\\[\s\S]/g)).flatMap(([candidate]) => {
    if (!candidate.startsWith('"')) return [];
    try { return [JSON.parse(`${candidate}"`) as string]; } catch { return []; }
  });
}

function callSpans({ body }: BayouQLAst) {
  if (body.kind === "metric") return body.functions.map(fn => fn.aggregation.span);
  if (body.kind === "derived_metric") return [];
  const inputs = body.inputs.map(input => input.chart.aggregation.span);
  return body.kind === "analysis" ? [...inputs, body.operation.span] : inputs;
}

function selector(tokens: Token[], start: number): { kind: BayouQLAst["namespace"]["kind"]; value: string } | undefined {
  const token = tokens[start];
  if (token?.text === "id" && tokens[start + 1]?.text === "(" && tokens[start + 3]?.text === ")") {
    const value = text(tokens[start + 2]);
    return value ? { kind: "id", value } : undefined;
  }
  const value = text(token);
  if (!value || !token) return undefined;
  if (bareVariable.test(token.text)) return { kind: "variable", value };
  return WORD.test(token.text) || token.text.startsWith('"') ? { kind: "name", value } : undefined;
}

function boundId<T>(choice: ReturnType<typeof selector>, entries: T[], id: (entry: T) => string, name: (entry: T) => string, resolve: (value: string) => string): string | undefined {
  if (!choice) return undefined;
  if (choice.kind !== "name") {
    const value = hasTemplate(choice.value) ? resolve(choice.value) : choice.value;
    const entry = entries.find(item => id(item).toLowerCase() === value.toLowerCase());
    return entry && id(entry);
  }
  const matches = entries.filter(entry => name(entry) === choice.value);
  return matches.length === 1 ? id(matches[0]!) : undefined;
}

const priorCatalogIndexes = new WeakMap<BayouQLCatalog, {
  namespaces: Map<string, string | null>;
  definitions: Map<string, string | null>;
}>();

function identityIndex<T>(entries: readonly T[], key: (entry: T) => string, id: (entry: T) => string) {
  const index = new Map<string, string | null>();
  for (const entry of entries) {
    const name = key(entry);
    const identity = id(entry).toLowerCase();
    const previous = index.get(name);
    index.set(name, previous === undefined || previous === identity ? identity : null);
  }
  return index;
}

export function definitionIdentityKey({ namespaceId, kind, name }: BayouDefinitionMetadata) {
  return JSON.stringify([namespaceId.toLowerCase(), kind, name]);
}

function priorIdentities(catalog: BayouQLCatalog | undefined) {
  if (!catalog) return undefined;
  let index = priorCatalogIndexes.get(catalog);
  if (!index) {
    index = {
      namespaces: identityIndex(catalog.namespaces, item => item.name, item => item.id),
      definitions: identityIndex(catalog.definitions, definitionIdentityKey, item => item.definitionId),
    };
    priorCatalogIndexes.set(catalog, index);
  }
  return index;
}

function conflictsWithPrior(prior: string | null | undefined, id: string): boolean {
  return prior !== undefined && prior !== id.toLowerCase();
}

function catalogChoices<T>(entries: T[], name: (entry: T) => string, id: (entry: T) => string, pin: (entry: T) => boolean, accept?: (entry: T) => void): Completion[] {
  const counts = new Map<string, number>();
  for (const entry of entries) counts.set(name(entry), (counts.get(name(entry)) ?? 0) + 1);
  return entries.map(entry => {
    const useId = pin(entry) || counts.get(name(entry)) !== 1;
    const label = name(entry);
    const insertion = JSON.stringify(label);
    const apply: Completion["apply"] = useId ? `id(${JSON.stringify(id(entry))})` : !accept ? insertion : (view, completion, from, to) => {
      view.dispatch({ ...insertCompletionText(view.state, insertion, from, to), annotations: pickedCompletion.of(completion) });
      accept(entry);
    };
    return { label, apply, type: "namespace", detail: useId ? id(entry) : undefined };
  });
}

function literalChoices(values: string[]): Completion[] {
  // Stored strings have no escape for a literal reference. Quoting alone
  // would still interpolate it, so offer only values we can represent exactly.
  return values.filter(value => !hasTemplate(value)).map(value => ({ label: value || '""', apply: JSON.stringify(value), type: "text" }));
}

export function bayouQLCompletion(sources: CodeCompletionSources): CompletionSource {
  return async (context) => {
    const doc = context.state.doc;
    if (doc.length > MAX_BAYOUQL_LENGTH) return null;
    const source = doc.toString();
    const parsed = parseBayouQLWithTokens(source);
    const tokens: Token[] = parsed.ok
      ? parsed.value.tokens.map(({ span }) => ({ text: source.slice(span.start, span.end), from: span.start, to: span.end }))
      : Array.from(source.matchAll(DRAFT_TOKEN), ({ 0: text, index }) => ({ text, from: index, to: index + text.length }));
    const partial = tokens.find((token, index) => token.from <= context.pos && token.to >= context.pos && /^[\w"$\[]/.test(token.text)
      && !(token.to === context.pos && (token.text === "select" || token.text === "analysis")
        && (parsed.ok ? tokens[index + 1]?.text === "(" : source.charAt(context.pos) === "(")));
    const from = partial?.from ?? context.pos;
    const to = parsed.ok ? partial?.to ?? context.pos : context.pos;
    const before = tokens.filter(token => token.to <= from);
    const last = before.at(-1)?.text;
    const prefix = source.slice(from, context.pos);
    if (partial && ambiguousVariable(partial)) return null;
    if (!parsed.ok && /^(?:"|\$\{|\[\[)/.test(prefix) && !LOCAL_DRAFT_PREFIX.test(prefix)) return null;
    const matching = (options: Completion[], end = to) => {
      const query = (prefix.startsWith('"') ? (text({ text: prefix.endsWith('"') && prefix.length > 1 ? prefix : `${prefix}"`, from, to }) ?? prefix.slice(1)) : prefix).toLowerCase();
      const filtered = options.filter(option => option.label.toLowerCase().includes(query) || option.detail?.toLowerCase().startsWith(query)).slice(0, 100);
      return context.aborted || !filtered.length ? null : { from, to: end, options: filtered, filter: false };
    };
    const functions = (options: Completion[]) => {
      if (last !== "select" && last !== "analysis" && last !== ",") return matching(options);
      const following = source.slice(context.pos);
      // An incomplete call can be suggested while typing its name, but a
      // draft with arguments to the right needs a parser span to replace it.
      if (!parsed.ok && /^\w*\s*\(/.test(following) && (prefix || !/^by\s*\(/.test(following))) return null;
      const call = parsed.ok ? callSpans(parsed.value.ast).find(span => span.start === from) : undefined;
      const end = call?.end ?? to;
      if (call && tokens.some(token => token.from >= from && token.to <= end && ambiguousVariable(token))) return null;
      const beforeSpace = (last === "select" || last === "analysis") && before.at(-1)?.to === from ? " " : "";
      const afterSpace = /\w/.test(source.charAt(end)) ? " " : "";
      return matching(beforeSpace || afterSpace ? options.map(option => ({ ...option, apply: `${beforeSpace}${option.label}${afterSpace}` })) : options, end);
    };
    const variables = sources.variables.map(({ value, label }) => ({ label: value, detail: label === value ? undefined : label, type: "variable" }));
    if (prefix.startsWith("$") || prefix.startsWith("[[")) {
      const formatted = prefix.startsWith("${") ? variables.map(item => ({ ...item, label: `\${${item.label.slice(1)}}` }))
        : prefix.startsWith("[[") ? variables.map(item => ({ ...item, label: `[[${item.label.slice(1)}]]` })) : variables;
      return matching(formatted);
    }
    if (!before.length) return matching([{ label: "namespace", apply: "namespace " }]);
    if (last === "analysis") return functions(ANALYSIS_FUNCTIONS);
    if (["every", "offset", "legend", "formula"].includes(last ?? "")) {
      return matching([...variables, ...last === "every" ? [{ label: "auto" }] : []]);
    }
    if (last === "select") return functions([...BAYOUQL_FUNCTIONS]);
    try {
      if (last === "namespace") {
        const prior = priorIdentities(sources.priorCatalog)?.namespaces;
        return matching([...catalogChoices(await sources.namespaces(), item => item.name, item => item.id,
          item => conflictsWithPrior(prior?.get(item.name), item.id), sources.acceptCatalogName), ...variables]);
      }
      const namespace = selector(before, 1);
      if (!namespace) return context.explicit ? matching(variables) : null;
      const namespaces = await sources.namespaces();
      const namespaceId = boundId(namespace, namespaces, item => item.id, item => item.name, sources.resolveTemplate);
      if (context.aborted || !namespaceId) return matching(variables);
      const selectedNamespace = namespaces.find(item => item.id === namespaceId)!;
      const definitions = await sources.definitions(namespaceId);
      if (context.aborted) return null;
      const namespaceEnd = namespace.kind === "id" ? 5 : 2;
      let metricAt = ["metric", "derived"].includes(before[namespaceEnd]?.text ?? "") ? namespaceEnd : -1;
      for (let i = namespaceEnd; i < before.length - 3; i++) {
        if (before[i]?.text === "let" && /^[A-D]$/.test(before[i + 1]?.text ?? "") && before[i + 2]?.text === "=" && before[i + 3]?.text === "metric") metricAt = i + 3;
      }
      const kind = before[metricAt]?.text === "derived" ? "derived_metric" : "metric";
      const candidates = definitions.filter(item => item.kind === kind);
      if (metricAt === before.length - 1) {
        const prior = priorIdentities(sources.priorCatalog)?.definitions;
        const dynamicNamespace = hasTemplate(namespace.value);
        return matching([...catalogChoices(candidates, item => item.name, item => item.definitionId,
          item => dynamicNamespace || conflictsWithPrior(prior?.get(definitionIdentityKey(item)), item.definitionId),
          sources.acceptCatalogName && (definition => sources.acceptCatalogName!(selectedNamespace, definition))), ...variables]);
      }
      if (metricAt === -1) return matching(["metric", "derived", "let"].map(label => ({ label, apply: `${label} ` })));
      const selected = selector(before, metricAt + 1);
      const definitionId = boundId(selected, candidates, item => item.definitionId, item => item.name, sources.resolveTemplate);
      const definition = candidates.find(item => item.definitionId === definitionId);
      if (!definition) return context.explicit ? matching(variables) : null;
      const marker = before.findIndex((token, index) => index > metricAt && token.text === "@");
      const versionToken = marker === -1 ? undefined : before[marker + 1]?.text;
      const version: BayouVersion = versionToken === "all" ? { mode: "all" } : versionToken && /^\d+$/.test(versionToken) ? { mode: "number", number: Number(versionToken) } : { mode: "current" };
      if (last === "@") {
        const versions = definition.kind === "metric" ? definition.versions : await sources.derivedVersions(namespaceId, definition.definitionId);
        return matching([{ label: "current" }, ...versions.map(item => ({ label: String(item.version) })),
          ...definition.kind === "metric" && !before.some(token => token.text === "let") && definition.versions.length <= MAX_QUERY_VERSIONS && versionsAreCompatible(definition.versions) ? [{ label: "all" }] : []]);
      }

      let paren = -1;
      let brace = -1;
      for (let i = metricAt + 1; i < before.length; i++) {
        switch (before[i]!.text) {
          case "{": brace = i; break;
          case "}": brace = -1; break;
          case "(": paren = i; break;
          case ")": paren = -1; break;
        }
      }
      const groupBy = paren !== -1 && before[paren - 1]?.text === "by";
      if (brace < 0 && !groupBy) return context.explicit || prefix || last === "," ? functions([...BAYOUQL_FUNCTIONS, ...variables]) : null;
      const versions = definition.kind === "metric" ? selectedVersions(definition, version) : [];
      const derivedShape = definition.kind === "derived_metric" ? version.mode === "number"
        ? (await sources.derivedVersions(namespaceId, definition.definitionId)).find(item => item.version === version.number)
        : definition : undefined;
      const labels = definition.kind === "metric" ? (versionsAreCompatible(versions) ? versions[0]?.labels : undefined) : derivedShape?.dimensions;
      if (brace < 0 || paren < brace) return matching([...literalChoices(labels?.map(item => item.name) ?? []), ...variables]);
      if (before[paren - 1]?.text !== "in") return matching(variables);
      if (derivedShape?.dependencyIssues.some(issue => issue.issue === "unavailable")) return matching(variables);

      // Find the current predicate's start, skipping commas inside value lists.
      let preceding = -1;
      let valueList = false;
      for (let i = brace + 1; i < paren; i++) {
        if (before[i]!.text === "(") valueList = true;
        else if (before[i]!.text === ")") valueList = false;
        else if (before[i]!.text === "," && !valueList) preceding = i;
      }
      const labelAt = (preceding < 0 ? brace : preceding) + 1;
      if (labelAt !== paren - 2 && !(labelAt === paren - 3 && before[labelAt + 1]?.text === "not")) return matching(variables);
      const label = text(before[labelAt]);
      if (!label || context.aborted) return null;

      // Keep only complete preceding predicates of this input, parsed by the
      // same grammar. Do not send the value currently being authored.
      const prefixFilters = preceding < 0 ? "" : `${source.slice(before[brace]!.from, before[preceding]!.from)} }`;
      // Replace only the completion range in a temporary parse; if the
      // remaining draft still cannot parse, use the preceding predicates.
      let query = parsed.ok ? parsed.value.ast : undefined;
      if (!query) {
        const repaired = parseBayouQL(`${source.slice(0, from)}""${source.slice(to)}`);
        if (repaired.ok) query = repaired.value;
      }
      if (!labels?.some(item => item.name === sources.resolveTemplate(label))) return matching(variables);
      const prefixParsed = parseBayouQL(`namespace id(${JSON.stringify(namespaceId)}) ${kind === "metric" ? "metric" : "derived"} id(${JSON.stringify(definition.definitionId)}) ${prefixFilters}${kind === "metric" ? " select count()" : ""}`);
      if (!prefixParsed.ok || !("filters" in prefixParsed.value.body)) return matching(variables);
      const body = query?.body;
      const input = body && "inputs" in body ? body.inputs.find(item => item.span.start <= before[metricAt]!.from && item.span.end >= before[paren]!.to) : undefined;
      const predicates = input?.filters ?? (body && "filters" in body ? body.filters : prefixParsed.value.body.filters);
      const filters = predicates.filter(filter => sources.resolveTemplate(filter.label.value) !== sources.resolveTemplate(label))
        .map(filter => ({ label: filter.label.value, op: filter.op, values: filter.values.map(item => item.value) }));
      const offset = (value: string | number | undefined) => parseOffsetDuration(typeof value === "string" ? sources.resolveTemplate(value) : value) ?? 0;
      const offsetSeconds = offset(input?.offset?.value) + offset(query?.offset?.value);
      const discoveryNumber = derivedShape ? ("version" in derivedShape ? derivedShape.version : derivedShape.currentVersion)
        : input && version.mode === "current" ? definition.currentVersion : undefined;
      const discoveryVersion = discoveryNumber === undefined ? version : { mode: "number" as const, number: discoveryNumber };
      const values = await sources.labelValues({ refId: "BayouQL completion", namespaceId, sourceKind: kind,
        definitionId: definition.definitionId, version: discoveryVersion, filters, ...(offsetSeconds ? { offsetSeconds } : {}),
        ...(derivedShape ? { discoveryTimeMode: derivedShape.analysis?.timeMode ?? "range" } : {}) }, label, versions[0]?.valueType ?? "numeric");
      return matching([...literalChoices(values), ...variables]);
    } catch {
      // Discovery is optional assistance; compiler diagnostics and Apply
      // surface actionable catalog/template failures separately.
      return context.explicit ? matching(variables) : null;
    }
  };
}
