import { parseOffsetDuration } from "../../web/lib/query/offset";
import { canonicalSelectorId, hasTemplate, isSelectorUuid } from "./templating";
import { isConfiguredTarget } from "./contract";
import { defaultAggregations, durationFits, selectedVersions, versionsAreCompatible } from "./metadata";
import type { LabelDiscoveryTarget } from "./datasource";
import type { BayouDefinitionMetadata, BayouNamespaceSummary, BayouQuery, BayouTimeMode } from "./types";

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
  namespaceSelectionError: string | null;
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
    target: LabelDiscoveryTarget,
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
  namespaceSelectionError: null,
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
function labelDiscoveryTarget(query: BayouQuery, slot?: number, discovery?: CatalogLabelDiscovery): LabelDiscoveryTarget | undefined {
  if (slot === undefined) {
    if (query.sourceKind === "inline_equation" || query.sourceKind === "analysis") return undefined;
    // Use the version that supplied the labels or dimensions, even if the chart follows current.
    return discovery ? { ...query, version: { mode: "number", number: discovery.version }, discoveryTimeMode: discovery.timeMode } : query;
  }
  const input = (query.sourceKind === "analysis" ? query.analysis : query.equation)?.inputs.find((item) => item.slot === slot);
  if (!input?.definitionId || !input.version) return undefined;
  return { refId: query.refId, namespaceId: query.namespaceId, sourceKind: "metric",
    ...(input.offsetSeconds === undefined ? {} : { offsetSeconds: input.offsetSeconds }),
    definitionId: input.definitionId, version: { mode: "number", number: input.version }, filters: input.filters };
}

/** The selected published version can change even while the chart follows current. */
export type CatalogLabelDiscovery = { version: number; timeMode?: BayouTimeMode };

