import { insertCompletionText, pickedCompletion, type Completion, type CompletionSource } from "@codemirror/autocomplete";
import { MAX_QUERY_VERSIONS } from "../../web/lib/query/contract";
import { parseOffsetDuration } from "../../web/lib/query/offset";
import type { BayouQLCatalog } from "./dsl";
import { parseBayouQLCompletion, type Selector } from "./dsl/syntax";
import type { LabelDiscoveryTarget } from "./datasource";
import { hasTemplate } from "./templating";
import { selectedVersions, versionsAreCompatible } from "./metadata";
import type { BayouDefinitionMetadata, BayouDerivedVersionMetadata, BayouNamespaceSummary } from "./types";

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

const DRAFT_STRING_PREFIX = /^("(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*)(?:"|\\(?:u[\da-fA-F]{0,3})?)?$/;

function quotedPrefix(prefix: string): string | undefined {
  const complete = DRAFT_STRING_PREFIX.exec(prefix)?.[1];
  return complete === undefined ? undefined : JSON.parse(`${complete}"`) as string;
}

export function recoveredQuotedValues(source: string): string[] {
  // Template invalidation can conservatively check both interpretations of
  // a quote in a draft. Neither interpretation authorizes a text edit.
  return Array.from(source.matchAll(/"(?:[^"\\\r\n]|\\[^\r\n])*(?=")|\\[\s\S]/g)).flatMap(([candidate]) => {
    if (!candidate.startsWith('"')) return [];
    try { return [JSON.parse(`${candidate}"`) as string]; } catch { return []; }
  });
}

