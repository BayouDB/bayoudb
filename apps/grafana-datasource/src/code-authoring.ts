import { parseBayouQL, type BayouQLCatalog, type BayouQLDiagnostic, type BayouQLResult } from "./dsl";
import { bindScopedBayouQL } from "./dsl/bind";
import { hasTemplate } from "./templating";
import { codeDraftTargetKey, type AppliedCodeCatalog, type EditorSessionSources } from "./session";
import type { BayouDerivedVersionMetadata, BayouQuery } from "./types";

export type CodeAuthoringSources = EditorSessionSources & {
  getDerivedVersions(namespaceId: string, definitionId: string): Promise<BayouDerivedVersionMetadata[]>;
  applyTemplateVariables(target: BayouQuery): BayouQuery;
};

function persistentDiscovery<K, V>(request: (key: K) => Promise<V>) {
  const cache = new Map<K, Promise<V>>();
  return (key: K) => {
    const found = cache.get(key);
    if (found) return found;
    const pending = request(key);
    cache.set(key, pending);
    // A failed request must not permanently block completions in this draft.
    void pending.catch(() => cache.delete(key));
    return pending;
  };
}

/** Discovery for lint and suggestions lives with the draft, not the saved query. */
export function draftDiscovery(datasource: CodeAuthoringSources) {
  const namespaces = persistentDiscovery(() => datasource.getNamespaces());
  const definitions = persistentDiscovery((id: string) => datasource.getQueryDefinitions(id));
  const versions = persistentDiscovery((ids: string) => {
    const [namespaceId, definitionId] = ids.split("/") as [string, string];
    return datasource.getDerivedVersions(namespaceId, definitionId);
  });
  let latestValues: { key: string; pending: Promise<string[]> } | undefined;
  return {
    namespaces: () => namespaces(undefined), definitions,
    derivedVersions: (namespaceId: string, definitionId: string) => versions(`${namespaceId}/${definitionId}`),
    labelValues(target: BayouQuery, label: string, valueType: "numeric" | "string", from: Date, to: Date) {
      const { namespaceId, sourceKind, definitionId, version, filters, offsetSeconds } = datasource.applyTemplateVariables(target);
      const resolvedLabel = datasource.resolveTemplate?.(label) ?? label;
      const key = JSON.stringify([namespaceId, sourceKind, definitionId, version, filters, offsetSeconds, resolvedLabel, valueType, from.getTime(), to.getTime()]);
      if (latestValues?.key === key) return latestValues.pending;
      // Pass authored values through: the datasource interpolates exactly once.
      const pending = datasource.getLabelValues(target, label, valueType, from, to);
      latestValues = { key, pending };
      void pending.catch(() => { if (latestValues?.pending === pending) latestValues = undefined; });
      return pending;
    },
  };
}

/** Undo can revisit any readable text from this draft's lifetime. */
export function rememberCatalogIdentities(prior: BayouQLCatalog, next: BayouQLCatalog): BayouQLCatalog {
  const namespaces = new Set(prior.namespaces.map(item => item.name));
  const definitionKey = (item: BayouQLCatalog["definitions"][number]) => JSON.stringify([item.namespaceId.toLowerCase(), item.kind, item.name]);
  const definitions = new Set(prior.definitions.map(definitionKey));
  const addedNamespaces = next.namespaces.filter(item => !namespaces.has(item.name));
  const addedDefinitions = next.definitions.filter(item => !definitions.has(definitionKey(item)));
  return addedNamespaces.length || addedDefinitions.length ? {
    namespaces: [...prior.namespaces, ...addedNamespaces], definitions: [...prior.definitions, ...addedDefinitions],
  } : prior;
}

