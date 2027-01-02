import { parseOffsetDuration } from "../../web/lib/query/offset";
import { canonicalSelectorId, hasTemplate } from "./templating";
import { isConfiguredTarget } from "./contract";
import { defaultAggregations, selectedVersions, versionsAreCompatible } from "./metadata";
import type { BayouDefinitionMetadata, BayouNamespaceSummary, BayouQuery } from "./types";

/**
 * Browsing state for the metric catalog. A `Combobox` menu is only as wide as
 * its longest option *label* and ellipsizes each option's description on one
 * line, so a prose description is unreadable there however short the metadata
 * beside it is. The dropdown stays the fast path — it filters as you type — and
 * this drawer is the reading path, with a full-width description preview and
 * the full text available on hover or focus.
 */
export type ExplorerState = { open: boolean; search: string };

/**
 * Everything the query editor discovers or browses, in one place. Namespace and
 * definition discovery each carry their own loading and error state because
 * they fail independently: a reachable credential with no readable namespace is
 * a different problem from a namespace whose catalog request failed, and only
 * the second one is worth retrying on its own.
 */
export type EditorSessionState = {
  namespaces: BayouNamespaceSummary[];
  namespacesLoading: boolean;
  namespacesError: string | null;
  definitions: BayouDefinitionMetadata[];
  definitionsLoading: boolean;
  definitionsError: string | null;
  labelValues: Map<string, string[]>;
  loadingLabels: Set<string>;
  labelErrors: Map<string, string>;
  editingFunctionIndex: number | null;
  explorer: ExplorerState;
};

export type EditorSessionSources = {
  resolveTemplate?(value: string): string;
  applyTemplateVariables?(target: BayouQuery): BayouQuery;
  getNamespaces(): Promise<BayouNamespaceSummary[]>;
  getQueryDefinitions(namespaceId: string): Promise<BayouDefinitionMetadata[]>;
  getLabelValues(
    target: BayouQuery,
    label: string,
    valueType: "numeric" | "string",
    from: Date,
    to: Date,
  ): Promise<string[]>;
};

export type EditorSessionHost = {
  datasource: EditorSessionSources;
  /** The target as the panel holds it right now, never a captured copy. */
  query(): BayouQuery;
  range(): { from: Date; to: Date };
  /** `run` is false for a commit that cannot produce a request worth issuing. */
  commit(next: BayouQuery, run: boolean): void;
  changed(state: EditorSessionState): void;
};

export const INITIAL_SESSION_STATE: EditorSessionState = {
  namespaces: [],
  namespacesLoading: true,
  namespacesError: null,
  definitions: [],
  definitionsLoading: false,
  definitionsError: null,
  labelValues: new Map(),
  loadingLabels: new Set(),
  labelErrors: new Map(),
  editingFunctionIndex: null,
  explorer: { open: false, search: "" },
};

/** Discover an equation input through the same bounded metric query as the catalog. */
function labelDiscoveryTarget(query: BayouQuery, slot?: number): BayouQuery | undefined {
  if (slot === undefined) return ["inline_equation", "analysis"].includes(query.sourceKind ?? "") ? undefined : query;
  const input = (query.sourceKind === "analysis" ? query.analysis : query.equation)?.inputs.find((item) => item.slot === slot);
  if (!input?.definitionId || !input.version) return undefined;
  return { refId: query.refId, namespaceId: query.namespaceId, sourceKind: "metric",
    ...(input.offsetSeconds === undefined ? {} : { offsetSeconds: input.offsetSeconds }),
    definitionId: input.definitionId, version: { mode: "number", number: input.version }, filters: input.filters };
}

/** A label shared by two inputs can still have entirely different values. */
export function labelDiscoveryKey(query: BayouQuery, label: string, slot?: number): string {
  const target = labelDiscoveryTarget(query, slot);
  return JSON.stringify([target?.namespaceId, target?.sourceKind ?? "metric", target?.definitionId,
    target?.version ?? { mode: "current" }, query.offsetSeconds, target?.offsetSeconds, label,
    (target?.filters ?? []).filter((filter) => filter.label !== label && filter.values.length > 0)]);
}

