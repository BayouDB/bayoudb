import "server-only";
import { discoveryDescription } from "./catalog-description";

import { calculationSymbols, calculationSignature } from "../derived/calculations";
import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";

import {
  normalizeDerivedDraft,
  validateDerivedDraftShape,
  type DerivedMetricDraft,
} from "../derived/draft";
import {
  formulaSignature,
  minimumBucketSeconds,
  renderFormulaSummary,
} from "../derived/formula";
import { conflict, lifecycleConflict, notFound, validationError, type FieldErrors } from "../errors/application-error";
import { MAX_QUERY_RANGE_MS } from "../query/contract";
import { withCatalogConstraints } from "./catalog-constraints";
import { lockNamespaceMutationScopeUsing } from "./catalog-locks";
import { getDb, type Database, type DatabaseTransaction } from "./client";
import type { DefinitionAuthorization } from "./definition-commands";
import { assertLiveNamespaceUsing } from "./namespaces";
import {
  type DerivedCalculation,
  type DerivedAggregation,
  type DerivedFormulaNode,
  type DerivedLabelMapping,
  type DerivedMissingPolicy,
  type DerivedOutputDimension,
  type DerivedStoredFilter,
  type LabelDeclaration,
  type ScopedLabelDeclaration,
} from "./metadata-types";
import {
  derivedMetricDefinitions,
  derivedMetricInputs,
  derivedMetricVersions,
  metricDefinitions,
  metricDefinitionVersions,
  namespaces,
} from "./schema";
function projectScopedLabels(
  labels: readonly ScopedLabelDeclaration[] | null | undefined,
): LabelDeclaration[] {
  return (labels ?? []).map(({ name, path }) => ({ name, path }));
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export type DerivedMetricMutationResult = {
  definitionId: string;
  sourceVersionId: string;
  version: number;
  revision: number;
  versionCreated: boolean;
};

/** One input exactly as persisted. Authorized control-plane state only. */
export type DerivedInputView = {
  slot: number;
  alias: string;
  sourceDefinitionId: string;
  sourceMetricVersionId: string;
  sourceDefinitionName: string | null;
  sourceMetricVersion: number | null;
  aggregation: DerivedAggregation;
  percentileLevel: number | null;
  filters: DerivedStoredFilter[];
  labelMappings: DerivedLabelMapping[];
  missingPolicy: DerivedMissingPolicy;
  offsetSeconds?: number;
};

export type DerivedMetricVersionView = {
  sourceVersionId: string;
  version: number;
  isCurrent: boolean;
  driverSlot: number;
  outputDimensions: DerivedOutputDimension[];
  formulaAst: DerivedFormulaNode;
  calculations?: DerivedCalculation[];
  formulaSummary: string;
  outputUnit: string | null;
  minimumGranularitySeconds: number;
  inputs: DerivedInputView[];
};

export type DerivedDependencyReason =
  | "missing_version"
  | "missing_definition"
  | "missing_current_version"
  | "ownership_mismatch"
  /**
   * The pinned base definition lives in a different namespace than the derived
   * metric. The write path refuses to create this, so seeing it means the row
   * predates the invariant or was corrupted — either way the query is refused
   * rather than silently reaching across a scope.
   */
  | "namespace_mismatch"
  | "non_queryable";

/**
 * At most one issue per input. Precedence is
 * `unavailable > deleted > disabled > superseded`, because a broken pin is not
 * usefully also described as out of date.
 */
export type DerivedDependencyIssue = {
  slot: number;
  alias: string;
  sourceDefinitionId: string;
  sourceMetricVersionId: string;
  issue: "unavailable" | "deleted" | "disabled" | "superseded";
  unavailableReason?: DerivedDependencyReason;
};

export type DerivedMetricStatus = "current" | "needs_review" | "disabled";

export type DerivedDependencyStatus = {
  status: DerivedMetricStatus;
  issues: DerivedDependencyIssue[];
};

export type DerivedMetricAuthoringView = {
  definitionId: string;
  namespaceId: string;
  namespaceName: string;
  name: string;
  description: string | null;
  enabled: boolean;
  revision: number;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  status: DerivedMetricStatus;
  dependencyIssues: DerivedDependencyIssue[];
  currentVersion: DerivedMetricVersionView;
  versions?: DerivedMetricVersionView[];
};

/** A persisted input plus the pinned source metadata the SQL builder needs. */
export type ResolvedDerivedInput = DerivedInputView & {
  valueType: "numeric" | "string";
  granularitySeconds: number;
  sourceLabels: LabelDeclaration[];
};

export type ResolvedDerivedMetricVersion = {
  /** Owning catalog scope, needed to construct a namespace-explicit query. */
  namespaceId: string;
  definitionId: string;
  sourceVersionId: string;
  version: number;
  driverSlot: number;
  outputDimensions: DerivedOutputDimension[];
  formulaAst: DerivedFormulaNode;
  calculations?: DerivedCalculation[];
  outputUnit: string | null;
  minimumGranularitySeconds: number;
  dependencyStatus: DerivedDependencyStatus;
  inputs: ResolvedDerivedInput[];
};

// ---------------------------------------------------------------------------
// Dependency status
// ---------------------------------------------------------------------------

/** One pinned input joined against everything its status depends on. */
export type DependencyProbe = {
  slot: number;
  alias: string;
  aggregation: DerivedAggregation;
  /** The namespace of the derived metric that owns this pin. */
  derivedNamespaceId: string;
  sourceDefinitionId: string;
  sourceMetricVersionId: string;
  /** Null when the pinned version row is gone. */
  pinnedVersion: { definitionId: string; version: number; valueType: "numeric" | "string" } | null;
  /** Null when the recorded logical source is gone. */
  definition: { namespaceId: string; enabled: boolean; deletedAt: Date | null } | null;
  /** Null when the logical source has no current version at all. */
  currentVersionNumber: number | null;
};

/**
 * Pure precedence rule, kept separate from its query so every combination is
 * cheap to prove. Only `unavailable` blocks a query: an intact pin on a
 * deleted, disabled, or superseded source still describes exactly the series
 * it always did, which is the entire point of pinning.
 */
export function classifyDependency(probe: DependencyProbe): DerivedDependencyIssue | null {
  const base = {
    slot: probe.slot,
    alias: probe.alias,
    sourceDefinitionId: probe.sourceDefinitionId,
    sourceMetricVersionId: probe.sourceMetricVersionId,
  };
  const unavailable = (unavailableReason: DerivedDependencyReason): DerivedDependencyIssue => ({
    ...base,
    issue: "unavailable",
    unavailableReason,
  });

  if (!probe.pinnedVersion) return unavailable("missing_version");
  if (!probe.definition) return unavailable("missing_definition");
  if (probe.pinnedVersion.definitionId !== probe.sourceDefinitionId) return unavailable("ownership_mismatch");
  // Ranked above `non_queryable` deliberately: a source in another namespace is
  // out of scope whether or not its value type happens to suit the aggregate,
  // and naming the aggregate would send an operator to fix the wrong thing.
  if (probe.definition.namespaceId !== probe.derivedNamespaceId) return unavailable("namespace_mismatch");
  if (!aggregationSuitsValueType(probe.aggregation, probe.pinnedVersion.valueType)) return unavailable("non_queryable");
  if (probe.currentVersionNumber === null) return unavailable("missing_current_version");

  if (probe.definition.deletedAt !== null) return { ...base, issue: "deleted" };
  if (!probe.definition.enabled) return { ...base, issue: "disabled" };
  if (probe.currentVersionNumber !== probe.pinnedVersion.version) return { ...base, issue: "superseded" };
  return null;
}

/**
 * A string metric stores only a distinct-count sketch, so it supports exactly
 * one aggregate; a numeric metric supports every other one and not that.
 */
export function aggregationSuitsValueType(
  aggregation: DerivedAggregation,
  valueType: "numeric" | "string",
): boolean {
  return valueType === "string" ? aggregation === "approx_distinct" : aggregation !== "approx_distinct";
}

export function derivedStatusFrom(
  definitionEnabled: boolean,
  issues: readonly DerivedDependencyIssue[],
): DerivedMetricStatus {
  // A disabled derived metric reads as disabled whatever its pins look like:
  // the operator already said "not in use", and surfacing `needs_review`
  // instead would demand attention for something switched off on purpose.
  if (!definitionEnabled) return "disabled";
  return issues.length ? "needs_review" : "current";
}

type CatalogProbe = DependencyProbe & { granularitySeconds: number | null };

async function probeDependencies(
  database: Database | DatabaseTransaction,
  derivedVersionIds: readonly string[],
): Promise<Map<string, CatalogProbe[]>> {
  if (!derivedVersionIds.length) return new Map();
  // The pinned version is LEFT-joined, not INNER-joined: a broken pin has to
  // read as one classified issue, never as a silently absent input.
  const currentVersion = database
    .select({
      definitionId: metricDefinitionVersions.definitionId,
      version: metricDefinitionVersions.version,
    })
    .from(metricDefinitionVersions)
    .where(eq(metricDefinitionVersions.isCurrent, true))
    .as("current_source_version");

  const rows = await database
    .select({
      derivedVersionId: derivedMetricInputs.derivedVersionId,
      slot: derivedMetricInputs.slot,
      alias: derivedMetricInputs.alias,
      aggregation: derivedMetricInputs.aggregation,
      sourceDefinitionId: derivedMetricInputs.sourceDefinitionId,
      sourceMetricVersionId: derivedMetricInputs.sourceMetricVersionId,
      // The owner's namespace comes from the derived logical definition, not
      // from the version or the input row: namespace lives at the logical
      // identity layer only, so a move (where one is legal) never rewrites pins.
      derivedNamespaceId: derivedMetricDefinitions.namespaceId,
      pinnedDefinitionId: metricDefinitionVersions.definitionId,
      pinnedVersion: metricDefinitionVersions.version,
      pinnedValueType: metricDefinitionVersions.valueType,
      granularitySeconds: metricDefinitionVersions.granularitySeconds,
      definitionNamespaceId: metricDefinitions.namespaceId,
      definitionEnabled: metricDefinitions.enabled,
      definitionDeletedAt: metricDefinitions.deletedAt,
      currentVersionNumber: currentVersion.version,
    })
    .from(derivedMetricInputs)
    .innerJoin(derivedMetricVersions, eq(derivedMetricVersions.id, derivedMetricInputs.derivedVersionId))
    .innerJoin(derivedMetricDefinitions, eq(derivedMetricDefinitions.id, derivedMetricVersions.definitionId))
    .leftJoin(metricDefinitionVersions, eq(metricDefinitionVersions.id, derivedMetricInputs.sourceMetricVersionId))
    .leftJoin(metricDefinitions, eq(metricDefinitions.id, derivedMetricInputs.sourceDefinitionId))
    .leftJoin(currentVersion, eq(currentVersion.definitionId, derivedMetricInputs.sourceDefinitionId))
    .where(inArray(derivedMetricInputs.derivedVersionId, [...derivedVersionIds]))
    .orderBy(asc(derivedMetricInputs.derivedVersionId), asc(derivedMetricInputs.slot));

  const byVersion = new Map<string, CatalogProbe[]>();
  for (const row of rows) {
    const probes = byVersion.get(row.derivedVersionId) ?? [];
    probes.push({
      granularitySeconds: row.granularitySeconds,
      slot: row.slot,
      alias: row.alias,
      aggregation: row.aggregation,
      derivedNamespaceId: row.derivedNamespaceId,
      sourceDefinitionId: row.sourceDefinitionId,
      sourceMetricVersionId: row.sourceMetricVersionId,
      pinnedVersion:
        row.pinnedDefinitionId !== null && row.pinnedVersion !== null && row.pinnedValueType !== null
          ? { definitionId: row.pinnedDefinitionId, version: row.pinnedVersion, valueType: row.pinnedValueType }
          : null,
      definition:
        row.definitionEnabled !== null && row.definitionNamespaceId !== null
          ? { namespaceId: row.definitionNamespaceId, enabled: row.definitionEnabled, deletedAt: row.definitionDeletedAt }
          : null,
      currentVersionNumber: row.currentVersionNumber,
    });
    byVersion.set(row.derivedVersionId, probes);
  }
  return byVersion;
}

export async function dependencyStatusUsing(
  database: Database,
  derivedVersionId: string,
): Promise<DerivedDependencyStatus> {
  const [definition] = await database
    .select({ enabled: derivedMetricDefinitions.enabled })
    .from(derivedMetricVersions)
    .innerJoin(derivedMetricDefinitions, eq(derivedMetricDefinitions.id, derivedMetricVersions.definitionId))
    .where(eq(derivedMetricVersions.id, derivedVersionId));
  if (!definition) throw notFound("Derived metric version");
  const probes = (await probeDependencies(database, [derivedVersionId])).get(derivedVersionId) ?? [];
  const issues = probes.map(classifyDependency).filter((issue): issue is DerivedDependencyIssue => issue !== null);
  return { status: derivedStatusFrom(definition.enabled, issues), issues };
}

// ---------------------------------------------------------------------------
// Row assembly
// ---------------------------------------------------------------------------

type VersionRow = {
  id: string;
  definitionId: string;
  version: number;
  isCurrent: boolean;
  driverInputId: string;
  outputDimensions: DerivedOutputDimension[];
  formulaAst: DerivedFormulaNode;
  calculations?: DerivedCalculation[];
  outputUnit: string | null;
};

type InputRow = {
  id: string;
  derivedVersionId: string;
  slot: number;
  alias: string;
  sourceDefinitionId: string;
  sourceMetricVersionId: string;
  /** Display-only metadata is present for authoring reads, absent on writes. */
  sourceDefinitionName?: string | null;
  sourceMetricVersion?: number | null;
  aggregation: DerivedAggregation;
  percentileLevel: number | null;
  filters: DerivedStoredFilter[];
  labelMappings: DerivedLabelMapping[];
  missingPolicy: DerivedMissingPolicy;
  offsetSeconds?: number;
};

const VERSION_COLUMNS = {
  id: derivedMetricVersions.id,
  definitionId: derivedMetricVersions.definitionId,
  version: derivedMetricVersions.version,
  isCurrent: derivedMetricVersions.isCurrent,
  driverInputId: derivedMetricVersions.driverInputId,
  outputDimensions: derivedMetricVersions.outputDimensions,
  formulaAst: derivedMetricVersions.formulaAst,
  calculations: derivedMetricVersions.calculations,
  outputUnit: derivedMetricVersions.outputUnit,
} as const;

const INPUT_COLUMNS = {
  id: derivedMetricInputs.id,
  derivedVersionId: derivedMetricInputs.derivedVersionId,
  slot: derivedMetricInputs.slot,
  alias: derivedMetricInputs.alias,
  sourceDefinitionId: derivedMetricInputs.sourceDefinitionId,
  sourceMetricVersionId: derivedMetricInputs.sourceMetricVersionId,
  aggregation: derivedMetricInputs.aggregation,
  percentileLevel: derivedMetricInputs.percentileLevel,
  filters: derivedMetricInputs.filters,
  labelMappings: derivedMetricInputs.labelMappings,
  missingPolicy: derivedMetricInputs.missingPolicy,
  offsetSeconds: derivedMetricInputs.offsetSeconds,
} as const;

function inputView(row: InputRow): DerivedInputView {
  return {
    slot: row.slot,
    alias: row.alias,
    sourceDefinitionId: row.sourceDefinitionId,
    sourceMetricVersionId: row.sourceMetricVersionId,
    sourceDefinitionName: row.sourceDefinitionName ?? null,
    sourceMetricVersion: row.sourceMetricVersion ?? null,
    aggregation: row.aggregation,
    percentileLevel: row.percentileLevel,
    filters: row.filters,
    labelMappings: row.labelMappings,
    missingPolicy: row.missingPolicy,
    offsetSeconds: row.offsetSeconds,
  };
}

function versionView(
  version: VersionRow,
  inputRows: readonly InputRow[],
  granularitiesSeconds: readonly number[],
): DerivedMetricVersionView {
  const driver = inputRows.find((row) => row.id === version.driverInputId);
  if (!driver) throw new Error(`equation version ${version.id} has no driver input row`);
  const inputs = inputRows.map(inputView);
  return {
    ...publicVersion(version, inputs, granularitiesSeconds),
    driverSlot: driver.slot,
    formulaAst: version.formulaAst,
    inputs,
  };
}

function publicVersion(
  version: VersionRow,
  inputs: readonly { slot: number; alias: string }[],
  granularitiesSeconds: readonly number[],
) {
  return {
    sourceVersionId: version.id,
    version: version.version,
    isCurrent: version.isCurrent,
    outputDimensions: version.outputDimensions,
    calculations: version.calculations ?? [],
    formulaSummary: renderFormulaSummary(
      version.formulaAst,
      new Map(calculationSymbols({ inputs, calculations: version.calculations }).map((input) => [input.slot, input.alias])),
    ),
    outputUnit: version.outputUnit,
    // A pin whose source row is gone contributes no granularity. Falling back
    // to the intact pins keeps the display honest instead of throwing; the
    // dependency issue is what tells the operator the number is incomplete.
    minimumGranularitySeconds: granularitiesSeconds.length ? minimumBucketSeconds(granularitiesSeconds) : 0,
  };
}

async function loadVersionBundle(
  database: Database | DatabaseTransaction,
  versions: readonly VersionRow[],
): Promise<{
  inputsByVersion: Map<string, InputRow[]>;
  granularityByVersion: Map<string, number[]>;
  probesByVersion: Map<string, DependencyProbe[]>;
}> {
  const inputsByVersion = new Map<string, InputRow[]>();
  const granularityByVersion = new Map<string, number[]>();
  if (!versions.length) return { inputsByVersion, granularityByVersion, probesByVersion: new Map() };

  const ids = versions.map((version) => version.id);
  const rows = await database
    .select({
      ...INPUT_COLUMNS,
      sourceDefinitionName: metricDefinitions.name,
      sourceMetricVersion: metricDefinitionVersions.version,
      granularitySeconds: metricDefinitionVersions.granularitySeconds,
    })
    .from(derivedMetricInputs)
    .leftJoin(metricDefinitionVersions, eq(metricDefinitionVersions.id, derivedMetricInputs.sourceMetricVersionId))
    .leftJoin(metricDefinitions, eq(metricDefinitions.id, derivedMetricInputs.sourceDefinitionId))
    .where(inArray(derivedMetricInputs.derivedVersionId, ids))
    .orderBy(asc(derivedMetricInputs.derivedVersionId), asc(derivedMetricInputs.slot));

  for (const { granularitySeconds, ...row } of rows) {
    const list = inputsByVersion.get(row.derivedVersionId) ?? [];
    list.push(row);
    inputsByVersion.set(row.derivedVersionId, list);
    if (granularitySeconds !== null) {
      const granularities = granularityByVersion.get(row.derivedVersionId) ?? [];
      granularities.push(granularitySeconds);
      granularityByVersion.set(row.derivedVersionId, granularities);
    }
  }
  return {
    inputsByVersion,
    granularityByVersion,
    probesByVersion: await probeDependencies(database, ids),
  };
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

async function authoringViews(
  database: Database,
  scope: { namespaceId: string } | { definitionIds: readonly string[] },
  includeHistory: boolean,
): Promise<DerivedMetricAuthoringView[]> {
  const conditions = [isNull(derivedMetricDefinitions.deletedAt)];
  if ("definitionIds" in scope) conditions.push(inArray(derivedMetricDefinitions.id, [...scope.definitionIds]));
  else conditions.push(eq(derivedMetricDefinitions.namespaceId, scope.namespaceId));
  const definitions = await database
    .select({
      definitionId: derivedMetricDefinitions.id,
      namespaceId: derivedMetricDefinitions.namespaceId,
      namespaceName: namespaces.name,
      name: derivedMetricDefinitions.name,
      description: derivedMetricDefinitions.description,
      enabled: derivedMetricDefinitions.enabled,
      revision: derivedMetricDefinitions.revision,
      deletedAt: derivedMetricDefinitions.deletedAt,
      createdAt: derivedMetricDefinitions.createdAt,
      updatedAt: derivedMetricDefinitions.updatedAt,
    })
    .from(derivedMetricDefinitions)
    .innerJoin(namespaces, eq(namespaces.id, derivedMetricDefinitions.namespaceId))
    .where(and(...conditions))
    .orderBy(asc(derivedMetricDefinitions.name), asc(derivedMetricDefinitions.id));
  if (!definitions.length) return [];

  const versionConditions = [inArray(derivedMetricVersions.definitionId, definitions.map((row) => row.definitionId))];
  if (!includeHistory) versionConditions.push(eq(derivedMetricVersions.isCurrent, true));
  const versions = await database
    .select(VERSION_COLUMNS)
    .from(derivedMetricVersions)
    .where(and(...versionConditions))
    .orderBy(asc(derivedMetricVersions.definitionId), asc(derivedMetricVersions.version));

  const bundle = await loadVersionBundle(database, versions);
  const viewsByDefinition = new Map<string, DerivedMetricVersionView[]>();
  for (const version of versions) {
    const list = viewsByDefinition.get(version.definitionId) ?? [];
    list.push(
      versionView(
        version,
        bundle.inputsByVersion.get(version.id) ?? [],
        bundle.granularityByVersion.get(version.id) ?? [],
      ),
    );
    viewsByDefinition.set(version.definitionId, list);
  }

  return definitions.map((definition) => {
    const views = viewsByDefinition.get(definition.definitionId) ?? [];
    const currentVersion = views.find((view) => view.isCurrent);
    if (!currentVersion) throw new Error(`Equation definition ${definition.definitionId} has no current version`);
    const probes = bundle.probesByVersion.get(currentVersion.sourceVersionId) ?? [];
    const dependencyIssues = probes
      .map(classifyDependency)
      .filter((issue): issue is DerivedDependencyIssue => issue !== null);
    return {
      ...definition,
      status: derivedStatusFrom(definition.enabled, dependencyIssues),
      dependencyIssues,
      currentVersion,
      ...(includeHistory ? { versions: views } : {}),
    };
  });
}

export async function listDerivedMetricsUsing(
  database: Database,
  options: { namespaceId: string; includeHistory?: boolean },
): Promise<DerivedMetricAuthoringView[]> {
  return authoringViews(database, { namespaceId: options.namespaceId }, options.includeHistory ?? false);
}

// Discovery can build the public formula and granularity from dependency
// probes alone. Never load stored predicates or mappings for a catalog page.
function catalogVersion(version: VersionRow, probes: CatalogProbe[]) {
  return publicVersion(version, probes, probes.flatMap(p => p.granularitySeconds ?? []));
}

export async function derivedCatalogUsing(database: Database, namespaceId: string, ids?: string[]) {
  const current = await database.select({
    ...VERSION_COLUMNS,
    namespaceId: derivedMetricDefinitions.namespaceId,
    name: derivedMetricDefinitions.name,
    ...discoveryDescription(derivedMetricDefinitions.description, !!ids),
    enabled: derivedMetricDefinitions.enabled,
  }).from(derivedMetricDefinitions)
    .innerJoin(derivedMetricVersions, eq(derivedMetricVersions.definitionId, derivedMetricDefinitions.id))
    .where(and(
      eq(derivedMetricDefinitions.namespaceId, namespaceId),
      isNull(derivedMetricDefinitions.deletedAt),
      eq(derivedMetricVersions.isCurrent, true),
      ids ? inArray(derivedMetricDefinitions.id, ids) : undefined,
    ));
  const byVersion = await probeDependencies(database, current.map(v => v.id));
  return current.map(version => {
    const probes = byVersion.get(version.id) ?? [];
    const dependencyIssues = probes.map(classifyDependency).filter((issue): issue is DerivedDependencyIssue => issue !== null);
    return {
      namespaceId: version.namespaceId,
      name: version.name,
      definitionId: version.definitionId,
      description: version.description,
      descriptionOmitted: version.descriptionOmitted,
      currentVersion: catalogVersion(version, probes),
      status: derivedStatusFrom(version.enabled, dependencyIssues),
      dependencyIssues,
    };
  });
}

/**
 * Every retained version of one derived definition, soft-deleted or not, within
 * one namespace. Discovery of explicit history has to reach a deleted definition
 * — a saved dashboard link pins a version, and hiding it would turn a working
 * link into a not-found rather than a clearly retired series — but it may never
 * reach across namespaces, so a definition owned by another scope reads exactly
 * like one that does not exist.
 */
export async function listDerivedVersionsUsing(
  database: Database,
  namespaceId: string,
  definitionId: string,
  page?: { after: number; size: number },
) {
  const [definition] = await database
    .select({ enabled: derivedMetricDefinitions.enabled })
    .from(derivedMetricDefinitions)
    .where(and(
      eq(derivedMetricDefinitions.id, definitionId),
      eq(derivedMetricDefinitions.namespaceId, namespaceId),
    ));
  if (!definition) throw notFound("Derived metric");
  const query = database
    .select(VERSION_COLUMNS)
    .from(derivedMetricVersions)
    .where(and(eq(derivedMetricVersions.definitionId, definitionId), page ? gt(derivedMetricVersions.version, page.after) : undefined))
    .orderBy(asc(derivedMetricVersions.version));
  const versions = await (page ? query.limit(page.size) : query);
  const byVersion = await probeDependencies(database, versions.map(v => v.id));
  return versions.map(version => {
    const probes = byVersion.get(version.id) ?? [];
    return { view: catalogVersion(version, probes), enabled: definition.enabled, probes };
  });
}

export async function getDerivedMetricUsing(
  database: Database,
  definitionId: string,
  includeHistory = false,
): Promise<DerivedMetricAuthoringView> {
  const [view] = await authoringViews(database, { definitionIds: [definitionId] }, includeHistory);
  if (!view) throw notFound("Derived metric");
  return view;
}

/**
 * Resolve exactly one version for execution inside one namespace.
 * `{mode:"current"}` refuses a soft-deleted definition or namespace; an explicit
 * version number may still reach either, because retained history is what a
 * saved dashboard link points at. Membership is always required: pairing a real
 * definition UUID with the wrong namespace is a not-found, never a signal that
 * the object exists somewhere else.
 */
export async function resolveDerivedMetricVersionUsing(
  database: Database,
  namespaceId: string,
  definitionId: string,
  selection: { mode: "current" } | { mode: "number"; number: number },
): Promise<ResolvedDerivedMetricVersion> {
  const conditions = [
    eq(derivedMetricVersions.definitionId, definitionId),
    eq(derivedMetricDefinitions.namespaceId, namespaceId),
  ];
  if (selection.mode === "current") {
    conditions.push(
      eq(derivedMetricVersions.isCurrent, true),
      isNull(derivedMetricDefinitions.deletedAt),
      isNull(namespaces.deletedAt),
    );
  } else {
    conditions.push(eq(derivedMetricVersions.version, selection.number));
  }
  const [version] = await database
    .select(VERSION_COLUMNS)
    .from(derivedMetricVersions)
    .innerJoin(derivedMetricDefinitions, eq(derivedMetricDefinitions.id, derivedMetricVersions.definitionId))
    .innerJoin(namespaces, eq(namespaces.id, derivedMetricDefinitions.namespaceId))
    .where(and(...conditions));
  if (!version) throw notFound("Derived metric version");

  const rows = await database
    .select({
      ...INPUT_COLUMNS,
      sourceMetricVersion: metricDefinitionVersions.version,
      valueType: metricDefinitionVersions.valueType,
      granularitySeconds: metricDefinitionVersions.granularitySeconds,
      sourceLabels: metricDefinitionVersions.labels,
    })
    .from(derivedMetricInputs)
    .leftJoin(metricDefinitionVersions, eq(metricDefinitionVersions.id, derivedMetricInputs.sourceMetricVersionId))
    .where(eq(derivedMetricInputs.derivedVersionId, version.id))
    .orderBy(asc(derivedMetricInputs.slot));

  const [definition] = await database
    .select({ enabled: derivedMetricDefinitions.enabled })
    .from(derivedMetricDefinitions)
    .where(and(
      eq(derivedMetricDefinitions.id, definitionId),
      eq(derivedMetricDefinitions.namespaceId, namespaceId),
    ));
  if (!definition) throw notFound("Derived metric");

  const probes = (await probeDependencies(database, [version.id])).get(version.id) ?? [];
  const issues = probes.map(classifyDependency).filter((issue): issue is DerivedDependencyIssue => issue !== null);
  const dependencyStatus = { status: derivedStatusFrom(definition.enabled, issues), issues };

  const driver = rows.find((row) => row.id === version.driverInputId);
  if (!driver) throw new Error(`equation version ${version.id} has no driver input row`);
  const inputs: ResolvedDerivedInput[] = rows.map((row) => ({
    ...inputView(row),
    // An unavailable pin has no source metadata. The caller must reject on the
    // dependency issue before building SQL; these placeholders exist so that
    // rejection can name every broken input at once instead of throwing on the
    // first one.
    valueType: row.valueType ?? "numeric",
    granularitySeconds: row.granularitySeconds ?? 0,
    sourceLabels: projectScopedLabels(row.sourceLabels),
  }));
  const granularities = rows
    .map((row) => row.granularitySeconds)
    .filter((seconds): seconds is number => seconds !== null);

  return {
    namespaceId,
    definitionId,
    sourceVersionId: version.id,
    version: version.version,
    driverSlot: driver.slot,
    outputDimensions: version.outputDimensions,
    formulaAst: version.formulaAst,
    calculations: version.calculations ?? [],
    outputUnit: version.outputUnit,
    minimumGranularitySeconds: granularities.length ? minimumBucketSeconds(granularities) : 0,
    dependencyStatus,
    inputs,
  };
}

// ---------------------------------------------------------------------------
// Source-dependent validation
// ---------------------------------------------------------------------------

export type SourceMetadata = {
  metricVersionId: string;
  definitionId: string;
  namespaceId: string;
  version: number;
  valueType: "numeric" | "string";
  granularitySeconds: number;
  labels: LabelDeclaration[];
  deletedAt: Date | null;
};

async function loadSources(
  database: Database | DatabaseTransaction,
  draft: DerivedMetricDraft,
): Promise<Map<string, SourceMetadata>> {
  const ids = [...new Set(draft.inputs.map((input) => input.sourceMetricVersionId))];
  if (!ids.length) return new Map();
  const rows = await database
    .select({
      metricVersionId: metricDefinitionVersions.id,
      definitionId: metricDefinitionVersions.definitionId,
      namespaceId: metricDefinitions.namespaceId,
      version: metricDefinitionVersions.version,
      valueType: metricDefinitionVersions.valueType,
      granularitySeconds: metricDefinitionVersions.granularitySeconds,
      labels: metricDefinitionVersions.labels,
      deletedAt: metricDefinitions.deletedAt,
    })
    .from(metricDefinitionVersions)
    .innerJoin(metricDefinitions, eq(metricDefinitions.id, metricDefinitionVersions.definitionId))
    .where(inArray(metricDefinitionVersions.id, ids));
  return new Map(rows.map((row) => [row.metricVersionId, {
    ...row,
    labels: projectScopedLabels(row.labels),
  }]));
}

/**
 * The §12 rejections that need the pinned sources' own metadata. Merged with
 * the pure shape diagnostics so one response can name every problem.
 */
export function validateDraftAgainstSources(
  draft: DerivedMetricDraft,
  sources: ReadonlyMap<string, SourceMetadata>,
): FieldErrors {
  const fields: FieldErrors = {};
  const push = (key: string, message: string) => {
    (fields[key] ??= []).push(message);
  };
  const granularities: number[] = [];
  const dimensionById = new Map(draft.outputDimensions.map((dimension) => [dimension.id, dimension]));

  for (const input of draft.inputs) {
    const source = sources.get(input.sourceMetricVersionId);
    if (!source) {
      push("inputs", `slot ${input.slot} pins a source version that does not exist`);
      continue;
    }
    if (source.definitionId !== input.sourceDefinitionId) {
      push("inputs", `slot ${input.slot} pins a version owned by a different metric definition`);
      continue;
    }
    // The invariant that makes a namespace a real boundary: a pin is a UUID, so
    // without this check a draft could quietly reach into another scope and only
    // fail much later, at query resolution, as a corrupted-looking row.
    if (source.namespaceId !== draft.namespaceId) {
      push("inputs", `slot ${input.slot} pins a metric in a different namespace`);
      continue;
    }
    if (!aggregationSuitsValueType(input.aggregation, source.valueType)) {
      push(
        "inputs",
        source.valueType === "string"
          ? `slot ${input.slot} is a string metric, which supports approx_distinct only`
          : `slot ${input.slot} is a numeric metric, which does not support approx_distinct`,
      );
    }
    if ((input.offsetSeconds ?? 0) % source.granularitySeconds !== 0) push("inputs", `slot ${input.slot}: offset must be a multiple of stored granularity ${source.granularitySeconds}s`);
    granularities.push(source.granularitySeconds);

    const declared = new Set(source.labels.map((label) => label.name));
    for (const filter of input.filters) {
      if (!declared.has(filter.label)) push("filters", `slot ${input.slot} filters on ${filter.label}, which the source does not declare`);
    }
    for (const mapping of input.labelMappings) {
      if (!declared.has(mapping.sourceLabelName)) {
        push("labelMappings", `slot ${input.slot} maps ${mapping.sourceLabelName}, which the source does not declare`);
      }
      if (input.slot === draft.driverSlot) {
        const dimension = dimensionById.get(mapping.outputDimensionId);
        if (dimension && dimension.driverSourceLabelName !== null && !declared.has(dimension.driverSourceLabelName)) {
          push("outputDimensions", `dimension ${dimension.name} names a driver label the driver does not declare`);
        }
      }
    }
  }

  for (const c of draft.calculations ?? []) {
    if (c.bucketSeconds !== undefined && c.inputSlots.some(slot => {
      const input = draft.inputs.find(i => i.slot === slot);
      const source = input && sources.get(input.sourceMetricVersionId);
      return source && c.bucketSeconds! % source.granularitySeconds !== 0;
    })) push("calculations", `${c.alias}: sampling interval must be a multiple of every source resolution`);
  }

  if (granularities.length) {
    const minimum = minimumBucketSeconds(granularities);
    if (minimum * 1000 > MAX_QUERY_RANGE_MS) {
      push("inputs", `the combined minimum bucket of ${minimum}s exceeds the maximum query range`);
    }
  }
  return fields;
}

async function assertPublishable(
  tx: DatabaseTransaction,
  draft: DerivedMetricDraft,
): Promise<void> {
  // Hard-coded: this is the write path, and no argument may downgrade it to a
  // preview-grade check.
  const shape = validateDerivedDraftShape(draft, "publish");
  const sources = validateDraftAgainstSources(draft, await loadSources(tx, draft));
  const merged: FieldErrors = { ...shape };
  for (const [key, messages] of Object.entries(sources)) {
    merged[key] = [...(merged[key] ?? []), ...messages];
  }
  if (Object.keys(merged).length) throw validationError(merged);
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

function storedDimensions(draft: DerivedMetricDraft): DerivedOutputDimension[] {
  return draft.outputDimensions.map((dimension) => {
    if (dimension.driverSourceLabelName === null) {
      throw new Error("a published dimension must carry a driver source label");
    }
    return { id: dimension.id, name: dimension.name, driverSourceLabelName: dimension.driverSourceLabelName };
  });
}

async function insertVersion(
  tx: DatabaseTransaction,
  definitionId: string,
  version: number,
  draft: DerivedMetricDraft,
): Promise<string> {
  // The version row is written first with pre-generated identifiers: its
  // composite driver foreign key is deferred exactly so this order works, and
  // it is the only ordering in which a version is never briefly driverless.
  const versionId = crypto.randomUUID();
  const idBySlot = new Map(draft.inputs.map((input) => [input.slot, crypto.randomUUID()]));
  const driverInputId = idBySlot.get(draft.driverSlot);
  if (!driverInputId) throw new Error("driver slot is not configured");

  await tx.insert(derivedMetricVersions).values({
    id: versionId,
    definitionId,
    version,
    isCurrent: true,
    driverInputId,
    outputDimensions: storedDimensions(draft),
    formulaAst: draft.formulaAst,
    calculations: draft.calculations ?? [],
    outputUnit: draft.outputUnit,
  });
  await tx.insert(derivedMetricInputs).values(
    draft.inputs.map((input) => ({
      id: idBySlot.get(input.slot)!,
      derivedVersionId: versionId,
      slot: input.slot,
      alias: input.alias,
      sourceDefinitionId: input.sourceDefinitionId,
      sourceMetricVersionId: input.sourceMetricVersionId,
      aggregation: input.aggregation,
      percentileLevel: input.percentileLevel,
      filters: input.filters,
      labelMappings: input.labelMappings,
      missingPolicy: input.missingPolicy,
      offsetSeconds: input.offsetSeconds ?? 0,
    })),
  );
  return versionId;
}

export async function createDerivedMetricUsing(
  database: Database,
  input: DerivedMetricDraft,
  authorize?: DefinitionAuthorization,
): Promise<DerivedMetricMutationResult> {
  const draft = normalizeDerivedDraft(input);
  // Derived metadata is not engine snapshot state: nothing here changes what
  // ingest extracts, so this deliberately does not go through
  // `withSnapshotMutationUsing` and never bumps the snapshot version.
  return withCatalogConstraints(() =>
    database.transaction(async (tx) => {
      // Name, namespace, and every pinned source are locked before anything is
      // read, so a namespace cannot be soft-deleted and a source cannot be moved
      // out from under the same-namespace check between validating and writing.
      await lockNamespaceMutationScopeUsing(tx, {
        nameLocks: [{ kind: "derived_metric", namespaceId: draft.namespaceId, name: draft.name }],
        namespaceIds: [draft.namespaceId],
        sourceDefinitionIds: draft.inputs.map((input) => input.sourceDefinitionId),
      });
      await assertLiveNamespaceUsing(tx, draft.namespaceId);
      await authorize?.(tx, [draft.namespaceId]);
      await assertPublishable(tx, draft);
      const [definition] = await tx
        .insert(derivedMetricDefinitions)
        .values({
          namespaceId: draft.namespaceId,
          name: draft.name,
          description: draft.description,
          enabled: draft.enabled,
        })
        .returning({ id: derivedMetricDefinitions.id, revision: derivedMetricDefinitions.revision });
      if (!definition) throw new Error("failed to create derived metric definition");
      const sourceVersionId = await insertVersion(tx, definition.id, 1, draft);
      return {
        definitionId: definition.id,
        sourceVersionId,
        version: 1,
        revision: definition.revision,
        versionCreated: true,
      };
    }),
  );
}

/**
 * Every field whose change alters what a stored point *means*. Namespace, name,
 * description, and enabled are deliberately absent: they are labels on the
 * logical metric, not part of the computation, so filing a metric elsewhere
 * cannot rewrite what one of its retained points meant. An alias change *is*
 * here — SQL only ever addresses slots, but the retained version's readable
 * formula and history are written in aliases, so an alias edit rewrites history
 * unless it mints.
 */
export function derivedVersionSignature(
  draft: Pick<DerivedMetricDraft, "outputUnit" | "driverSlot" | "formulaAst" | "outputDimensions" | "inputs" | "calculations">,
): string {
  return JSON.stringify({
    outputUnit: draft.outputUnit,
    driverSlot: draft.driverSlot,
    formulaAst: formulaSignature(draft.formulaAst),
    calculations: calculationSignature(draft.calculations),
    dimensions: [...draft.outputDimensions]
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((dimension) => [dimension.id, dimension.name, dimension.driverSourceLabelName]),
    inputs: [...draft.inputs]
      .sort((a, b) => a.slot - b.slot)
      .map((input) => [
        input.slot,
        input.alias,
        input.sourceDefinitionId,
        input.sourceMetricVersionId,
        input.aggregation,
        input.percentileLevel,
        input.missingPolicy,
        input.offsetSeconds ?? 0,
        input.filters.map((filter) => [filter.label, filter.op, [...filter.values].sort()]),
        [...input.labelMappings]
          .sort((a, b) => (a.outputDimensionId < b.outputDimensionId ? -1 : 1))
          .map((mapping) => [mapping.outputDimensionId, mapping.sourceLabelName]),
      ]),
  });
}

/**
 * The same signature computed from what is already stored, so a caller can ask
 * one question — "does publishing this draft change the meaning of a point?" —
 * against a persisted version.
 */
export function persistedVersionSignature(
  version: Pick<DerivedMetricVersionView, "driverSlot" | "outputDimensions" | "formulaAst" | "outputUnit" | "inputs" | "calculations">,
): string {
  return derivedVersionSignature({
    outputUnit: version.outputUnit,
    driverSlot: version.driverSlot,
    formulaAst: version.formulaAst,
    calculations: version.calculations ?? [],
    outputDimensions: version.outputDimensions.map((dimension) => ({ ...dimension, driverMappingConfirmed: true })),
    inputs: version.inputs.map((input) => ({
      ...input,
      aggregationConfirmed: true,
      confirmedBroadcastDimensionIds: [],
    })),
  });
}

export async function updateDerivedMetricUsing(
  database: Database,
  definitionId: string,
  expectedRevision: number,
  input: DerivedMetricDraft,
  authorize?: DefinitionAuthorization,
): Promise<DerivedMetricMutationResult> {
  const draft = normalizeDerivedDraft(input);
  return withCatalogConstraints(() =>
    database.transaction(async (tx) => {
      // The persisted namespace is read first because it, not the draft, decides
      // which name lock is the right one to take.
      const [owner] = await tx
        .select({ namespaceId: derivedMetricDefinitions.namespaceId, name: derivedMetricDefinitions.name })
        .from(derivedMetricDefinitions)
        .where(and(eq(derivedMetricDefinitions.id, definitionId), isNull(derivedMetricDefinitions.deletedAt)));
      if (!owner) throw notFound("Derived metric");
      // A published derived metric cannot move. Its retained versions pin base
      // versions in the old namespace, and the accepted policy neither rewrites
      // those pins nor cascades the move, so there is no legal one-object move to
      // perform — the request is refused rather than silently ignored.
      if (draft.namespaceId !== owner.namespaceId) {
        throw lifecycleConflict("Published derived metrics cannot move between namespaces");
      }
      await lockNamespaceMutationScopeUsing(tx, {
        nameLocks: [
          { kind: "derived_metric", namespaceId: owner.namespaceId, name: draft.name },
          { kind: "derived_metric", namespaceId: owner.namespaceId, name: owner.name },
        ],
        namespaceIds: [owner.namespaceId],
        sourceDefinitionIds: draft.inputs.map((source) => source.sourceDefinitionId),
        mutation: { kind: "derived_metric", definitionId },
      });
      await assertLiveNamespaceUsing(tx, owner.namespaceId);
      await authorize?.(tx, [owner.namespaceId]);
      await assertPublishable(tx, draft);
      const [current] = await tx
        .select(VERSION_COLUMNS)
        .from(derivedMetricVersions)
        .innerJoin(
          derivedMetricDefinitions,
          and(
            eq(derivedMetricDefinitions.id, derivedMetricVersions.definitionId),
            eq(derivedMetricDefinitions.revision, expectedRevision),
            isNull(derivedMetricDefinitions.deletedAt),
          ),
        )
        .where(and(eq(derivedMetricVersions.definitionId, definitionId), eq(derivedMetricVersions.isCurrent, true)))
        .for("update");
      if (!current) {
        const [exists] = await tx
          .select({ id: derivedMetricDefinitions.id })
          .from(derivedMetricDefinitions)
          .where(and(eq(derivedMetricDefinitions.id, definitionId), isNull(derivedMetricDefinitions.deletedAt)));
        if (!exists) throw notFound("Derived metric");
        throw conflict("Derived metric was changed by another request");
      }

      const currentInputs = await tx
        .select(INPUT_COLUMNS)
        .from(derivedMetricInputs)
        .where(eq(derivedMetricInputs.derivedVersionId, current.id))
        .orderBy(asc(derivedMetricInputs.slot));
      const driver = currentInputs.find((row) => row.id === current.driverInputId);
      if (!driver) throw new Error(`equation version ${current.id} has no driver input row`);

      const versionCreated =
        persistedVersionSignature({
          driverSlot: driver.slot,
          outputDimensions: current.outputDimensions,
          formulaAst: current.formulaAst,
          calculations: current.calculations,
          outputUnit: current.outputUnit,
          inputs: currentInputs.map(inputView),
        }) !== derivedVersionSignature(draft);

      const [definition] = await tx
        .update(derivedMetricDefinitions)
        .set({
          name: draft.name,
          description: draft.description,
          enabled: draft.enabled,
          revision: sql`${derivedMetricDefinitions.revision} + 1`,
          updatedAt: new Date(),
        })
        .where(and(eq(derivedMetricDefinitions.id, definitionId), eq(derivedMetricDefinitions.revision, expectedRevision)))
        .returning({ revision: derivedMetricDefinitions.revision });
      if (!definition) throw conflict("Derived metric was changed by another request");

      if (!versionCreated) {
        return {
          definitionId,
          sourceVersionId: current.id,
          version: current.version,
          revision: definition.revision,
          versionCreated: false,
        };
      }
      await tx
        .update(derivedMetricVersions)
        .set({ isCurrent: false })
        .where(eq(derivedMetricVersions.id, current.id));
      const sourceVersionId = await insertVersion(tx, definitionId, current.version + 1, draft);
      return {
        definitionId,
        sourceVersionId,
        version: current.version + 1,
        revision: definition.revision,
        versionCreated: true,
      };
    }),
  );
}

async function updateMetadataUsing(
  database: Database,
  definitionId: string,
  expectedRevision: number,
  values: { enabled?: boolean; deletedAt?: Date },
  authorize?: DefinitionAuthorization,
): Promise<DerivedMetricMutationResult> {
  return database.transaction(async (tx) => {
    const [owner] = await tx
      .select({ namespaceId: derivedMetricDefinitions.namespaceId })
      .from(derivedMetricDefinitions)
      .where(and(eq(derivedMetricDefinitions.id, definitionId), isNull(derivedMetricDefinitions.deletedAt)))
      .for("update");
    if (!owner) throw notFound("Derived metric");
    await lockNamespaceMutationScopeUsing(tx, {
      namespaceIds: [owner.namespaceId],
      mutation: { kind: "derived_metric", definitionId },
    });
    await assertLiveNamespaceUsing(tx, owner.namespaceId);
    await authorize?.(tx, [owner.namespaceId]);
    const [definition] = await tx
      .update(derivedMetricDefinitions)
      .set({ ...values, revision: sql`${derivedMetricDefinitions.revision} + 1`, updatedAt: new Date() })
      .where(
        and(
          eq(derivedMetricDefinitions.id, definitionId),
          eq(derivedMetricDefinitions.revision, expectedRevision),
          isNull(derivedMetricDefinitions.deletedAt),
        ),
      )
      .returning({ revision: derivedMetricDefinitions.revision });
    if (!definition) throw conflict("Derived metric is missing, stale, or already deleted");
    const [current] = await tx
      .select({ id: derivedMetricVersions.id, version: derivedMetricVersions.version })
      .from(derivedMetricVersions)
      .where(and(eq(derivedMetricVersions.definitionId, definitionId), eq(derivedMetricVersions.isCurrent, true)));
    if (!current) throw new Error(`Equation definition ${definitionId} has no current version`);
    return {
      definitionId,
      sourceVersionId: current.id,
      version: current.version,
      revision: definition.revision,
      versionCreated: false,
    };
  });
}

export function setDerivedMetricEnabledUsing(
  database: Database,
  definitionId: string,
  enabled: boolean,
  expectedRevision: number,
  authorize?: DefinitionAuthorization,
): Promise<DerivedMetricMutationResult> {
  return updateMetadataUsing(database, definitionId, expectedRevision, { enabled }, authorize);
}

export function softDeleteDerivedMetricUsing(
  database: Database,
  definitionId: string,
  expectedRevision: number,
  authorize?: DefinitionAuthorization,
): Promise<DerivedMetricMutationResult> {
  return updateMetadataUsing(database, definitionId, expectedRevision, { enabled: false, deletedAt: new Date() }, authorize);
}

// ---------------------------------------------------------------------------
// Ambient-connection wrappers
// ---------------------------------------------------------------------------

export function listDerivedMetrics(options: { namespaceId: string; includeHistory?: boolean }) {
  return listDerivedMetricsUsing(getDb(), options);
}

export function getDerivedMetric(definitionId: string, includeHistory = false) {
  return getDerivedMetricUsing(getDb(), definitionId, includeHistory);
}

export function resolveDerivedMetricVersion(
  namespaceId: string,
  definitionId: string,
  selection: { mode: "current" } | { mode: "number"; number: number },
) {
  return resolveDerivedMetricVersionUsing(getDb(), namespaceId, definitionId, selection);
}

export function createDerivedMetric(draft: DerivedMetricDraft, authorize?: DefinitionAuthorization) {
  return createDerivedMetricUsing(getDb(), draft, authorize);
}

export function updateDerivedMetric(
  definitionId: string,
  expectedRevision: number,
  draft: DerivedMetricDraft,
  authorize?: DefinitionAuthorization,
) {
  return updateDerivedMetricUsing(getDb(), definitionId, expectedRevision, draft, authorize);
}

export function setDerivedMetricEnabled(
  definitionId: string,
  enabled: boolean,
  expectedRevision: number,
  authorize?: DefinitionAuthorization,
) {
  return setDerivedMetricEnabledUsing(getDb(), definitionId, enabled, expectedRevision, authorize);
}

export function softDeleteDerivedMetric(
  definitionId: string,
  expectedRevision: number,
  authorize?: DefinitionAuthorization,
) {
  return softDeleteDerivedMetricUsing(getDb(), definitionId, expectedRevision, authorize);
}

export function dependencyStatus(derivedVersionId: string) {
  return dependencyStatusUsing(getDb(), derivedVersionId);
}