export function draftTemplateContext(parsed: ReturnType<typeof parseBayouQL>, datasource: CodeAuthoringSources, incompleteSource?: string): string {
  if (!parsed.ok && incompleteSource === undefined) return "";
  const references = new Set<string>();
  const collect = (value: unknown) => {
    if (typeof value === "string") {
      for (const [reference] of value.matchAll(/\$\w+|\$\{[^}]+\}|\[\[[^\]]+\]\]/g)) references.add(reference);
    } else if (value !== null && typeof value === "object") Object.values(value).forEach(collect);
  };
  if (parsed.ok) collect(parsed.value);
  else if (incompleteSource !== undefined) {
    // Completion can discover from incomplete text even though lint and Apply
    // require a valid AST. Include references in intact JSON strings as well.
    collect(incompleteSource);
    for (const [quoted] of incompleteSource.matchAll(/"(?:[^"\\\n]|\\[^\n])*"/g)) {
      try { collect(JSON.parse(quoted)); } catch { /* Not an intact JSON string. */ }
    }
  }
  // Probe list interpolation so multi-value changes (and recoveries from
  // unresolved variables) are visible even before the draft is applied.
  const resolved = [...references].map(value => {
    try {
      return datasource.applyTemplateVariables({ refId: "", filters: [{ label: "context", op: "in", values: [value] }] }).filters?.[0]?.values;
    } catch (cause) { return cause instanceof Error ? cause.message : "Variable interpolation failed"; }
  });
  const legend = parsed.ok ? parsed.value.legend?.value : undefined;
  if (legend && hasTemplate(legend)) {
    // Legend interpolation uses Grafana's display text instead of its values.
    try {
      resolved.push(datasource.applyTemplateVariables({ refId: "", sourceKind: "inline_equation", equation: { expression: "1", inputs: [], name: legend } }).equation?.name);
    } catch (cause) { resolved.push(cause instanceof Error ? cause.message : "Variable interpolation failed"); }
  }
  return JSON.stringify(resolved);
}

export async function prepareBayouQL(
  source: string,
  datasource: CodeAuthoringSources,
  priorCatalog: BayouQLCatalog,
  discovery?: ReturnType<typeof draftDiscovery>,
): Promise<BayouQLResult<{ target: BayouQuery; catalog: AppliedCodeCatalog; pinned: boolean; currentInputSlots: ReadonlySet<number>; checkScope(): BayouQLDiagnostic | undefined }>> {
  const parsed = parseBayouQL(source);
  if (!parsed.ok) return parsed;
  const { namespace, body } = parsed.value;
  const pinned = namespace.kind === "id" || ("selector" in body ? body.selector.kind === "id" : body.inputs.some(input => input.selector.kind === "id"));
  const currentInputSlots = new Set("inputs" in body ? body.inputs.filter(input => input.version.value.mode === "current").map(input => input.slot) : []);
  try {
    // Explicit actions pass fresh discovery, independent of prior suggestions.
    const namespaces = await (discovery?.namespaces() ?? datasource.getNamespaces());
    let catalog: AppliedCodeCatalog | undefined;
    const result = await bindScopedBayouQL(parsed.value, {
      namespaces,
      priorCatalog,
      getDefinitions: async namespaceId => {
        const definitions = await (discovery?.definitions(namespaceId) ?? datasource.getQueryDefinitions(namespaceId));
        catalog = { namespaces, namespaceId, definitions };
        return definitions;
      },
      getDerivedVersions: (namespaceId, definitionId) => discovery?.derivedVersions(namespaceId, definitionId) ?? datasource.getDerivedVersions(namespaceId, definitionId),
      templating: { query: target => datasource.applyTemplateVariables(target) },
    });
    if (!result.ok) return result;
    if (!catalog) throw new Error("Could not validate the namespace catalog.");
    const { target, scoped } = result.value;
    const validatedScope = codeDraftTargetKey(scoped);
    // Binding checks selectors against the metadata it fetched. Check again at
    // the consumer's async boundary before trusting the scoped view it validated.
    const checkScope = (): BayouQLDiagnostic | undefined => {
      try {
        if (codeDraftTargetKey(datasource.applyTemplateVariables(target)) === validatedScope) return;
      } catch { /* A now-unresolvable selection also requires revalidation. */ }
      return { span: parsed.value.span, message: "Dashboard variables changed during validation. Try again." };
    };
    const changed = checkScope();
    return changed ? { ok: false, diagnostics: [changed] } : { ok: true, value: { target, catalog, pinned, currentInputSlots, checkScope } };
  } catch (cause) {
    return { ok: false, diagnostics: [{ span: namespace.span, message: cause instanceof Error ? cause.message : "Could not validate this query." }] };
  }
}