function labelRequests(query: BayouQuery): Array<{ label: string; slot?: number }> {
  return query.sourceKind === "inline_equation" || query.sourceKind === "analysis"
    ? ((query.sourceKind === "analysis" ? query.analysis : query.equation)?.inputs ?? []).flatMap((input) => input.filters.map(({ label }) => ({ label, slot: input.slot })))
    : (query.filters ?? []).map(({ label }) => ({ label }));
}

/**
 * Clear source-owned fields without dropping Grafana's untyped datasource
 * binding, which remains on Explore targets at runtime.
 */
function clearedTarget(query: BayouQuery, namespaceId: string): BayouQuery {
  const target = { ...query, namespaceId };
  delete target.definitionId;
  delete target.sourceKind;
  delete target.version;
  delete target.bucketSeconds;
  delete target.aggregations;
  delete target.groupBy;
  delete target.filters;
  delete target.equation;
  delete target.analysis;
  if (query.sourceKind === "analysis" && query.analysis) {
    target.sourceKind = "analysis";
    target.analysis = { operation: query.analysis.operation, name: query.analysis.name,
      inputs: query.analysis.inputs.map(({ slot, aggregation }) => ({ slot, aggregation, filters: [], groupBy: [] })) };
  }
  if (query.sourceKind === "inline_equation" && query.equation) {
    target.sourceKind = "inline_equation";
    target.equation = { expression: query.equation.expression, name: query.equation.name,
      inputs: query.equation.inputs.map(({ slot }) => ({ slot, aggregation: { kind: "sum" }, filters: [], groupBy: [] })) };
  }
  return target;
}

/** Whether a target still carries anything the namespace it names cannot own. */
function carriesSource(query: BayouQuery): boolean {
  return query.definitionId !== undefined
    || query.sourceKind !== undefined
    || query.version !== undefined
    || query.bucketSeconds !== undefined
    || query.aggregations !== undefined
    || query.groupBy !== undefined
    || query.filters !== undefined
    || query.equation !== undefined || query.analysis !== undefined;
}


/**
 * The first definition of a catalog, as a whole target. A derived entry seeds
 * no functions: its published version owns them, and the API rejects a caller
 * that sends one.
 */
function seedTarget(query: BayouQuery, namespaceId: string, definitions: BayouDefinitionMetadata[]): BayouQuery | undefined {
  const first = definitions[0];
  if (!first) return undefined;
  const shared = clearedTarget(query, namespaceId);
  // Seeding clears the projection; ranking cannot apply without it.
  delete shared.ranking;
  if (first.kind === "derived_metric") {
    return { ...shared, definitionId: first.definitionId, sourceKind: "derived_metric", version: { mode: "current" }, filters: [] };
  }
  const current = first.versions.find((item) => item.version === first.currentVersion);
  if (!current) return undefined;
  return {
    ...shared,
    definitionId: first.definitionId,
    sourceKind: "metric",
    version: { mode: "current" },
    aggregations: defaultAggregations(current.valueType),
    filters: [],
  };
}

const CATALOG_TARGET_FIELDS = ["definitionId", "version", "aggregations", "groupBy", "filters", "bucketSeconds"] as const;

/** Fields owned by the incoming source, not the Grafana target or other Builder modes. */
function codeTargetFields(target: BayouQuery): ReadonlyArray<keyof BayouQuery> {
  const shared = ["namespaceId", "sourceKind", "timeMode"] as const;
  if (target.sourceKind === "analysis") return [...shared, "analysis"];
  const chart = [...shared, "offsetSeconds", "sampling"] as const;
  if (target.sourceKind === "inline_equation") return [...chart, "equation", "ranking"];
  return [...chart, ...CATALOG_TARGET_FIELDS, ...(target.sourceKind === "derived_metric" ? ["ranking"] as const : [])];
}

