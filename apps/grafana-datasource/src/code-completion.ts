import { insertCompletionText, pickedCompletion, type Completion, type CompletionSource } from "@codemirror/autocomplete";
import { MAX_QUERY_VERSIONS } from "../../web/lib/query/contract";
import { parseOffsetDuration } from "../../web/lib/query/offset";
import { parseBayouQL, MAX_BAYOUQL_LENGTH, type BayouQLAst, type BayouQLCatalog } from "./dsl";
import { bareVariable } from "./dsl/syntax";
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

// A recovery lexer only for completion positions. The compiler still owns
// syntax and binding: suggestions must work even halfway through a token.
const WORD = /^[A-Za-z_]\w*$/;
const DELIMITED_VARIABLE_START = /^(?:\$\{|\[\[)/;
function delimitedVariableBody(value: string): string | undefined {
  if (DELIMITED_VARIABLE_START.test(value) && bareVariable.test(value)) {
    return value.slice(2, value.startsWith("${") ? -1 : -2);
  }
}

function hasNestedVariableStart(value: string, body: string): boolean {
  return body.includes(value.slice(0, 2));
}
const RECOVERY_TOKEN = /"(?:[^"\\\n]|\\[^\n])*(?:"|\\?(?=\n|$))|\$\{[^}\n]*\}?|\[\[[^\]\n]*(?:\]\])?|\$\w*|\w+|[^\s]/g;
type Token = { text: string; from: number; to: number; replacementEnd?: number; ambiguous?: boolean };
function text(token?: Token): string | undefined {
  if (!token) return undefined;
  if (!token.text.startsWith('"')) return token.text;
  try { return JSON.parse(token.text) as string; } catch { return undefined; }
}

function quotedSelectorEnd(source: string, tokens: Token[], index: number, cursor: number, clause: string): number {
  const token = tokens[index]!;
  if (text(token) === undefined) return cursor;
  const boundary = clause === "namespace" ? /\b(?:metric|derived|let)\b/
    : clause === "metric" ? /[@{]|\bselect\b/
    : /[@{]|\b(?:by|top|bottom|range|every|offset|sampling)\b/;
  const tail = source.slice(cursor, token.to - 1);
  const after = source.slice(token.to).trimStart();
  // The apparent closing quote may open a later selector or predicate value.
  // Check only the immediate selector continuation, not the whole draft.
  const next = tokens[index + 1]?.text;
  if (clause === "namespace" && ((next === "metric" || next === "derived") && selector(tokens, index + 2)
    || next === "let" && /^[A-D]$/.test(tokens[index + 2]?.text ?? "") && tokens[index + 3]?.text === "=")) return token.to;
  const opensLaterString = /(?:[{(,]|\b(?:metric|derived))\s*$/.test(tail);
  if (boundary.test(tail) && (opensLaterString || after && after.search(boundary) !== 0)) return cursor;
  return token.to;
}

function valueCanEndAt(source: string, end: number): boolean {
  const after = /\s*(.)?/y;
  after.lastIndex = end;
  const next = after.exec(source)?.[1];
  return next === undefined || next === "," || next === ")";
}

// Parse just the local list so an unfinished clause elsewhere cannot turn
// punctuation in a valid quoted value into a recovery delimiter.
function valueTailParses(source: string, start: number, repairing = false): boolean {
  const lexer = new RegExp(RECOVERY_TOKEN);
  lexer.lastIndex = start;
  for (let match; (match = lexer.exec(source));) {
    if (match[0] === "}") return false;
    if (match[0] !== ")") continue;
    const end = lexer.lastIndex;
    const next = source.slice(end).trimStart().charAt(0);
    if (next && next !== "}" && next !== ",") return false;
    const head = `namespace N derived D {label in (${repairing ? '""' : ""}`;
    if (!repairing || next !== ",") return parseBayouQL(`${head}${source.slice(start, end)}}`).ok;
    // A following predicate is evidence for this boundary only if its
    // untouched suffix parses, regardless of how its label is written.
    for (let tail; (tail = lexer.exec(source));) {
      if (tail[0] === "}") return parseBayouQL(head + source.slice(start, lexer.lastIndex)).ok;
    }
    return false;
  }
  return false;
}

function recoveryTokens(source: string, cursor?: number): Token[] {
  const lexer = new RegExp(RECOVERY_TOKEN);
  const tokens: Token[] = [];
  let listStart: number | undefined;
  let listParses: boolean | undefined;
  for (let match; (match = lexer.exec(source));) {
    const token: Token = { text: match[0], from: match.index, to: lexer.lastIndex };
    if (token.text === "(" && tokens.at(-1)?.text === "in") {
      listStart = token.to;
      listParses = undefined;
    }
    if (token.text === ")") listStart = undefined;
    if (listStart !== undefined && cursor !== undefined && token.from < cursor && cursor < token.to) {
      const body = delimitedVariableBody(token.text);
      if (body !== undefined) {
        const predicateEnd = /\)\s*(?=,)/.exec(body);
        const borrowsPredicate = predicateEnd && valueTailParses(source, token.from + 2 + predicateEnd.index, true);
        if (borrowsPredicate || predicateEnd && !(listParses ??= valueTailParses(source, listStart))
          || body.includes(",") && hasNestedVariableStart(token.text, body)) {
          // A broad format argument can lex successfully even if it swallows
          // the next predicate. Don't guess which interpretation was intended.
          token.ambiguous = true;
        } else if (/\)\s*}$/.test(token.text) && !(listParses ??= valueTailParses(source, listStart))) {
          // The final predicate brace can masquerade as the reference's brace,
          // even at EOF where there is no following token to expose it.
          token.replacementEnd = cursor;
        }
      }
    }
    if (listStart !== undefined && token.text.startsWith('"')) {
      const editing = cursor !== undefined && token.from < cursor && cursor <= token.to;
      const hasClosingQuote = text(token) !== undefined && valueCanEndAt(source, token.to);
      if (editing || !hasClosingQuote) {
        const content = /^(?:\\[^\n]|[^\\",)\n])*(?=[,)])/.exec(token.text.slice(1));
        if (content && !(listParses ??= valueTailParses(source, listStart))) {
          const delimiter = token.from + 1 + content[0].length;
          if ((!editing || delimiter >= cursor) && valueTailParses(source, delimiter, true)) {
            token.replacementEnd = token.to = lexer.lastIndex = delimiter;
            token.text = source.slice(token.from, delimiter);
          } else if (editing) {
            token.replacementEnd = cursor;
          }
        } else if (editing && !hasClosingQuote) {
          token.replacementEnd = cursor;
        }
      }
    }
    tokens.push(token);
  }
  return tokens;
}

export function recoveredQuotedValues(source: string): string[] {
  return recoveryTokens(source).flatMap(token => {
    const decoded = token.text.startsWith('"') ? text(token) : undefined;
    return decoded === undefined ? [] : [decoded];
  });
}

// Consume only the operation's known arguments, not everything up to a
// clause keyword: e.g. `identity range` is an argument, not a time mode.
function analysisCallEnd(source: string, tokens: Token[], close: number): number | undefined {
  const end = tokens[close]!.to;
  const output = tokens[close + 1];
  if (!output) return end;
  const clause = tokens[close + 2];
  switch (output.text) {
    case "slope": case "line": return output.to;
    case "union": case "intersection": case "difference": case "jaccard": case "intersection_ratio": {
      if (clause?.text !== "identity") return output.to;
      const value = tokens[close + 3];
      if (value && (WORD.test(value.text) || value.text.startsWith('"') && text(value) !== undefined)) return value.to;
      if (value && bareVariable.test(value.text)) {
        const body = delimitedVariableBody(value.text);
        // The lexer accepts punctuation in a format argument. Independently
        // guard against borrowing a delimiter from a following clause.
        if (body !== undefined && (hasNestedVariableStart(value.text, body) || /\s(?:every|offset|legend)\s*"/.test(body))) return undefined;
        return value.to;
      }
      return value && DELIMITED_VARIABLE_START.test(value.text) ? undefined : clause.to;
    }
    case "time_to_threshold": case "compliance": case "burn_rate": case "budget_remaining": {
      if (clause?.text !== (output.text === "time_to_threshold" ? "threshold" : "objective")) return output.to;
      // Like the compiler's number token, this may end just before a word.
      // A duration suffix is part of that token but is not a numeric argument.
      const number = /^\s*(?:[+-]\s*)?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?([smhdw])?/.exec(source.slice(clause.to));
      return number && !number[1] ? clause.to + number[0].length : clause.to;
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
    const tokens = recoveryTokens(source, context.pos);
    const current = tokens.findIndex((token, index) => token.from < context.pos && token.to >= context.pos && /^[\w"$\[]/.test(token.text)
      && !(token.to === context.pos && (token.text === "select" || token.text === "analysis") && tokens[index + 1]?.text === "("));
    const before = tokens.filter(token => token.to <= (current === -1 ? context.pos : tokens[current]!.from));
    const last = before.at(-1)?.text;
    const partial = current === -1 ? undefined : tokens[current];
    if (partial?.ambiguous) return null;
    const from = partial?.from ?? context.pos;
    const to = partial?.to ?? context.pos;
    const prefix = source.slice(from, context.pos);
    const inSelector = last === "namespace" || last === "metric" || last === "derived";
    let replacementEnd = partial?.replacementEnd ?? to;
    if (partial?.text.startsWith('"')) {
      if (inSelector) replacementEnd = quotedSelectorEnd(source, tokens, current, context.pos, last);
      else if (partial.replacementEnd === undefined && text(partial) === undefined) replacementEnd = context.pos;
    } else if (partial && DELIMITED_VARIABLE_START.test(partial.text)) {
      const body = delimitedVariableBody(partial.text);
      if (body === undefined || /\s/.test(body.split(":", 1)[0]!)) replacementEnd = context.pos;
      // An opening delimiter can belong to a predicate or a later selector.
      else if (inSelector && /\{|\[\[/.test(body)) return null;
    }
    const matching = (options: Completion[], end = replacementEnd) => {
      const query = (prefix.startsWith('"') ? (text({ text: prefix.endsWith('"') && prefix.length > 1 ? prefix : `${prefix}"`, from, to }) ?? prefix.slice(1)) : prefix).toLowerCase();
      const filtered = options.filter(option => option.label.toLowerCase().includes(query) || option.detail?.toLowerCase().startsWith(query)).slice(0, 100);
      return context.aborted || !filtered.length ? null : { from, to: end, options: filtered, filter: false };
    };
    const functions = (options: Completion[], analysis = false) => {
      if (last !== "select" && last !== "analysis" && last !== ",") return matching(options);
      const start = current < 0 ? before.length : current;
      const first = tokens[start];
      const namedCall = first && WORD.test(first.text) && (analysis ? ANALYSIS_FUNCTIONS : BAYOUQL_FUNCTIONS)
        .some(({ label }) => label.slice(0, label.indexOf("(")).startsWith(first.text));
      if (current >= 0 && !namedCall && tokens[start + 1]?.text === "(") return null;
      const open = namedCall ? start + 1 : start;
      let end = replacementEnd;
      // Calls have flat arguments. Do not scan through clauses to try to
      // balance an incomplete call, or mistake `by (...)` for an argument list.
      if (tokens[open]?.text === "(" && (namedCall || current < 0)) {
        const args = analysis ? /^[\sA-D,]*\)/ : /^[\s\d.eE+,\-]*\)/;
        const match = args.exec(source.slice(tokens[open]!.to));
        if (!match) return null;
        const closeEnd = tokens[open]!.to + match[0].length;
        const close = tokens.findIndex(token => token.to === closeEnd);
        if (close < 0) return null;
        const callEnd = analysis ? analysisCallEnd(source, tokens, close) : closeEnd;
        if (callEnd === undefined) return null;
        end = callEnd;
      }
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
    if (last === "analysis") return functions(ANALYSIS_FUNCTIONS, true);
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
      let parsed = parseBayouQL(source);
      if (!parsed.ok && partial?.text.startsWith('"')) {
        parsed = parseBayouQL(`${source.slice(0, from)}""${source.slice(replacementEnd)}`);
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
