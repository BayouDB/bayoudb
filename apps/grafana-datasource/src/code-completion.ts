import { insertCompletionText, pickedCompletion, type Completion, type CompletionSource } from "@codemirror/autocomplete";
import { MAX_QUERY_VERSIONS } from "../../web/lib/query/contract";
import { parseOffsetDuration } from "../../web/lib/query/offset";
import { parseBayouQL, MAX_BAYOUQL_LENGTH, type BayouQLAst, type BayouQLCatalog } from "./dsl";
import { hasTemplate } from "./templating";
import { selectedVersions, versionsAreCompatible } from "./metadata";
import type { BayouDefinitionMetadata, BayouDerivedVersionMetadata, BayouNamespaceSummary, BayouQuery, BayouVersion } from "./types";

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
  labelValues(target: BayouQuery, label: string, valueType: "numeric" | "string"): Promise<string[]>;
  resolveTemplate(value: string): string;
  variables: readonly { value: string; label?: string }[];
  priorCatalog?: BayouQLCatalog;
  acceptCatalogName?(namespace: BayouNamespaceSummary, definition?: BayouDefinitionMetadata): void;
};

// A recovery lexer only for completion positions. The compiler still owns
// syntax and binding: suggestions must work even halfway through a token.
const WORD = /^[A-Za-z_]\w*$/;
const VARIABLE = /^(?:\$\w+|\$\{[^}\n]+\}|\[\[[^\]\n]+\]\])$/;
const DELIMITED_VARIABLE_START = /^(?:\$\{|\[\[)/;
// A bare closing delimiter (e.g. a predicate's `}`) needn't finish a reference.
const BOUNDED_VARIABLE = /^(?:\$\{[^\s@{}\[\](),"]+\}|\[\[[^\s@{}\[\](),"]+\]\])$/;
const RECOVERY_TOKEN = /"(?:[^"\\\n]|\\[^\n])*(?:"|\\?(?=\n|$))|\$\{[^}\n]*\}?|\[\[[^\]\n]*(?:\]\])?|\$\w*|\w+|[^\s]/g;
type Token = { text: string; from: number; to: number };
function text(token?: Token): string | undefined {
  if (!token) return undefined;
  if (!token.text.startsWith('"')) return token.text;
  try { return JSON.parse(token.text) as string; } catch { return undefined; }
}

// Consume only the operation's known arguments, not everything up to a
// clause keyword: e.g. `identity range` is an argument, not a time mode.
function analysisCallEnd(source: string, tokens: Token[], close: number): number {
  const end = tokens[close]!.to;
  const output = tokens[close + 1];
  if (!output) return end;
  const clause = tokens[close + 2];
  switch (output.text) {
    case "slope": case "line": return output.to;
    case "union": case "intersection": case "difference": case "jaccard": case "intersection_ratio": {
      if (clause?.text !== "identity") return output.to;
      const value = tokens[close + 3];
      if (value && (WORD.test(value.text) || /^\$\w+$/.test(value.text) || BOUNDED_VARIABLE.test(value.text)
        || value.text.startsWith('"') && text(value) !== undefined)) return value.to;
      return clause.to;
    }
    case "time_to_threshold": case "compliance": case "burn_rate": case "budget_remaining": {
      if (clause?.text !== (output.text === "time_to_threshold" ? "threshold" : "objective")) return output.to;
      const number = /^\s*(?:[+-]\s*)?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?(?![\w.])/.exec(source.slice(clause.to));
      return number ? clause.to + number[0].length : clause.to;
    }
    default: return end;
  }
}

function selector(tokens: Token[], start: number): { kind: BayouQLAst["namespace"]["kind"]; value: string } | undefined {
  const token = tokens[start];
  if (token?.text === "id" && tokens[start + 1]?.text === "(" && tokens[start + 3]?.text === ")") {
    const value = text(tokens[start + 2]);
    return value ? { kind: "id", value } : undefined;
  }
  const value = text(token);
  if (!value || !token || !(WORD.test(token.text) || VARIABLE.test(token.text) || token.text.startsWith('"'))) return undefined;
  return { kind: VARIABLE.test(token.text) ? "variable" : "name", value };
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

function catalogChoices<T>(entries: T[], name: (entry: T) => string, id: (entry: T) => string, pin: (entry: T) => boolean, accept?: (entry: T) => void): Completion[] {
  const counts = new Map<string, number>();
  for (const entry of entries) counts.set(name(entry), (counts.get(name(entry)) ?? 0) + 1);
  return entries.map(entry => {
    const useId = pin(entry) || counts.get(name(entry)) !== 1;
    const label = name(entry);
    const insertion = JSON.stringify(label);
    const apply: Completion["apply"] = useId ? `id(${JSON.stringify(id(entry))})` : !accept ? insertion : (view, completion, from, to) => {
      const spec = { ...insertCompletionText(view.state, insertion, from, to), annotations: pickedCompletion.of(completion) };
      const transaction = view.state.update(spec);
      // An identical completion should move the cursor, not remap lint marks.
      if (transaction.newDoc.eq(view.state.doc)) view.dispatch({ ...spec, changes: undefined });
      else view.dispatch(transaction);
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
    const tokens = [...source.matchAll(RECOVERY_TOKEN)].map(match => ({ text: match[0], from: match.index, to: match.index + match[0].length }));
    const current = tokens.findIndex((token, index) => token.from < context.pos && token.to >= context.pos && /^[\w"$\[]/.test(token.text)
      && !(token.to === context.pos && (token.text === "select" || token.text === "analysis") && tokens[index + 1]?.text === "("));
    const before = tokens.filter(token => token.to <= (current === -1 ? context.pos : tokens[current]!.from));
    const last = before.at(-1)?.text;
    const partial = current === -1 ? undefined : tokens[current];
    const from = partial?.from ?? context.pos;
    const to = partial?.to ?? context.pos;
    const prefix = source.slice(from, context.pos);
    let replacementEnd = partial && (partial.text.startsWith('"') && text(partial) === undefined
      || DELIMITED_VARIABLE_START.test(partial.text) && !BOUNDED_VARIABLE.test(partial.text)) ? context.pos : to;
    const matching = (options: Completion[], end = replacementEnd) => {
      const query = (prefix.startsWith('"') ? (text({ text: prefix.endsWith('"') && prefix.length > 1 ? prefix : `${prefix}"`, from, to }) ?? prefix.slice(1)) : prefix).toLowerCase();
      const filtered = options.filter(option => option.label.toLowerCase().includes(query) || option.detail?.toLowerCase().startsWith(query)).slice(0, 100);
      return context.aborted || !filtered.length ? null : { from, to: end, options: filtered, filter: false };
    };
    const selectorEnd = () => {
      // A later value's opening quote can look like the selector's closing
      // quote. Prefer the authored prefix if only that repair parses.
      return prefix.startsWith('"') && context.pos < replacementEnd && !parseBayouQL(source).ok
        && parseBayouQL(`${source.slice(0, from)}"name"${source.slice(context.pos)}`).ok ? context.pos : replacementEnd;
    };
    const functions = (options: Completion[], analysis = false) => {
      // Suggestions insert whole calls, so replace any existing argument list.
      let open = current + 1;
      if (current < 0) {
        if (last !== "select" && last !== "analysis" && last !== ",") return matching(options);
        open = before.length;
        if (WORD.test(tokens[open]?.text ?? "")) open++;
      }
      if (tokens[open]?.text === "(") {
        let depth = 0;
        for (let i = open; i < tokens.length; i++) {
          const token = tokens[i]!;
          if (token.text === "(") depth++;
          else if (token.text === ")" && --depth === 0) {
            const joined = (last === "select" || last === "analysis") && before.at(-1)?.to === from;
            return matching(joined ? options.map(option => ({ ...option, apply: ` ${option.label}` })) : options,
              analysis ? analysisCallEnd(source, tokens, i) : token.to);
          }
        }
      }
      return matching(options);
    };
    const variables = sources.variables.map(({ value, label }) => ({ label: value, detail: label === value ? undefined : label, type: "variable" }));
    if (prefix.startsWith("$") || prefix.startsWith("[[")) {
      const formatted = prefix.startsWith("${") ? variables.map(item => ({ ...item, label: `\${${item.label.slice(1)}}` }))
        : prefix.startsWith("[[") ? variables.map(item => ({ ...item, label: `[[${item.label.slice(1)}]]` })) : variables;
      return matching(formatted);
    }
    if (!before.length) return matching([{ label: "namespace", apply: "namespace " }]);
    if (last === "analysis") return functions(ANALYSIS_FUNCTIONS, true);
    if (["every", "offset", "legend", "formula"].includes(last ?? "")) {
      return matching([...variables, ...last === "every" ? [{ label: "auto" }] : []]);
    }
    if (last === "select") return functions([...BAYOUQL_FUNCTIONS]);
    try {
      if (last === "namespace") return matching([...catalogChoices(await sources.namespaces(), item => item.name, item => item.id,
        item => !!sources.priorCatalog?.namespaces.some(prior => prior.name === item.name && prior.id.toLowerCase() !== item.id.toLowerCase()), sources.acceptCatalogName), ...variables], selectorEnd());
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
      if (metricAt === before.length - 1) return matching([...catalogChoices(candidates, item => item.name, item => item.definitionId,
        item => hasTemplate(namespace.value) || !!sources.priorCatalog?.definitions.some(prior => prior.namespaceId.toLowerCase() === namespaceId.toLowerCase()
          && prior.kind === item.kind && prior.name === item.name && prior.definitionId.toLowerCase() !== item.definitionId.toLowerCase()),
        sources.acceptCatalogName && (definition => sources.acceptCatalogName!(selectedNamespace, definition))), ...variables], selectorEnd());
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
      const labels = definition.kind === "metric" ? (versionsAreCompatible(versions) ? versions[0]?.labels : undefined)
        : version.mode === "number"
          ? (await sources.derivedVersions(namespaceId, definition.definitionId)).find(item => item.version === version.number)?.dimensions
          : definition.dimensions;
      if (brace < 0 || paren < brace) return matching([...literalChoices(labels?.map(item => item.name) ?? []), ...variables]);
      if (before[paren - 1]?.text !== "in") return matching(variables);
      // The predicate immediately before this value list supplies its label.
      const label = text(before[paren - (before[paren - 2]?.text === "not" ? 3 : 2)]);
      if (!label || context.aborted) return null;

      // Keep only complete preceding predicates of this input, parsed by the
      // same grammar. Do not send the value currently being authored.
      let preceding = -1;
      let valueList = false;
      for (let i = brace + 1; i < paren; i++) {
        if (before[i]!.text === "(") valueList = true;
        else if (before[i]!.text === ")") valueList = false;
        else if (before[i]!.text === "," && !valueList) preceding = i;
      }
      const prefixFilters = preceding < 0 ? "" : `${source.slice(before[brace]!.from, before[preceding]!.from)} }`;
      let parsed = parseBayouQL(source);
      if (!parsed.ok && partial?.text.startsWith('"')) {
        // An unfinished quote can swallow the list delimiter, or even borrow
        // an opening quote from a later value. Find the delimiter from the
        // cursor and let the compiler check the repaired value in context.
        const tail = source.slice(context.pos, to).match(/^(?:\\[^\n]|[^\\",)\n])*(?=[,)])/);
        if (tail) {
          const end = context.pos + tail[0].trimEnd().length;
          const repaired = parseBayouQL(`${source.slice(0, from)}""${source.slice(end)}`);
          if (repaired.ok || text(partial) === undefined) {
            replacementEnd = end;
            parsed = repaired;
          }
        } else if (text(partial) === undefined) {
          // No reliable end: never replace the rest of the line blindly.
          replacementEnd = context.pos;
        }
      }
      if (!parsed.ok) {
        // An empty or partial list should not discard the rest of an otherwise
        // valid query (notably the input and global offsets after the cursor).
        const listStart = before[paren]!.to;
        const afterValue = source.slice(replacementEnd);
        const listEnd = [...afterValue.matchAll(RECOVERY_TOKEN)].find(token => token[0] === ")");
        if (listEnd) parsed = parseBayouQL(`${source.slice(0, listStart)}""${afterValue.slice(listEnd.index)}`);
      }
      if (!labels?.some(item => item.name === sources.resolveTemplate(label))) return matching(variables);
      const prefixParsed = parseBayouQL(`namespace id(${JSON.stringify(namespaceId)}) ${kind === "metric" ? "metric" : "derived"} id(${JSON.stringify(definition.definitionId)}) ${prefixFilters}${kind === "metric" ? " select count()" : ""}`);
      if (!prefixParsed.ok || !("filters" in prefixParsed.value.body)) return matching(variables);
      const body = parsed.ok ? parsed.value.body : undefined;
      const input = body && "inputs" in body ? body.inputs.find(item => item.span.start <= before[metricAt]!.from && item.span.end >= before[paren]!.to) : undefined;
      const predicates = input?.filters ?? (body && "filters" in body ? body.filters : prefixParsed.value.body.filters);
      const filters = predicates.filter(filter => sources.resolveTemplate(filter.label.value) !== sources.resolveTemplate(label))
        .map(filter => ({ label: filter.label.value, op: filter.op, values: filter.values.map(item => item.value) }));
      const offset = (value: string | number | undefined) => parseOffsetDuration(typeof value === "string" ? sources.resolveTemplate(value) : value) ?? 0;
      const offsetSeconds = offset(input?.offset?.value) + (parsed.ok ? offset(parsed.value.offset?.value) : 0);
      const discoveryVersion = input && version.mode === "current" ? { mode: "number" as const, number: definition.currentVersion } : version;
      const values = await sources.labelValues({ refId: "BayouQL completion", namespaceId, sourceKind: kind,
        definitionId: definition.definitionId, version: discoveryVersion, filters, ...(offsetSeconds ? { offsetSeconds } : {}) }, label, versions[0]?.valueType ?? "numeric");
      return matching([...literalChoices(values), ...variables]);
    } catch {
      // Discovery is optional assistance; compiler diagnostics and Apply
      // surface actionable catalog/template failures separately.
      return context.explicit ? matching(variables) : null;
    }
  };
}