export function codeDraftTargetKey(target: BayouQuery): string {
  // Grafana may rebuild objects with a different field order when acknowledging a change.
  return JSON.stringify(target, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);
}

export type AppliedCodeCatalog = {
  namespaceId: string;
  namespaces: BayouNamespaceSummary[];
  definitions: BayouDefinitionMetadata[];
};

function reason(cause: unknown, fallback: string): string {
  return cause instanceof Error ? cause.message : fallback;
}

/**
 * The query editor's discovery lifecycle, kept out of React so the states that
 * actually break panels — a saved namespace that no longer exists, a catalog
 * for namespace A landing after the operator moved to B — are reachable without
 * rendering anything.
 *
 * Every request is stamped with a generation. A namespace change bumps it, so a
 * slower response from the namespace left behind is dropped rather than allowed
 * to seed a definition the current namespace does not own.
 */
export class EditorSession {
  private readonly host: EditorSessionHost;
  private state: EditorSessionState = INITIAL_SESSION_STATE;
  private generation = 0;
  private labelGeneration = 0;
  private labelContext = "";
  private currentTarget: BayouQuery;
  /**
   * A namespace transition is atomic: no target naming the namespace just left
   * may replace it before Grafana echoes the commit.
   */
  private pendingNamespaceId: string | undefined;
  private pendingCodeEcho: { stale: string; applied: string } | undefined;
  private datasource: EditorSessionSources;
  private catalogScope: string | undefined;
  private catalogCanSeed = true;

  constructor(host: EditorSessionHost) {
    this.host = host;
    this.datasource = host.datasource;
    this.currentTarget = host.query();
  }

  /** The target this session has most recently observed or committed. */
  query(): BayouQuery {
    return this.currentTarget;
  }

  /**
   * Grafana may render stale query props after `onChange`. During a namespace
   * transition, only an echoed target for the selected namespace may win.
   * Comparing serialized objects is incorrect because Grafana may reorder or
   * normalize their fields while retaining the stale namespace.
   */
  synchronizeQuery(query: BayouQuery): void {
    if (this.datasource !== this.host.datasource) {
      this.datasource = this.host.datasource;
      this.pendingCodeEcho = undefined;
      this.pendingNamespaceId = undefined;
      ++this.generation;
      ++this.labelGeneration;
    }
    if (this.pendingCodeEcho) {
      const key = codeDraftTargetKey(query);
      if (key === this.pendingCodeEcho.stale && key !== this.pendingCodeEcho.applied) return;
      this.pendingCodeEcho = undefined;
    }
    if (this.pendingNamespaceId !== undefined) {
      if (query.refId === this.currentTarget.refId && query.namespaceId !== this.pendingNamespaceId) return;
      this.pendingNamespaceId = undefined;
    }
    this.currentTarget = query;
  }

  /** Merge an editor change into the synchronous shadow before committing it. */
  patchTarget(changes: Partial<BayouQuery>, run = true): void {
    const next = { ...this.query(), ...changes };
    if (this.pendingCodeEcho) this.awaitCodeEcho(next);
    this.commit(next, run);
  }

  private awaitCodeEcho(next: BayouQuery): void {
    this.pendingCodeEcho = { stale: this.pendingCodeEcho?.stale ?? codeDraftTargetKey(this.query()), applied: codeDraftTargetKey(next) };
  }

