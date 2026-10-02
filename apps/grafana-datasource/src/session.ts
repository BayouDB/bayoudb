import { isConfiguredTarget } from "./contract";
import { compatibleGranularity, defaultAggregations, selectedVersions, versionsAreCompatible } from "./metadata";
import type { BayouDefinitionMetadata, BayouNamespaceSummary, BayouQuery } from "./types";

/**
 * Browsing state for the metric catalog. A `Combobox` menu is only as wide as
 * its longest option *label* and ellipsizes each option's description on one
 * line, so a prose description is unreadable there however short the metadata
 * beside it is. The dropdown stays the fast path — it filters as you type — and
 * this drawer is the reading path, where a description has a full-width line of
 * its own.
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
  /** Label discovery failures, which are not worth blocking the form over. */
  error: string | null;
  editing: string | null;
  explorer: ExplorerState;
};

export type EditorSessionSources = {
  getNamespaces(): Promise<BayouNamespaceSummary[]>;
  getQueryDefinitions(namespaceId: string): Promise<BayouDefinitionMetadata[]>;
  getLabelValues(
    target: BayouQuery,
    label: string,
    valueType: "numeric" | "string",
    compatibleGranularitySeconds: number,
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
  error: null,
  editing: null,
  explorer: { open: false, search: "" },
};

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
  if (query.sourceKind === "inline_equation" && query.equation) {
    target.sourceKind = "inline_equation";
    target.equation = { expression: query.equation.expression, name: query.equation.name,
      inputs: query.equation.inputs.map(({ slot }) => ({ slot, aggregation: { kind: "sum" }, filters: [] })) };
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
    || query.equation !== undefined;
}


/**
 * The first definition of a catalog, as a whole target. A derived entry seeds
 * no functions: its published version owns them, and the API rejects a caller
 * that sends one.
 */
function seedTarget(query: BayouQuery, namespaceId: string, definitions: BayouDefinitionMetadata[]): BayouQuery | undefined {
  const first = definitions[0];
  if (!first) return undefined;
  const shared = { refId: query.refId, ...query.hide === undefined ? {} : { hide: query.hide }, namespaceId };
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
  private currentTarget: BayouQuery;
  /**
   * A namespace transition is atomic: no target naming the namespace just left
   * may replace it before Grafana echoes the commit.
   */
  private pendingNamespaceId: string | undefined;

  constructor(host: EditorSessionHost) {
    this.host = host;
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
    if (this.pendingNamespaceId !== undefined) {
      if (query.namespaceId !== this.pendingNamespaceId) return;
      this.pendingNamespaceId = undefined;
    }
    this.currentTarget = query;
  }

  /** Merge an editor change into the synchronous shadow before committing it. */
  patchTarget(changes: Partial<BayouQuery>, run = true): void {
    this.commit({ ...this.query(), ...changes }, run);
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

  /** Loads namespaces once, then settles the target against them. */
  async start(): Promise<void> {
    this.set({ namespaces: [], namespacesLoading: true, namespacesError: null, definitions: [], definitionsLoading: false, definitionsError: null });
    let namespaces: BayouNamespaceSummary[];
    try {
      namespaces = await this.host.datasource.getNamespaces();
    } catch (cause) {
      this.set({ namespacesLoading: false, namespacesError: reason(cause, "Could not discover BayouDB namespaces.") });
      return;
    }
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
      await this.loadCatalog(preferred.id, ++this.generation);
      return;
    }
    if (!namespaces.some(({ id }) => id === query.namespaceId)) {
      // The namespace is gone and the UUID stays. Rehoming the panel silently
      // would chart another namespace's data under the same title, so the
      // target is reset in place and issues nothing until the operator picks.
      if (carriesSource(query)) this.commit(clearedTarget(query, query.namespaceId), false);
      return;
    }
    await this.loadCatalog(query.namespaceId, ++this.generation);
  }

  retryNamespaces(): void {
    void this.start();
  }

  retryDefinitions(): void {
    const { namespaceId } = this.query();
    if (namespaceId === undefined) return;
    void this.loadCatalog(namespaceId, ++this.generation);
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
    this.set({ labelValues: new Map(), loadingLabels: new Set(), error: null, editing: null, explorer: { open: false, search: "" } });
    this.pendingNamespaceId = namespaceId;
    this.commit(clearedTarget(query, namespaceId), true);
    void this.loadCatalog(namespaceId, generation);
  }

  private async loadCatalog(namespaceId: string, generation: number): Promise<void> {
    this.set({ definitions: [], definitionsLoading: true, definitionsError: null });
    let definitions: BayouDefinitionMetadata[];
    try {
      definitions = await this.host.datasource.getQueryDefinitions(namespaceId);
    } catch (cause) {
      if (generation !== this.generation) return;
      this.set({ definitionsLoading: false, definitionsError: reason(cause, "Could not discover BayouDB definitions.") });
      return;
    }
    if (generation !== this.generation) return;
    this.set({ definitions, definitionsLoading: false, definitionsError: null });

    const query = this.query();
    if (query.namespaceId !== namespaceId || query.definitionId !== undefined || query.sourceKind === "inline_equation") return;
    // An empty namespace seeds nothing and stays unconfigured; it is a state to
    // read, not a failure to retry.
    const seeded = seedTarget(query, namespaceId, definitions);
    if (seeded) this.commit(seeded, true);
  }

  /** Choosing a definition or a version invalidates the values discovered under the old one. */
  clearSelectionState(): void {
    this.set({ labelValues: new Map(), editing: null });
  }

  setEditing(kind: string | null): void {
    this.set({ editing: kind });
  }

  setExplorer(changes: Partial<ExplorerState>): void {
    this.set({ explorer: { ...this.state.explorer, ...changes } });
  }

  loadLabelValues(label: string): void {
    const query = this.query();
    if (!isConfiguredTarget(query) || this.state.loadingLabels.has(label)) return;
    const definition = this.state.definitions.find((item) => item.definitionId === query.definitionId);
    if (!definition) return;
    // A derived source has no value type of its own; discovery runs the derived
    // query itself grouped by the one dimension, at its minimum granularity.
    const discovery = definition.kind === "derived_metric"
      ? { valueType: "numeric" as const, granularitySeconds: definition.minimumGranularitySeconds }
      : (() => {
        const versions = selectedVersions(definition, query.version ?? { mode: "current" });
        const metadata = versions[0];
        return metadata && versionsAreCompatible(versions)
          ? { valueType: metadata.valueType, granularitySeconds: compatibleGranularity(versions) }
          : undefined;
      })();
    if (!discovery) return;

    const generation = this.generation;
    this.set({ loadingLabels: new Set(this.state.loadingLabels).add(label) });
    const { from, to } = this.host.range();
    void this.host.datasource.getLabelValues(query, label, discovery.valueType, discovery.granularitySeconds, from, to)
      .then((values) => {
        // Values discovered in the namespace the operator left behind describe
        // labels the current namespace may not even declare.
        if (generation !== this.generation) return;
        this.set({
          labelValues: new Map(this.state.labelValues).set(label, values),
          error: null,
          loadingLabels: this.without(label),
        });
      })
      .catch((cause: unknown) => {
        if (generation !== this.generation) return;
        this.set({ error: reason(cause, `Could not discover values for ${label}.`), loadingLabels: this.without(label) });
      });
  }

  private without(label: string): Set<string> {
    const next = new Set(this.state.loadingLabels);
    next.delete(label);
    return next;
  }
}