/** A label shared by two inputs can still have entirely different values. */
export function labelDiscoveryKey(query: BayouQuery, label: string, slot?: number, discovery?: CatalogLabelDiscovery): string {
  const target = labelDiscoveryTarget(query, slot, discovery);
  return JSON.stringify([target?.namespaceId, target?.sourceKind ?? "metric", target?.definitionId,
    target?.version ?? { mode: "current" }, target?.discoveryTimeMode,
    query.offsetSeconds, target?.offsetSeconds, label,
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
  delete target.catalogSourceKind;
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

/**
 * The first definition of a catalog, as a whole target. A derived entry seeds
 * no functions: its published version owns them, and the API rejects a caller
 * that sends one.
 */
function seedTarget(query: BayouQuery, namespaceId: string, first: BayouDefinitionMetadata): { target: BayouQuery; granularity: number } | undefined {
  const shared = clearedTarget(query, namespaceId);
  // Seeding clears the projection; ranking cannot apply without it.
  delete shared.ranking;
  if (first.kind === "derived_metric") {
    return { granularity: first.minimumGranularitySeconds, target: { ...shared, definitionId: first.definitionId,
      sourceKind: "derived_metric", version: { mode: "current" }, filters: [],
      ...(first.analysis ? { sampling: "off", timeMode: first.analysis.timeMode ?? shared.timeMode } : {}) } };
  }
  const current = first.versions.find((item) => item.version === first.currentVersion);
  if (!current) return undefined;
  return { granularity: current.granularitySeconds, target: {
    ...shared,
    definitionId: first.definitionId,
    sourceKind: "metric",
    version: { mode: "current" },
    aggregations: defaultAggregations(current.valueType),
    filters: [],
  } };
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

/** Compare authored fields, not Grafana's delivery metadata, field order or implicit defaults. */
export function codeDraftTargetKey(query: BayouQuery): string {
  // Keep unfinished filters and inactive Builder drafts: an external edit to
  // either is still a replacement, even if it would issue the same request.
  return JSON.stringify({
    refId: query.refId,
    hide: query.hide ?? false,
    namespaceId: query.namespaceId,
    sourceKind: query.sourceKind ?? "metric",
    catalogSourceKind: query.catalogSourceKind,
    definitionId: query.definitionId,
    version: query.version ?? { mode: "current" },
    timeMode: query.timeMode ?? "series",
    sampling: query.sampling ?? "auto",
    offsetSeconds: query.offsetSeconds,
    bucketSeconds: query.bucketSeconds,
    aggregations: (query.aggregations ?? []).map(fn => ({ ...fn, groupBy: fn.groupBy ?? [] })),
    groupBy: query.groupBy ?? [],
    filters: query.filters ?? [],
    ranking: query.ranking,
    equation: query.equation,
    analysis: query.analysis,
  }, (_key, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);
}

function isEmptyCatalogTarget(query: BayouQuery): boolean {
  const { refId, hide, namespaceId } = query;
  return codeDraftTargetKey(query) === codeDraftTargetKey({ refId, hide, namespaceId });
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
  private namespaceVisibilityRequest = 0;
  private labelGeneration = 0;
  private labelContext = "";
  private deliveredTarget: BayouQuery;
  // Only an unacknowledged local edit owns a target over the host prop.
  private pendingEdit: {
    target: BayouQuery;
    base: string;
    commits: string[];
    // Exact commits map to a key index; -1 marks the base and stale normalized props.
    targetIndices: WeakMap<BayouQuery, number>;
    nextIndex: number;
  } | undefined;
  private datasource: EditorSessionSources;
  private catalogScope: string | undefined;
  private catalogDiscoveryMode: "builder" | "metadata-only" = "builder";
  // Discovery may outlive its initiating target. Keep metadata, but do not
  // carry permission to seed across a target replacement or resolved scope change.
  private catalogSeed: { key: string; scope: string | undefined } | undefined;

  constructor(host: EditorSessionHost) {
    this.host = host;
    this.datasource = host.datasource;
    this.deliveredTarget = host.query();
  }

  /** The host target, overlaid only while a local edit is pending. */
  query(): BayouQuery {
    return this.pendingEdit?.target ?? this.deliveredTarget;
  }

  /** Ignore superseded local targets, not unrelated replacements from Grafana. */
  synchronizeQuery(query: BayouQuery): void {
    if (this.datasource !== this.host.datasource) {
      this.datasource = this.host.datasource;
      this.pendingEdit = undefined;
      this.invalidateCatalog();
    } else if (query === this.deliveredTarget && query !== this.pendingEdit?.target) {
      // A rerender is not a host acknowledgement, even if a local edit has
      // returned to the same authored fields as the last delivered prop.
      return;
    }
    const previous = this.query();
    this.deliveredTarget = query;
    const key = codeDraftTargetKey(query);
    const edit = this.pendingEdit;
    if (edit && query !== edit.target) {
      // Exact superseded targets can show progress but cannot acknowledge a
      // later commit with the same fields. Only unfamiliar objects need a key match.
      const knownIndex = edit.targetIndices.get(query);
      if (knownIndex !== undefined) {
        if (knownIndex < edit.commits.length - 1) edit.nextIndex = Math.max(edit.nextIndex, knownIndex + 1);
        return;
      }
      const index = edit.commits.indexOf(key, edit.nextIndex);
      const intermediate = index !== -1 && index < edit.commits.length - 1;
      // Copies of the last observed commit are stale, as are copies of the base
      // until progress toward a commit returning to the base has been observed.
      const duplicateOrBase = key === edit.commits[edit.nextIndex - 1] || (key === edit.base && (edit.nextIndex === 0 || index === -1));
      if (duplicateOrBase || intermediate || (index === -1 && edit.commits.includes(key))) {
        if (!duplicateOrBase && intermediate) edit.nextIndex = index + 1;
        edit.targetIndices.set(query, -1);
        return;
      }
    }
    this.pendingEdit = undefined;
    if (this.catalogScope !== undefined && (query.refId !== previous.refId
      || query.namespaceId !== previous.namespaceId)) this.invalidateCatalog();
    this.revokeSeedIfTargetChanged(key);
  }

  private invalidateCatalog(): void {
    ++this.generation;
    ++this.labelGeneration;
    this.catalogScope = undefined;
    this.catalogSeed = undefined;
  }

  private revokeSeedIfTargetChanged(key: string): void {
    if (this.catalogSeed?.key !== key) this.catalogSeed = undefined;
  }

  /** Merge an editor change into the synchronous shadow before committing it. */
  patchTarget(changes: Partial<BayouQuery>, run = true): void {
    this.commit({ ...this.query(), ...changes }, run);
  }

  private recordCommit(next: BayouQuery): void {
    const key = codeDraftTargetKey(next);
    const base = this.pendingEdit?.base ?? codeDraftTargetKey(this.deliveredTarget);
    // A run with no authored change does not need to shadow the host target.
    if (!this.pendingEdit && key === base) return;
    const edit = this.pendingEdit ??= { target: next, base, commits: [], targetIndices: new WeakMap([[this.deliveredTarget, -1]]), nextIndex: 0 };
    edit.target = next;
    // Adjacent commits share a key but retain their own object identities.
    if (edit.commits.at(-1) !== key) edit.commits.push(key);
    edit.targetIndices.set(next, edit.commits.length - 1);
    this.revokeSeedIfTargetChanged(key);
  }

  /** A validated Code target replaces its active fields only on the target it was authored against. */
  applyCodeTarget(compiled: BayouQuery, catalog: AppliedCodeCatalog, originKey: string, datasource: EditorSessionSources): BayouQuery | undefined {
    if (this.host.datasource !== datasource || codeDraftTargetKey(this.query()) !== originKey) return;
    const previous = this.query();
    const next = { ...previous };
    if (compiled.sourceKind === "inline_equation" || compiled.sourceKind === "analysis") {
      if (previous.sourceKind !== "inline_equation" && previous.sourceKind !== "analysis") {
        next.catalogSourceKind = previous.sourceKind ?? "metric";
      }
    } else {
      delete next.catalogSourceKind;
    }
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
    this.catalogScope = catalog.namespaceId;
    this.catalogSeed = undefined;
    this.recordCommit(next);
    this.set({ namespaces: catalog.namespaces, namespacesLoading: false, namespacesError: null, namespaceSelectionError: null,
      definitions: catalog.definitions, definitionsLoading: false, definitionsError: null, explorer: { open: false, search: "" },
      labelValues: new Map(), loadingLabels: new Set(), labelErrors: new Map(), editingFunctionIndex: null });
    this.host.commit(next, true);
    return next;
  }

  /** Refresh when a template resolves to a different namespace, without modifying the saved draft. */
  async refreshScope(): Promise<void> {
    const { namespaceId } = this.query();
    if (this.state.namespacesLoading) return;
    if (namespaceId === undefined) {
      if (this.state.definitions.length || this.state.definitionsLoading || this.state.definitionsError) {
        this.clearSelectionState();
        this.set({ definitions: [], definitionsLoading: false, definitionsError: null });
      }
      return;
    }
    const scope = canonicalSelectorId(this.resolved(namespaceId));
    if (this.catalogScope === scope) return;
    const generation = ++this.generation;
    this.catalogScope = scope;
    this.catalogSeed = undefined;
    this.clearSelectionState();
    await this.refreshScopeCatalog(scope, generation);
  }

  private async refreshScopeCatalog(scope: string, generation: number): Promise<void> {
    if (!this.state.namespaces.some(({ id }) => id === scope)) {
      this.set({ namespacesLoading: false, definitions: [], definitionsLoading: true, definitionsError: null });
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
    await this.loadCatalog(scope, generation);
  }

  snapshot(): EditorSessionState {
    return this.state;
  }

  private set(changes: Partial<EditorSessionState>): void {
    this.state = { ...this.state, ...changes };
    this.host.changed(this.state);
  }

  private commit(next: BayouQuery, run: boolean, seedScope?: string): void {
    this.recordCommit(next);
    if (this.catalogDiscoveryMode === "builder" && seedScope !== undefined) {
      this.catalogSeed = { key: codeDraftTargetKey(next), scope: seedScope };
    }
    this.host.commit(next, run);
  }

  private resolved(value: string): string {
    try { return this.host.datasource.resolveTemplate?.(value) ?? value; } catch { return value; }
  }

  /** Only a new, empty target can be seeded by initial discovery. */
  start(): Promise<void> {
    const query = this.query();
    this.catalogSeed = this.catalogDiscoveryMode === "builder" && isEmptyCatalogTarget(query)
      ? { key: codeDraftTargetKey(query), scope: query.namespaceId === undefined ? undefined : canonicalSelectorId(this.resolved(query.namespaceId)) }
      : undefined;
    return this.discoverNamespaces();
  }

  /** Drop pending discovery and its permission to seed when the editor stops. */
  stop(): void {
    this.invalidateCatalog();
  }

  private async discoverNamespaces(): Promise<void> {
    const generation = ++this.generation;
    this.catalogScope = undefined;
    const origin = this.query();
    const originKey = codeDraftTargetKey(origin);
    const initialScope = origin.namespaceId === undefined ? undefined : canonicalSelectorId(this.resolved(origin.namespaceId));
    this.clearSelectionState();
    this.set({ namespaces: [], namespacesLoading: true, namespacesError: null, namespaceSelectionError: null,
      definitions: [], definitionsLoading: false, definitionsError: null });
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
    if (codeDraftTargetKey(query) !== originKey) {
      await this.refreshScope();
      return;
    }
    if (query.namespaceId === undefined) {
      // An authored draft with no namespace cannot be repaired by inference.
      if (!this.catalogSeed) return;
      const preferred = namespaces.find(({ isDefault }) => isDefault) ?? namespaces[0];
      if (!preferred) return;
      this.commit({ ...query, namespaceId: preferred.id }, false, preferred.id);
      if (generation === this.generation) await this.loadCatalog(preferred.id, generation);
      return;
    }
    const scope = canonicalSelectorId(this.resolved(query.namespaceId));
    if (hasTemplate(query.namespaceId) && scope !== initialScope) {
      await this.refreshScope();
      return;
    }
    if (!namespaces.some(({ id }) => id === scope)) {
      this.catalogScope = scope;
      return;
    }
    await this.loadCatalog(scope, generation);
  }

  /** While Code owns the draft, discovery can publish metadata but not edit the target. */
  setCatalogDiscoveryMode(mode: "builder" | "metadata-only"): void {
    this.catalogDiscoveryMode = mode;
    if (mode === "metadata-only") this.catalogSeed = undefined;
  }

  retryNamespaces(): void {
    void this.discoverNamespaces();
  }

  retryDefinitions(): void {
    const { namespaceId } = this.query();
    if (namespaceId === undefined) return;
    const generation = ++this.generation;
    const scope = canonicalSelectorId(this.resolved(namespaceId));
    this.catalogScope = scope;
    if (this.catalogSeed?.scope !== scope) this.catalogSeed = undefined;
    void this.refreshScopeCatalog(scope, generation);
  }

  /** Refresh the picker only: a rejected choice must be explicitly selected again. */
  private async refreshNamespaceVisibility(): Promise<void> {
    if (this.state.namespacesLoading) return; // Discovery is already refreshing the list.
    const generation = this.generation;
    const request = ++this.namespaceVisibilityRequest;
    const origin = codeDraftTargetKey(this.query());
    const datasource = this.host.datasource;
    let namespaces: BayouNamespaceSummary[];
    try { namespaces = await datasource.getNamespaces(); }
    catch { return; } // Keep the current catalog and the selection error.
    if (generation !== this.generation || request !== this.namespaceVisibilityRequest
      || datasource !== this.host.datasource || origin !== codeDraftTargetKey(this.query())) return;
    // A scope previously known to be unavailable has not loaded a catalog.
    if (!this.state.definitionsLoading && namespaces.some(({ id }) => id === this.catalogScope)
      && !this.state.namespaces.some(({ id }) => id === this.catalogScope)) this.catalogScope = undefined;
    this.set({ namespaces, namespacesError: null });
  }

  /** Literal scope changes clear and run; variable choices preserve sources without running them. */
  selectNamespace(namespaceId: string): boolean {
    const query = this.query();
    if (query.namespaceId === namespaceId) {
      if (this.state.namespaceSelectionError) this.set({ namespaceSelectionError: null });
      return false;
    }
    const variable = hasTemplate(namespaceId);
    const scope = canonicalSelectorId(variable ? this.resolved(namespaceId) : namespaceId);
    const valid = isSelectorUuid(scope);
    const readable = valid && this.state.namespaces.some(({ id }) => id === scope);
    if (!readable) {
      const namespaceSelectionError = variable
        ? `Namespace variable ${namespaceId} must resolve to one readable namespace UUID. Choose a readable namespace or change the variable's selection.`
        : valid ? "Namespace is not in the readable list. Choose a readable namespace, or reselect it after the list refreshes."
          : "Enter a valid namespace UUID or dashboard variable.";
      this.set({ namespaceSelectionError });
      if (!variable && valid) void this.refreshNamespaceVisibility();
      return false;
    }
    if (this.state.namespaceSelectionError) this.set({ namespaceSelectionError: null });
    const previous = query.namespaceId === undefined ? undefined : canonicalSelectorId(this.resolved(query.namespaceId));
    if (scope === previous) {
      const ownsSeed = this.catalogSeed?.scope === scope && this.catalogSeed.key === codeDraftTargetKey(query);
      this.commit({ ...query, namespaceId }, false, ownsSeed ? scope : undefined);
      if (this.catalogScope !== scope) this.retryDefinitions();
      return true;
    }
    const generation = ++this.generation;
    this.catalogScope = scope;
    this.clearSelectionState();
    this.set({ explorer: { open: false, search: "" } });
    const next = variable ? { ...query, namespaceId } : clearedTarget(query, namespaceId);
    const seed = !variable && next.sourceKind !== "inline_equation" && next.sourceKind !== "analysis";
    this.commit(next, !variable, seed ? scope : undefined);
    if (generation === this.generation) void this.refreshScopeCatalog(scope, generation);
    return true;
  }

  private async loadCatalog(scope: string, generation: number): Promise<void> {
    this.catalogScope = scope;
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
    if (!this.catalogSeed || this.catalogSeed.scope !== scope || query.namespaceId === undefined
      || canonicalSelectorId(this.resolved(query.namespaceId)) !== scope) return;
    // An empty namespace seeds nothing and stays unconfigured; it is a state to
    // read, not a failure to retry.
    const first = definitions[0];
    if (!first) return;
    const seeded = seedTarget(query, query.namespaceId, first);
    if (!seeded) return;
    const { target, granularity } = seeded;
    let run = first.kind !== "derived_metric" || !first.dependencyIssues.some(issue => issue.issue === "unavailable");
    if (target.offsetSeconds !== undefined && !durationFits(target.offsetSeconds, parseOffsetDuration, [granularity], value => {
      try { return this.host.datasource.resolveTemplate?.(value) ?? value; }
      catch (cause) { run = false; throw cause; }
    })) delete target.offsetSeconds;
    try { this.host.datasource.applyTemplateVariables?.(target); }
    catch { run = false; }
    this.commit(target, run);
  }

  /** A catalog scope reset drops old suggestions and closes the function editor. */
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

  private labelDiscoveryDefinition(query: BayouQuery): BayouDefinitionMetadata | undefined {
    const namespaceId = canonicalSelectorId(this.resolved(query.namespaceId ?? ""));
    const definitionId = canonicalSelectorId(this.resolved(query.definitionId ?? ""));
    return this.state.definitions.find(item => item.namespaceId === namespaceId && item.definitionId === definitionId
      && item.kind === (query.sourceKind ?? "metric"));
  }

  catalogLabelDiscovery(derived?: CatalogLabelDiscovery): CatalogLabelDiscovery | undefined {
    const query = this.query();
    if (query.sourceKind === "derived_metric") return derived;
    if ((query.sourceKind ?? "metric") !== "metric" || (query.version && query.version.mode !== "current")) return undefined;
    const definition = this.labelDiscoveryDefinition(query);
    return definition?.kind === "metric" ? { version: definition.currentVersion } : undefined;
  }

  /** Keep the Builder effect and the session cache on the same discovery keys. */
  labelDiscoveryContext(derived?: CatalogLabelDiscovery): string {
    const query = this.query();
    const discovery = this.catalogLabelDiscovery(derived);
    return JSON.stringify(labelRequests(query).map(({ label, slot }) => [
      labelDiscoveryKey(query, label, slot, discovery), this.resolvedLabelDiscoveryKey(query, label, slot, discovery),
    ]));
  }

  private resolveOffset(value: number | string | undefined): number | undefined {
    return parseOffsetDuration(typeof value === "string" ? this.resolved(value) : value);
  }

  private labelDiscoveryOffset(query: BayouQuery, target: BayouQuery, slot?: number): number | undefined {
    const offset = this.resolveOffset(target.offsetSeconds);
    if (slot === undefined || query.sourceKind === "analysis") return offset;
    return (this.resolveOffset(query.offsetSeconds) ?? 0) + (offset ?? 0) || undefined;
  }

  private resolvedLabelDiscoveryKey(query: BayouQuery, label: string, slot?: number, discovery?: CatalogLabelDiscovery): unknown {
    const target = labelDiscoveryTarget(query, slot, discovery);
    if (!target) return;
    const resolvedLabel = this.resolved(label);
    // Match the datasource's discovery scope, not the chart's: rollups,
    // grouping, and the edited predicate must not prevent interpolation.
    try {
      const narrowed: BayouQuery = {
        refId: target.refId, namespaceId: target.namespaceId, sourceKind: target.sourceKind,
        definitionId: target.definitionId, version: target.version, timeMode: "range",
        offsetSeconds: this.labelDiscoveryOffset(query, target, slot),
        filters: target.filters?.filter(filter => filter.values.length > 0 && this.resolved(filter.label) !== resolvedLabel),
      };
      const resolved = this.host.datasource.applyTemplateVariables?.(narrowed) ?? narrowed;
      return [resolvedLabel, resolved.namespaceId, resolved.sourceKind, resolved.definitionId, resolved.version, resolved.offsetSeconds, resolved.filters];
    } catch (cause) {
      // Discovery reports errors; a later valid context must retry that lookup.
      return [resolvedLabel, reason(cause, "Could not resolve label discovery.")];
    }
  }

  /** Restored rows load immediately; changing source, filters, or time invalidates discovery. */
  refreshLabelValues(derived?: CatalogLabelDiscovery): void {
    const query = this.query();
    const { from, to } = this.host.range();
    const context = JSON.stringify([this.generation, from.getTime(), to.getTime(), this.labelDiscoveryContext(derived)]);
    if (context !== this.labelContext) {
      ++this.labelGeneration;
      this.labelContext = context;
      this.set({ labelValues: new Map(), loadingLabels: new Set(), labelErrors: new Map() });
    }
    const discovery = this.catalogLabelDiscovery(derived);
    for (const { label, slot } of labelRequests(query)) {
      const key = labelDiscoveryKey(query, label, slot, discovery);
      if (!this.state.labelValues.has(key) && !this.state.labelErrors.has(key)) this.loadLabelValues(label, slot, derived);
    }
  }

  loadLabelValues(label: string, slot?: number, derived?: CatalogLabelDiscovery): void {
    const current = this.query();
    const version = this.catalogLabelDiscovery(derived);
    const query = labelDiscoveryTarget(current, slot, version);
    const key = labelDiscoveryKey(current, label, slot, version);
    if (!query || !isConfiguredTarget(query) || this.state.loadingLabels.has(key)) return;
    const definition = this.labelDiscoveryDefinition(query);
    if (!definition) return;
    // A historical pin must wait for its own shape; the current definition may
    // require a different time mode.
    const discovery = definition.kind === "derived_metric"
      ? derived && { valueType: "numeric" as const }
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
        const offsetSeconds = slot === undefined ? undefined : this.labelDiscoveryOffset(current, query, slot);
        const target = offsetSeconds === undefined ? query : { ...query, offsetSeconds };
        return this.host.datasource.getLabelValues(target, label, discovery.valueType, from, to);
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