  /** A validated Code target replaces its active fields only on the target it was authored against. */
  applyCodeTarget(compiled: BayouQuery, catalog: AppliedCodeCatalog, originKey: string, datasource: EditorSessionSources): BayouQuery | undefined {
    if (this.host.datasource !== datasource || codeDraftTargetKey(this.query()) !== originKey) return;
    const next = { ...this.query() };
    // Preserve untyped Grafana fields and other Builder drafts, but do not keep
    // an active option just because Code omitted it (e.g. Auto vs old rollup).
    const replace = <K extends keyof BayouQuery>(field: K) => {
      if (compiled[field] === undefined) delete next[field];
      else next[field] = compiled[field];
    };
    for (const field of codeTargetFields(compiled)) replace(field);
    ++this.generation;
    ++this.labelGeneration;
    this.labelContext = "";
    this.pendingNamespaceId = undefined;
    this.awaitCodeEcho(next);
    this.catalogScope = catalog.namespaceId;
    this.catalogCanSeed = false;
    this.currentTarget = next;
    this.set({ namespaces: catalog.namespaces, namespacesLoading: false, namespacesError: null,
      definitions: catalog.definitions, definitionsLoading: false, definitionsError: null, explorer: { open: false, search: "" },
      labelValues: new Map(), loadingLabels: new Set(), labelErrors: new Map(), editingFunctionIndex: null });
    this.host.commit(next, true);
    return next;
  }

  /** Refresh when a template resolves to a different namespace, without modifying the saved draft. */
  refreshScope(): void {
    const { namespaceId } = this.query();
    if (namespaceId === undefined || this.state.namespacesLoading) return;
    const scope = canonicalSelectorId(this.resolved(namespaceId));
    if (this.catalogScope === scope) return;
    const generation = ++this.generation;
    this.catalogScope = scope;
    this.clearSelectionState();
    void this.refreshScopeCatalog(namespaceId, scope, generation, false);
  }

  private async refreshScopeCatalog(namespaceId: string, scope: string, generation: number, seed: boolean): Promise<void> {
    this.catalogCanSeed = seed;
    if (!this.state.namespaces.some(({ id }) => id === scope)) {
      this.set({ definitions: [], definitionsLoading: true, definitionsError: null });
      let namespaces: BayouNamespaceSummary[];
      try {
        namespaces = await this.host.datasource.getNamespaces();
      } catch (cause) {
        if (generation !== this.generation) return;
        this.set({ definitionsLoading: false, definitionsError: reason(cause, "Could not discover BayouDB namespaces.") });
        return;
      }
      if (generation !== this.generation) return;
      this.set({ namespaces, namespacesError: null });
      if (!namespaces.some(({ id }) => id === scope)) {
        this.set({ definitionsLoading: false });
        return;
      }
    }
    await this.loadCatalog(namespaceId, generation, seed, scope);
  }

  snapshot(): EditorSessionState {
    return this.state;
  }

  private set(changes: Partial<EditorSessionState>): void {
    this.state = { ...this.state, ...changes };
    this.host.changed(this.state);
  }

  private commit(next: BayouQuery, run: boolean): void {
    this.currentTarget = next;
    this.host.commit(next, run);
  }

  private resolved(value: string): string {
    try { return this.host.datasource.resolveTemplate?.(value) ?? value; } catch { return value; }
  }

  /** Loads namespaces once, then settles the target against them. */
  async start(): Promise<void> {
    const generation = ++this.generation;
    this.catalogScope = undefined;
    this.catalogCanSeed = true;
    const initialNamespaceId = this.query().namespaceId;
    const initialScope = initialNamespaceId === undefined ? undefined : canonicalSelectorId(this.resolved(initialNamespaceId));
    this.clearSelectionState();
    this.set({ namespaces: [], namespacesLoading: true, namespacesError: null, definitions: [], definitionsLoading: false, definitionsError: null });
    let namespaces: BayouNamespaceSummary[];
    try {
      namespaces = await this.host.datasource.getNamespaces();
    } catch (cause) {
      if (generation !== this.generation) return;
      this.set({ namespacesLoading: false, namespacesError: reason(cause, "Could not discover BayouDB namespaces.") });
      return;
    }
    if (generation !== this.generation) return;
    this.set({ namespaces, namespacesLoading: false, namespacesError: null });

    const query = this.query();
    if (query.namespaceId === undefined) {
      // A target that already names a definition but no namespace cannot be
      // repaired by inference: which namespace owns that UUID is exactly the
      // question being asked, so the editor asks the operator instead.
      if (query.definitionId !== undefined) return;
      const preferred = namespaces.find(({ isDefault }) => isDefault) ?? namespaces[0];
      if (!preferred) return;
      this.commit({ ...query, namespaceId: preferred.id }, false);
      await this.loadCatalog(preferred.id, generation);
      return;
    }
    const scope = canonicalSelectorId(this.resolved(query.namespaceId));
    if (!namespaces.some(({ id }) => id === scope)) {
      if (hasTemplate(query.namespaceId) && scope !== initialScope) {
        this.refreshScope();
        return;
      }
      this.catalogScope = scope;
      // The namespace is gone and the UUID stays. Rehoming the panel silently
      // would chart another namespace's data under the same title, so the
      // target is reset in place and issues nothing until the operator picks.
      if (!hasTemplate(query.namespaceId) && carriesSource(query)) this.commit(clearedTarget(query, query.namespaceId), false);
      return;
    }
    await this.loadCatalog(query.namespaceId, generation);
  }