function boundId<T>(choice: Selector, entries: T[], id: (entry: T) => string, name: (entry: T) => string, resolve: (value: string) => string): string | undefined {
  if (choice.kind !== "name") {
    const value = choice.kind === "variable" ? resolve(choice.value) : choice.value;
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

const SCALAR_FUNCTIONS = BAYOUQL_FUNCTIONS.filter(option => option.label !== "top_values(10)");

export function bayouQLCompletion(sources: CodeCompletionSources): CompletionSource {
  return async (context) => {
    const text = context.state.doc.toString();
    const site = parseBayouQLCompletion(text, context.pos);
    if (!site) return null;
    const { from, to, kind, namespace, source, label } = site;
    const prefix = text.slice(from, context.pos);
    const query = (prefix.startsWith('"') ? quotedPrefix(prefix) : prefix)?.toLowerCase();
    if (query === undefined) return null;
    const matching = (options: readonly Completion[]) => {
      const filtered = options.filter(option => option.label.toLowerCase().includes(query) || option.detail?.toLowerCase().startsWith(query)).slice(0, 100);
      if (context.aborted || !filtered.length) return null;
      if (text.charAt(from) === '"' && /\w/.test(text.charAt(from - 1))) {
        // Quotes separate the original token from its keyword. Word insertions
        // need a space instead; named catalog picks keep their custom apply.
        return { from, to, options: filtered.map(option => {
          const apply = option.apply ?? option.label;
          return typeof apply === "string" && /^\w/.test(apply) ? { ...option, apply: ` ${apply}` } : option;
        }), filter: false };
      }
      return { from, to, options: filtered, filter: false };
    };
    const spaced = (options: readonly Completion[]) => {
      const before = /\w/.test(text.charAt(from - 1)) ? " " : "";
      const after = /\w/.test(text.charAt(to)) ? " " : "";
      return matching(before || after ? options.map(option => ({ ...option, apply: `${before}${option.label}${after}` })) : options);
    };
    if (kind === "namespace_keyword") return matching([{ label: "namespace", apply: "namespace " }]);
    if (kind === "source_keyword") return matching(["metric", "derived", "let"].map(label => ({ label, apply: `${label} ` })));
    if (kind === "function") return spaced(source?.input ? SCALAR_FUNCTIONS : BAYOUQL_FUNCTIONS);
    if (kind === "analysis") return spaced(site.analysisInputs === 1 ? ANALYSIS_FUNCTIONS.slice(0, 1) : ANALYSIS_FUNCTIONS.slice(1));

    const variables = sources.variables.map(({ value, label }) => {
      const reference = prefix.startsWith("${") ? `\${${value.slice(1)}}` : prefix.startsWith("[[") ? `[[${value.slice(1)}]]` : value;
      return { label: reference, detail: label === value ? undefined : label, type: "variable",
        apply: /\w/.test(reference.at(-1) ?? "") && /\w/.test(text.charAt(to)) ? `${reference} ` : undefined };
    });
    if (kind !== "version" && (prefix.startsWith("$") || prefix.startsWith("[["))) return matching(variables);
    if (kind === "interval") return matching([...variables, { label: "auto", apply: /\w/.test(text.charAt(to)) ? "auto " : undefined }]);
    if (kind === "variable") return matching(variables);
    try {
      const prior = priorIdentities(sources.priorCatalog);
      const namespaces = await sources.namespaces();
      if (kind === "namespace") return matching([...catalogChoices(namespaces, item => item.name, item => item.id,
        item => conflictsWithPrior(prior?.namespaces.get(item.name), item.id), sources.acceptCatalogName), ...variables]);
      if (!namespace || !source) return null;
      const namespaceId = boundId(namespace, namespaces, item => item.id, item => item.name, sources.resolveTemplate);
      if (context.aborted || !namespaceId || (namespace.kind === "name" && conflictsWithPrior(prior?.namespaces.get(namespace.value), namespaceId))) return null;
      const selectedNamespace = namespaces.find(item => item.id === namespaceId)!;
      const definitions = await sources.definitions(namespaceId);
      if (context.aborted) return null;
      const candidates = definitions.filter(item => item.kind === source.kind && item.namespaceId.toLowerCase() === namespaceId.toLowerCase());
      if (kind === "selector") return matching([...catalogChoices(candidates, item => item.name, item => item.definitionId,
        item => namespace.kind === "variable" || conflictsWithPrior(prior?.definitions.get(definitionIdentityKey(item)), item.definitionId),
        sources.acceptCatalogName && (definition => sources.acceptCatalogName!(selectedNamespace, definition))), ...variables]);
      const { selector, version, filters } = source;
      if (!selector || (selector.kind === "name" && namespace.kind === "variable")) return null;
      const definitionId = boundId(selector, candidates, item => item.definitionId, item => item.name, sources.resolveTemplate);
      const definition = candidates.find(item => item.definitionId === definitionId);
      if (!definition || (selector.kind === "name" && conflictsWithPrior(prior?.definitions.get(definitionIdentityKey(definition)), definition.definitionId))) return null;
      if (kind === "version") {
        const versions = definition.kind === "metric" ? definition.versions : await sources.derivedVersions(namespaceId, definition.definitionId);
        return spaced([{ label: "current" }, ...versions.map(item => ({ label: String(item.version) })),
          ...definition.kind === "metric" && !source.input && versions.length <= MAX_QUERY_VERSIONS && versionsAreCompatible(definition.versions) ? [{ label: "all" }] : []]);
      }
      if (!version || !filters) return null;
      const selection = version.value;
      const versions = definition.kind === "metric" ? selectedVersions(definition, selection) : [];
      const derivedShape = definition.kind === "derived_metric" ? selection.mode === "number"
        ? (await sources.derivedVersions(namespaceId, definition.definitionId)).find(item => item.version === selection.number)
        : definition : undefined;
      const labels = definition.kind === "metric" ? (versionsAreCompatible(versions) ? versions[0]?.labels : undefined) : derivedShape?.dimensions;
      if (kind === "label") return matching([...literalChoices(labels?.map(item => item.name) ?? []), ...variables]);
      if (!label || context.aborted) return null;
      const resolvedLabel = sources.resolveTemplate(label);
      if (!labels?.some(item => item.name === resolvedLabel) || derivedShape?.dependencyIssues.some(issue => issue.issue === "unavailable")) return matching(variables);
      const otherFilters = filters.filter(filter => sources.resolveTemplate(filter.label.value) !== resolvedLabel)
        .map(filter => ({ label: filter.label.value, op: filter.op, values: filter.values.map(item => item.value) }));
      const offset = (value: string | undefined) => value === undefined ? 0 : hasTemplate(value)
        ? parseOffsetDuration(sources.resolveTemplate(value)) ?? 0 : parseOffsetDuration(value);
      const inputOffset = offset(source.offset?.value);
      const queryOffset = offset(site.queryOffset);
      if (inputOffset === undefined || queryOffset === undefined) return matching(variables);
      const offsetSeconds = parseOffsetDuration(inputOffset + queryOffset);
      const discoveryNumber = derivedShape ? ("version" in derivedShape ? derivedShape.version : derivedShape.currentVersion)
        : selection.mode === "current" ? versions[0]?.version : undefined;
      const discoveryVersion = discoveryNumber === undefined ? selection : { mode: "number" as const, number: discoveryNumber };
      const values = await sources.labelValues({ refId: "BayouQL completion", namespaceId, sourceKind: source.kind,
        definitionId: definition.definitionId, version: discoveryVersion, filters: otherFilters, ...(offsetSeconds ? { offsetSeconds } : {}),
        ...(derivedShape ? { discoveryTimeMode: derivedShape.analysis?.timeMode ?? "range" } : {}) }, label, versions[0]?.valueType ?? "numeric");
      return matching([...literalChoices(values), ...variables]);
    } catch {
      // Discovery is optional assistance; diagnostics and Apply report failures.
      return context.explicit && kind !== "version" ? matching(variables) : null;
    }
  };
}
