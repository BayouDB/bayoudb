import { parseBayouQL, type BayouQLCatalog, type BayouQLDiagnostic, type BayouQLResult } from "./dsl";
import { bindScopedBayouQL } from "./dsl/bind";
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
  return {
    namespaces: () => namespaces(undefined), definitions,
    derivedVersions: (namespaceId: string, definitionId: string) => versions(`${namespaceId}/${definitionId}`),
  };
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