  retryNamespaces(): void {
    void this.start();
  }

  retryDefinitions(): void {
    const { namespaceId } = this.query();
    if (namespaceId === undefined) return;
    const generation = ++this.generation;
    if (hasTemplate(namespaceId)) {
      const scope = canonicalSelectorId(this.resolved(namespaceId));
      this.catalogScope = scope;
      void this.refreshScopeCatalog(namespaceId, scope, generation, this.catalogCanSeed);
    } else {
      void this.loadCatalog(namespaceId, generation, this.catalogCanSeed);
    }
  }

  /**
   * A deliberate namespace change. The cleared target is committed and run
   * before the new catalog is even requested, so the panel stops charting the
   * namespace it just left rather than holding its frames until a seed arrives.
   */
  selectNamespace(namespaceId: string): void {
    const query = this.query();
    if (query.namespaceId === namespaceId) return;
    const generation = ++this.generation;
    this.clearSelectionState();
    this.set({ explorer: { open: false, search: "" } });
    this.pendingCodeEcho = undefined;
    this.pendingNamespaceId = namespaceId;
    this.commit(hasTemplate(namespaceId) ? { ...query, namespaceId } : clearedTarget(query, namespaceId), true);
    if (hasTemplate(namespaceId)) {
      const scope = canonicalSelectorId(this.resolved(namespaceId));
      this.catalogScope = scope;
      void this.refreshScopeCatalog(namespaceId, scope, generation, true);
    } else {
      void this.loadCatalog(namespaceId, generation);
    }
  }

  private async loadCatalog(namespaceId: string, generation: number, seed = true, scope = canonicalSelectorId(this.resolved(namespaceId))): Promise<void> {
    this.catalogScope = scope;
    this.catalogCanSeed = seed;
    this.set({ definitions: [], definitionsLoading: true, definitionsError: null });
    let definitions: BayouDefinitionMetadata[];
    try {
      definitions = await this.host.datasource.getQueryDefinitions(scope);
    } catch (cause) {
      if (generation !== this.generation) return;
      this.set({ definitionsLoading: false, definitionsError: reason(cause, "Could not discover BayouDB definitions.") });
      return;
    }
    if (generation !== this.generation) return;
    this.set({ definitions, definitionsLoading: false, definitionsError: null });

    const query = this.query();
    if (!seed || query.namespaceId !== namespaceId || query.definitionId !== undefined || query.sourceKind === "inline_equation" || query.sourceKind === "analysis") return;
    // An empty namespace seeds nothing and stays unconfigured; it is a state to
    // read, not a failure to retry.
    const seeded = seedTarget(query, namespaceId, definitions);
    if (seeded) this.commit(seeded, true);
  }

  /** Choosing a definition or a version invalidates the values discovered under the old one. */
  clearSelectionState(): void {
    ++this.labelGeneration;
    this.labelContext = "";
    this.set({ labelValues: new Map(), loadingLabels: new Set(), labelErrors: new Map(), editingFunctionIndex: null });
  }

  setEditingFunctionIndex(index: number | null): void {
    this.set({ editingFunctionIndex: index });
  }

  setExplorer(changes: Partial<ExplorerState>): void {
    this.set({ explorer: { ...this.state.explorer, ...changes } });
  }

  /** Restored rows load immediately; changing source, filters, or time invalidates discovery. */
  refreshLabelValues(): void {
    const query = this.query();
    const requests = labelRequests(query);
    const { from, to } = this.host.range();
    const keys = [...new Set(requests.map(({ label, slot }) => labelDiscoveryKey(query, label, slot)))].sort();
    let resolved = query;
    try { resolved = this.host.datasource.applyTemplateVariables?.(query) ?? query; } catch { /* Discovery reports the failure. */ }
    const context = JSON.stringify([this.generation, from.getTime(), to.getTime(), keys, requests.map(({ label, slot }) => labelDiscoveryKey(resolved, this.resolved(label), slot))]);
    if (context !== this.labelContext) {
      ++this.labelGeneration;
      this.labelContext = context;
      this.set({ labelValues: new Map(), loadingLabels: new Set(), labelErrors: new Map() });
    }
    for (const { label, slot } of requests) {
      const key = labelDiscoveryKey(query, label, slot);
      if (!this.state.labelValues.has(key) && !this.state.labelErrors.has(key)) this.loadLabelValues(label, slot);
    }
  }

  loadLabelValues(label: string, slot?: number): void {
    const query = labelDiscoveryTarget(this.query(), slot);
    const key = labelDiscoveryKey(this.query(), label, slot);
    if (!query || !isConfiguredTarget(query) || this.state.loadingLabels.has(key)) return;
    const definition = this.state.definitions.find((item) => item.definitionId === canonicalSelectorId(this.resolved(query.definitionId ?? "")));
    if (!definition) return;
    // A derived source has no value type of its own; discovery runs the derived
    // query itself grouped by the one dimension over the entire range.
    const discovery = definition.kind === "derived_metric"
      ? { valueType: "numeric" as const }
      : (() => {
        const versions = selectedVersions(definition, query.version ?? { mode: "current" });
        const metadata = versions[0];
        return metadata && versionsAreCompatible(versions)
          ? { valueType: metadata.valueType }
          : undefined;
      })();
    if (!discovery) return;

    const generation = this.generation;
    const labelGeneration = this.labelGeneration;
    const labelErrors = new Map(this.state.labelErrors);
    labelErrors.delete(key);
    this.set({ loadingLabels: new Set(this.state.loadingLabels).add(key), labelErrors });
    const { from, to } = this.host.range();
    const discover = () => {
      try {
        if (slot !== undefined) {
          const resolveOffset = (value: number | string | undefined) => parseOffsetDuration(typeof value === "string" ? this.resolved(value) : value) ?? 0;
          const offsetSeconds = (this.query().sourceKind === "analysis" ? 0 : resolveOffset(this.query().offsetSeconds)) + resolveOffset(query.offsetSeconds);
          if (offsetSeconds) query.offsetSeconds = offsetSeconds;
        }
        return this.host.datasource.getLabelValues(query, label, discovery.valueType, from, to);
      } catch (cause) { return Promise.reject(cause); }
    };
    void discover()
      .then((values) => {
        // Values discovered in the namespace the operator left behind describe
        // labels the current namespace may not even declare.
        if (generation !== this.generation || labelGeneration !== this.labelGeneration) return;
        this.set({
          labelValues: new Map(this.state.labelValues).set(key, values),
          loadingLabels: this.without(key),
        });
      })
      .catch((cause: unknown) => {
        if (generation !== this.generation || labelGeneration !== this.labelGeneration) return;
        const error = reason(cause, `Could not discover values for ${label}.`);
        this.set({ labelErrors: new Map(this.state.labelErrors).set(key, error), loadingLabels: this.without(key) });
      });
  }

  private without(label: string): Set<string> {
    const next = new Set(this.state.loadingLabels);
    next.delete(label);
    return next;
  }
}
