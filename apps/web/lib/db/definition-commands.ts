import "server-only";
import { backfillHours, queueBackfill } from "./backfills";

import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";

import { conflict, lifecycleConflict, notFound, validationError } from "../errors/application-error";
import {
  isMetricName,
  METRIC_NAME_FORMAT_MESSAGE,
  normalizeMetricName,
} from "../validation/metric-name";
import { parseRowSource } from "../validation/row-source";
import { normalizeStaticPath } from "../validation/static-path";
import { withCatalogConstraints } from "./catalog-constraints";
import { lockNamespaceMutationScopeUsing } from "./catalog-locks";
import type { Database, DatabaseTransaction } from "./client";
import { isTaggedScalar } from "./descriptors";
import {
  isKeySelector,
  MAX_BINDING_COMBINATIONS,
  type DefinitionDescriptor,
  type DescriptorSelector,
  type KeyBindingEntry,
  type RowSource,
  type ScopedLabelDeclaration,
  type TaggedScalar,
  type TimestampSource,
} from "./metadata-types";
import { assertLiveNamespaceUsing } from "./namespaces";
import {
  derivedMetricDefinitions,
  derivedMetricInputs,
  derivedMetricVersions,
  descriptors,
  metricDefinitionDescriptors,
  metricDefinitions,
  metricDefinitionVersions,
  namespaces,
} from "./schema";
import { lockSchedulingInvariant } from "./scheduling-invariant";
import { withSnapshotMutationUsing, type SnapshotMutationResult } from "./snapshot-transaction";
import {
  effectiveTimestampSource,
  timestampColumns,
  timestampIdentitiesEqual,
  timestampPoliciesEqual,
  timestampSourceFromColumns,
} from "./timestamps";
import { rowSourceColumns, rowSourceFromColumns } from "./row-sources";

export type DefinitionDraft = {
  backfillHours?: number | null;
  /**
   * The namespace this logical definition belongs to. Changing it on an edit is
   * a catalog-only move: it does not change what a stored point means, so it
   * never mints a metric version.
   */
  namespaceId: string;
  name: string;
  description?: string | null;
  enabled: boolean;
  descriptors: DefinitionDescriptor[];
  valueExpression: string;
  filterExpression?: string | null;
  valueType: "numeric" | "string";
  rowSource: RowSource;
  granularitySeconds: number;
  labels: ScopedLabelDeclaration[];
  /**
   * `null` inherits the default of every descriptor this definition is
   * scheduled through, which is only legal when those defaults agree exactly.
   * A non-null value is a complete override and permits any combination.
   */
  timestampSource: TimestampSource | null;
};

export type DefinitionSaveResult = {
  definitionId: string;
  metricId: string;
  version: number;
  revision: number;
  breaking: boolean;
};

export type ExpressionValidator = (valueExpression: string, filterExpression: string | null, rowSourceExpression: string | null) => void | Promise<void>;
export type DefinitionAuthorization = (
  tx: DatabaseTransaction,
  namespaceIds: readonly string[],
) => Promise<void>;
type DefinitionAfterCreate = (
  tx: DatabaseTransaction,
  draft: DefinitionDraft,
  result: DefinitionSaveResult,
) => Promise<void>;

/**
 * A stable identity for one tagged scalar, used only to detect duplicates
 * within a value set. Type-tagged so `{"type":"string","value":"1"}` and
 * `{"type":"number","value":"1"}` stay two distinct bindings, exactly as they
 * are two distinct entries in the event catalog and two distinct sample keys.
 */
function scalarIdentity(scalar: TaggedScalar): string {
  return scalar.type === "null" ? "null" : `${scalar.type}:${JSON.stringify(scalar.value)}`;
}

/**
 * Normalize one association's optional index binding.
 *
 * Absence is the encoding for "every value on that descriptor's index", so a
 * missing or explicitly null `keyBinding` returns a bare `{ descriptorId }`
 * rather than a property holding null — the same reason a key selector persists
 * with no `expected` property at all.
 *
 * Whether each bound path is a *key* selector of that descriptor cannot be
 * answered here; it needs the descriptor row and is enforced in
 * `assertScheduling`, inside the mutation transaction.
 */
function normalizeAssociation(
  input: DefinitionDescriptor,
  index: number,
  fields: Record<string, string[]>,
): DefinitionDescriptor {
  const key = `descriptors.${index}`;
  if (!input || typeof input !== "object" || typeof input.descriptorId !== "string" || !input.descriptorId) {
    fields[`${key}.descriptorId`] = ["must be a descriptor ID"];
    return { descriptorId: "" };
  }
  const descriptorId = input.descriptorId;
  if (input.keyBinding === undefined || input.keyBinding === null) return { descriptorId };
  if (!Array.isArray(input.keyBinding) || input.keyBinding.length === 0) {
    fields[`${key}.keyBinding`] = ["must be a non-empty array of bound paths"];
    return { descriptorId };
  }

  const paths = new Set<string>();
  let combinations = 1;
  const keyBinding = input.keyBinding.map((entry, entryIndex): KeyBindingEntry => {
    const entryKey = `${key}.keyBinding.${entryIndex}`;
    if (!entry || typeof entry !== "object") {
      fields[entryKey] = ["must be a bound path object"];
      return { path: "", values: [] };
    }
    const path = normalizeStaticPath(entry.path, `${entryKey}.path`);
    if (paths.has(path)) fields[`${entryKey}.path`] = ["must be bound at most once"];
    paths.add(path);
    if (!Array.isArray(entry.values) || entry.values.length === 0) {
      fields[`${entryKey}.values`] = ["must be a non-empty array of tagged scalars"];
      return { path, values: [] };
    }
    const seen = new Set<string>();
    const values = entry.values.map((value, valueIndex): TaggedScalar => {
      if (!isTaggedScalar(value)) {
        // Numbers arrive as canonical decimal text; a JavaScript number here
        // would have already lost digits before validation could object.
        fields[`${entryKey}.values.${valueIndex}`] = ["must be a tagged scalar with a canonical value"];
        return { type: "null" };
      }
      const identity = scalarIdentity(value);
      if (seen.has(identity)) fields[`${entryKey}.values.${valueIndex}`] = ["must be unique within the path"];
      seen.add(identity);
      return value;
    });
    combinations *= values.length;
    return { path, values };
  });

  // The engine expands this cross product into one hash per accepted
  // combination at index build time, so the cap is what keeps index
  // construction bounded rather than a matter of taste.
  if (combinations > MAX_BINDING_COMBINATIONS) {
    fields[`${key}.keyBinding`] = [`must not exceed ${MAX_BINDING_COMBINATIONS} value combinations`];
  }
  return { descriptorId, keyBinding };
}

export function normalizeDraft(input: DefinitionDraft, labelBudget = 32 * 1024): DefinitionDraft {
  const fields: Record<string, string[]> = {};
  const name = typeof input.name === "string" ? normalizeMetricName(input.name) : "";
  if (!name) fields.name = ["must be a non-empty string"];
  else if (!isMetricName(name)) fields.name = [METRIC_NAME_FORMAT_MESSAGE];
  if (!Number.isSafeInteger(input.granularitySeconds) || input.granularitySeconds <= 0) {
    fields.granularitySeconds = ["must be a positive integer"];
  }
  const valueExpression = typeof input.valueExpression === "string" ? input.valueExpression.trim() : "";
  if (!valueExpression) fields.valueExpression = ["must be a non-empty expression"];
  const associations = Array.isArray(input.descriptors)
    ? input.descriptors.map((association, index) => normalizeAssociation(association, index, fields))
    : [];
  if (!Array.isArray(input.descriptors)) {
    fields.descriptors = ["must be an array of descriptor associations"];
  } else if (new Set(associations.map(({ descriptorId }) => descriptorId)).size !== associations.length) {
    fields.descriptors = ["must associate each descriptor at most once"];
  }
  let rowSource: RowSource = { kind: "event" };
  if (!input.rowSource || typeof input.rowSource !== "object") {
    fields.rowSource = ["must be an event or array row source"];
  } else if (input.rowSource.kind === "event") {
    rowSource = { kind: "event" };
  } else if (input.rowSource.kind === "array") {
    rowSource = parseRowSource(input.rowSource);
  } else {
    fields.rowSource = ["must be an event or array row source"];
  }
  const names = new Set<string>();
  const labels: ScopedLabelDeclaration[] = Array.isArray(input.labels) ? input.labels.map((label, index) => {
    const labelName = typeof label.name === "string" ? label.name.trim() : "";
    if (!labelName) fields[`labels.${index}.name`] = ["must be non-empty"];
    if (names.has(labelName)) fields[`labels.${index}.name`] = ["must be unique"];
    names.add(labelName);
    const source = label.source === "event" || label.source === "item" ? label.source : null;
    if (source === null) fields[`labels.${index}.source`] = ["must be event or item"];
    if (source === "item" && rowSource.kind !== "array") {
      fields[`labels.${index}.source`] = ["item labels require an array row source"];
    }
    return {
      name: labelName,
      path: normalizeStaticPath(label.path, `labels.${index}.path`),
      source: source ?? "event",
    };
  }) : [];
  if (!Array.isArray(input.labels)) fields.labels = ["must be an array"];
  else if (Buffer.byteLength(JSON.stringify(labels)) > labelBudget) {
    fields.labels = [`normalized label declarations must fit in ${labelBudget} UTF-8 bytes`];
  }
  // `null` is a first-class value here, not a missing field: it is the sole
  // encoding of "inherit". Only a present, non-null value is shape-checked.
  let timestampSource = input.timestampSource ?? null;
  if (timestampSource !== null) {
    if (timestampSource.kind !== "wallClock" && timestampSource.kind !== "field") {
      fields.timestampSource = ["must be wallClock, field, or null"];
    } else if (timestampSource.kind === "field") {
      timestampSource = { ...timestampSource, path: normalizeStaticPath(timestampSource.path, "timestampSource.path") };
    }
  }
  if (Object.keys(fields).length) throw validationError(fields);
  return {
    ...input,
    name,
    valueExpression,
    filterExpression: input.filterExpression?.trim() || null,
    descriptors: associations,
    rowSource,
    labels,
    timestampSource,
  };
}


/**
 * Reject any bound path that is not a **key** selector of its descriptor.
 *
 * Binding a match selector is never harmless: the selector already pins that
 * path to one value, so a binding can only agree redundantly or contradict and
 * silently schedule nothing — a metric that stays permanently empty with no
 * error anywhere. A path the descriptor does not declare at all is the same
 * failure with less excuse.
 */
function assertBindingsMatchSelectors(
  associations: DefinitionDescriptor[],
  selectorsById: Map<string, DescriptorSelector[]>,
) {
  const fields: Record<string, string[]> = {};
  associations.forEach(({ descriptorId, keyBinding }, index) => {
    if (!keyBinding) return;
    const selectors = selectorsById.get(descriptorId);
    if (!selectors) {
      throw lifecycleConflict("Cannot bind an index on a descriptor that is missing or deleted");
    }
    keyBinding.forEach(({ path }, entryIndex) => {
      const selector = selectors.find((candidate) => candidate.path === path);
      if (!selector) {
        fields[`descriptors.${index}.keyBinding.${entryIndex}.path`] = ["is not a selector of that descriptor"];
      } else if (!isKeySelector(selector)) {
        fields[`descriptors.${index}.keyBinding.${entryIndex}.path`] = ["is a match selector, whose value is already pinned"];
      }
    });
  });
  if (Object.keys(fields).length) throw validationError(fields);
}

/**
 * The descriptor rows one draft is scheduled through, with their defaults.
 * Returned rather than discarded so the caller can reuse exactly the rows the
 * scheduling rules were checked against for the breaking-change decision — a
 * second query could see a different descriptor edit.
 */
type SelectedDescriptor = { id: string; enabled: boolean; timestampDefault: TimestampSource };

async function assertScheduling(
  tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
  draft: DefinitionDraft,
): Promise<SelectedDescriptor[]> {
  const descriptorIds = draft.descriptors.map(({ descriptorId }) => descriptorId);
  // One round trip covers every rule below. `selectors` and the timestamp
  // default ride along because binding validation and inheritance resolution
  // both need them, and a second query would only widen the window in which a
  // descriptor edit could interleave.
  const rows = descriptorIds.length
    ? await tx
      .select({
        id: descriptors.id,
        selectors: descriptors.selectors,
        enabled: descriptors.enabled,
        timestampSource: descriptors.timestampSource,
        timestampPath: descriptors.timestampPath,
        timestampEncoding: descriptors.timestampEncoding,
        timestampFailurePolicy: descriptors.timestampFailurePolicy,
      })
      .from(descriptors)
      .where(and(
        inArray(descriptors.id, descriptorIds),
        isNull(descriptors.deletedAt),
      ))
    : [];

  // Deliberately before the `enabled` early return: a disabled draft carrying an
  // invalid binding would otherwise pass here and fail only when someone later
  // flips it on, far from the authoring that produced it.
  assertBindingsMatchSelectors(draft.descriptors, new Map(rows.map((row) => [row.id, row.selectors])));

  const selected = rows.map((row): SelectedDescriptor => {
    const timestampDefault = timestampSourceFromColumns(row, `descriptor ${row.id}`);
    if (timestampDefault === null) throw new Error(`descriptor ${row.id} has no timestamp default`);
    return { id: row.id, enabled: row.enabled, timestampDefault };
  });

  // Checked for disabled drafts too, exactly as binding validation is: an
  // unresolvable inheritance is a property of the draft, not of when it runs, and
  // discovering it only at enable time is discovering it far from the authoring.
  assertResolvableTimestamp(draft.timestampSource, selected);

  if (!draft.enabled) return selected;
  if (descriptorIds.length === 0) {
    throw lifecycleConflict("Enabled definitions require at least one active descriptor");
  }
  const active = selected.filter((row) => row.enabled);
  if (active.length === 0) {
    throw lifecycleConflict("Enabled definitions require at least one active descriptor");
  }
  if (active.length !== new Set(descriptorIds).size) {
    throw lifecycleConflict("One or more selected descriptors are missing or disabled");
  }
  return selected;
}

/**
 * A definition is evaluated once per event, so an inheriting metric reached
 * through several descriptors has one timestamp policy or none at all.
 *
 * The full policy must match, failure policy included: two descriptors that
 * agree on the field but disagree on whether an unparseable timestamp falls
 * back or rejects would give one metric two different outcomes for the same
 * event. Adding descriptor precedence would silently choose; the operator sets
 * an explicit override instead, which permits any combination.
 */
function assertResolvableTimestamp(
  override: TimestampSource | null,
  selected: readonly SelectedDescriptor[],
) {
  if (override !== null) return;
  const [first, ...rest] = selected;
  if (first === undefined) return;
  if (rest.some((row) => !timestampPoliciesEqual(first.timestampDefault, row.timestampDefault))) {
    throw validationError({
      timestampSource: ["Select an override because the chosen descriptors have different timestamp defaults."],
    });
  }
}
/**
 * Whether an edit changes what a stored point *means* and therefore has to mint
 * a new metric identity.
 *
 * The timestamp half has three cases and they are all identity changes for the
 * same reason — the effective source/path/encoding differs from what produced
 * the existing points:
 *
 *  - setting or removing an override, because the metric switches between its
 *    own policy and its descriptors';
 *  - changing an override's source, path, or encoding;
 *  - re-associating an *inheriting* definition to descriptors whose common
 *    default has a different source/path/encoding.
 *
 * A failure-policy-only change is excluded throughout: it decides what happens
 * to an event whose timestamp cannot be read, not what an already-stored point
 * means.
 */
function identityChanged(current: {
  valueExpression: string;
  valueType: "numeric" | "string";
  rowSourceKind: "event" | "array";
  rowSourceExpression: string | null;
  labels: ScopedLabelDeclaration[];
  granularitySeconds: number;
  timestampSource: "wall_clock" | "field" | null;
  timestampPath: string | null;
  timestampEncoding: "epoch_seconds" | "epoch_millis" | "iso8601" | null;
  timestampFailurePolicy: "wall_clock_fallback" | "reject_output" | null;
}, currentDescriptorDefaults: readonly TimestampSource[], draft: DefinitionDraft, draftDescriptorDefaults: readonly TimestampSource[]): boolean {
  const currentOverride = timestampSourceFromColumns(current, "current metric version");
  // Both sides resolve through the same helper the snapshot uses, so the
  // breaking decision is made on exactly the policy the engine would receive.
  // Conflicts are impossible here: `assertScheduling` already rejected them.
  const currentEffective = effectiveTimestampSource(currentOverride, currentDescriptorDefaults);
  const draftEffective = effectiveTimestampSource(draft.timestampSource, draftDescriptorDefaults);
  const overrideGainedOrLost = (currentOverride === null) !== (draft.timestampSource === null);
  const currentRowSource = rowSourceFromColumns(current, "current metric version");
  return current.valueExpression !== draft.valueExpression
    || current.valueType !== draft.valueType
    || JSON.stringify(currentRowSource) !== JSON.stringify(draft.rowSource)
    || JSON.stringify(current.labels) !== JSON.stringify(draft.labels)
    || overrideGainedOrLost
    || !timestampIdentitiesEqual(currentEffective, draftEffective)
    || draft.granularitySeconds < current.granularitySeconds;
}

async function replaceAssociations(
  tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
  definitionId: string,
  associations: DefinitionDescriptor[],
) {
  await tx.delete(metricDefinitionDescriptors).where(eq(metricDefinitionDescriptors.definitionId, definitionId));
  if (associations.length) {
    await tx.insert(metricDefinitionDescriptors).values(
      // An unbound association stores SQL NULL, not a JSON null and not an empty
      // array: the check constraint rejects an empty array precisely so "no
      // binding" has exactly one representation.
      associations.map(({ descriptorId, keyBinding }) => ({ definitionId, descriptorId, keyBinding: keyBinding ?? null })),
    );
  }
}

/**
 * The timestamp defaults of the descriptors a definition is associated with
 * *right now*. Deleted descriptors are excluded, matching what the snapshot
 * would have resolved through, so a stale association cannot make an edit look
 * breaking.
 */
async function currentAssociationDefaults(
  tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
  definitionId: string,
): Promise<TimestampSource[]> {
  const rows = await tx
    .select({
      id: descriptors.id,
      timestampSource: descriptors.timestampSource,
      timestampPath: descriptors.timestampPath,
      timestampEncoding: descriptors.timestampEncoding,
      timestampFailurePolicy: descriptors.timestampFailurePolicy,
    })
    .from(metricDefinitionDescriptors)
    .innerJoin(descriptors, and(
      eq(descriptors.id, metricDefinitionDescriptors.descriptorId),
      isNull(descriptors.deletedAt),
    ))
    .where(eq(metricDefinitionDescriptors.definitionId, definitionId));
  return rows.map((row) => {
    const source = timestampSourceFromColumns(row, `descriptor ${row.id}`);
    if (source === null) throw new Error(`descriptor ${row.id} has no timestamp default`);
    return source;
  });
}

/**
 * Refuse a namespace move for a base definition any derived version has ever
 * pinned. The accepted policy is guarded and non-cascading: moving this row
 * alone would leave a retained derived version pinning a source in another
 * namespace, and the alternatives — rewriting immutable pins or dragging every
 * dependent along — are both worse than saying no. A soft-deleted derived owner
 * still counts, because its retained versions remain resolvable by number.
 */
async function assertNotPinnedByDerivedMetric(
  tx: DatabaseTransaction,
  definitionId: string,
): Promise<void> {
  const dependents = await tx
    .selectDistinct({
      definitionId: derivedMetricDefinitions.id,
      name: derivedMetricDefinitions.name,
      namespaceId: derivedMetricDefinitions.namespaceId,
      namespaceName: namespaces.name,
    })
    .from(derivedMetricInputs)
    .innerJoin(derivedMetricVersions, eq(derivedMetricVersions.id, derivedMetricInputs.derivedVersionId))
    .innerJoin(derivedMetricDefinitions, eq(derivedMetricDefinitions.id, derivedMetricVersions.definitionId))
    .innerJoin(namespaces, eq(namespaces.id, derivedMetricDefinitions.namespaceId))
    .where(eq(derivedMetricInputs.sourceDefinitionId, definitionId))
    .orderBy(asc(derivedMetricDefinitions.name), asc(derivedMetricDefinitions.id));
  if (!dependents.length) return;
  throw lifecycleConflict("Cannot move a metric that is pinned by a derived metric", {
    dependents: dependents.map((dependent) => ({
      definitionId: dependent.definitionId,
      name: dependent.name,
      namespaceId: dependent.namespaceId,
      namespaceName: dependent.namespaceName,
      qualifiedName: `${dependent.namespaceName}/${dependent.name}`,
    })),
  });
}

export async function createDefinitionAggregateUsing(
  database: Database,
  input: DefinitionDraft,
  validateExpressions: ExpressionValidator,
  afterCreateOrAuthorize?: DefinitionAfterCreate | DefinitionAuthorization,
  authorize?: DefinitionAuthorization,
): Promise<SnapshotMutationResult<DefinitionSaveResult>> {
  const afterCreate = afterCreateOrAuthorize && afterCreateOrAuthorize.length >= 3
    ? afterCreateOrAuthorize as DefinitionAfterCreate
    : undefined;
  const authorizeMutation = authorize ?? (
    afterCreateOrAuthorize && afterCreateOrAuthorize.length < 3
      ? afterCreateOrAuthorize as DefinitionAuthorization
      : undefined
  );
  const lookback = backfillHours(input.backfillHours);
  if (lookback !== null && !input.enabled) throw validationError({ backfillHours: ["backfill requires an enabled new metric"] });
  const draft = normalizeDraft(input);
  await validateExpressions(draft.valueExpression, draft.filterExpression ?? null, draft.rowSource.kind === "array" ? draft.rowSource.expression : null);
  return withCatalogConstraints(() => withSnapshotMutationUsing(database, async (tx) => {
    await lockSchedulingInvariant(tx);
    await lockNamespaceMutationScopeUsing(tx, {
      nameLocks: [{ kind: "metric", namespaceId: draft.namespaceId, name: draft.name }],
      namespaceIds: [draft.namespaceId],
    });
    await assertLiveNamespaceUsing(tx, draft.namespaceId);
    await authorizeMutation?.(tx, [draft.namespaceId]);
    await assertScheduling(tx, draft);
    const [definition] = await tx.insert(metricDefinitions).values({
      namespaceId: draft.namespaceId,
      name: draft.name,
      description: draft.description ?? null,
      enabled: draft.enabled,
    }).returning({ id: metricDefinitions.id, revision: metricDefinitions.revision });
    if (!definition) throw new Error("failed to create metric definition");
    const [version] = await tx.insert(metricDefinitionVersions).values({
      definitionId: definition.id,
      version: 1,
      valueExpression: draft.valueExpression,
      filterExpression: draft.filterExpression ?? null,
      valueType: draft.valueType,
      granularitySeconds: draft.granularitySeconds,
      ...rowSourceColumns(draft.rowSource),
      labels: draft.labels,
      ...timestampColumns(draft.timestampSource),
    }).returning({ id: metricDefinitionVersions.id, version: metricDefinitionVersions.version });
    if (!version) throw new Error("failed to create metric definition version");
    await replaceAssociations(tx, definition.id, draft.descriptors);
    const result = { definitionId: definition.id, metricId: version.id, version: 1, revision: definition.revision, breaking: false };
    if (lookback !== null) await queueBackfill(tx, draft, result, lookback);
    await afterCreate?.(tx, draft, result);
    return result;
  }));
}

export async function editDefinitionAggregateUsing(
  database: Database,
  definitionId: string,
  expectedRevision: number,
  input: DefinitionDraft,
  validateExpressions: ExpressionValidator,
  authorize?: DefinitionAuthorization,
): Promise<SnapshotMutationResult<DefinitionSaveResult>> {
  if (input.backfillHours != null) throw validationError({ backfillHours: ["backfill is available only when creating a metric"] });
  const draft = normalizeDraft(input);
  await validateExpressions(draft.valueExpression, draft.filterExpression ?? null, draft.rowSource.kind === "array" ? draft.rowSource.expression : null);
  return withCatalogConstraints(() => withSnapshotMutationUsing(database, async (tx) => {
    await lockSchedulingInvariant(tx);
    // The persisted namespace decides which name locks matter and whether this
    // edit is also a move, so it is read before anything else is decided.
    const [owner] = await tx
      .select({ namespaceId: metricDefinitions.namespaceId, name: metricDefinitions.name })
      .from(metricDefinitions)
      .where(and(eq(metricDefinitions.id, definitionId), isNull(metricDefinitions.deletedAt)));
    if (!owner) throw notFound("Metric definition");
    const moving = draft.namespaceId !== owner.namespaceId;
    await lockNamespaceMutationScopeUsing(tx, {
      nameLocks: [
        { kind: "metric", namespaceId: draft.namespaceId, name: draft.name },
        { kind: "metric", namespaceId: owner.namespaceId, name: owner.name },
      ],
      namespaceIds: moving ? [owner.namespaceId, draft.namespaceId] : [owner.namespaceId],
      mutation: { kind: "metric", definitionId },
    });
    await assertLiveNamespaceUsing(tx, owner.namespaceId);
    if (moving) {
      await assertLiveNamespaceUsing(tx, draft.namespaceId);
      await assertNotPinnedByDerivedMetric(tx, definitionId);
    }
    await authorize?.(tx, moving ? [owner.namespaceId, draft.namespaceId] : [owner.namespaceId]);
    const proposed = await assertScheduling(tx, draft);
    const [current] = await tx.select({
      id: metricDefinitionVersions.id,
      version: metricDefinitionVersions.version,
      valueExpression: metricDefinitionVersions.valueExpression,
      valueType: metricDefinitionVersions.valueType,
      rowSourceKind: metricDefinitionVersions.rowSourceKind,
      rowSourceExpression: metricDefinitionVersions.rowSourceExpression,
      labels: metricDefinitionVersions.labels,
      granularitySeconds: metricDefinitionVersions.granularitySeconds,
      timestampSource: metricDefinitionVersions.timestampSource,
      timestampPath: metricDefinitionVersions.timestampPath,
      timestampEncoding: metricDefinitionVersions.timestampEncoding,
      timestampFailurePolicy: metricDefinitionVersions.timestampFailurePolicy,
    }).from(metricDefinitionVersions).innerJoin(
      metricDefinitions,
      and(
        eq(metricDefinitions.id, metricDefinitionVersions.definitionId),
        eq(metricDefinitions.revision, expectedRevision),
        isNull(metricDefinitions.deletedAt),
      ),
    ).where(and(
      eq(metricDefinitionVersions.definitionId, definitionId),
      eq(metricDefinitionVersions.isCurrent, true),
    )).for("update");
    if (!current) {
      const [exists] = await tx.select({ id: metricDefinitions.id }).from(metricDefinitions)
        .where(and(eq(metricDefinitions.id, definitionId), isNull(metricDefinitions.deletedAt)));
      if (!exists) throw notFound("Metric definition");
      throw conflict("Metric definition was changed by another request");
    }
    // Read the *current* associations before `replaceAssociations` overwrites
    // them: for an inheriting definition, re-pointing it at descriptors whose
    // common default reads a different field changes what its stored points
    // mean, and after the replace that comparison is no longer available.
    const currentDescriptorDefaults = await currentAssociationDefaults(tx, definitionId);
    const breaking = identityChanged(
      current,
      currentDescriptorDefaults,
      draft,
      proposed.map(({ timestampDefault }) => timestampDefault),
    );
    const [definition] = await tx.update(metricDefinitions).set({
      // A move is catalog-only. It is set here, alongside the name, precisely
      // because it does not participate in `identityChanged`: relabelling where a
      // metric is filed cannot change what one of its stored points means.
      namespaceId: draft.namespaceId,
      name: draft.name,
      description: draft.description ?? null,
      enabled: draft.enabled,
      revision: sql`${metricDefinitions.revision} + 1`,
      updatedAt: new Date(),
    }).where(and(eq(metricDefinitions.id, definitionId), eq(metricDefinitions.revision, expectedRevision)))
      .returning({ revision: metricDefinitions.revision });
    if (!definition) throw conflict("Metric definition was changed by another request");

    let metricId = current.id;
    let version = current.version;
    if (breaking) {
      await tx.update(metricDefinitionVersions).set({ isCurrent: false, updatedAt: new Date() })
        .where(eq(metricDefinitionVersions.id, current.id));
      const [next] = await tx.insert(metricDefinitionVersions).values({
        definitionId,
        version: current.version + 1,
        valueExpression: draft.valueExpression,
        filterExpression: draft.filterExpression ?? null,
        valueType: draft.valueType,
        granularitySeconds: draft.granularitySeconds,
        ...rowSourceColumns(draft.rowSource),
        labels: draft.labels,
        ...timestampColumns(draft.timestampSource),
      }).returning({ id: metricDefinitionVersions.id, version: metricDefinitionVersions.version });
      if (!next) throw new Error("failed to create metric definition version");
      metricId = next.id;
      version = next.version;
    } else {
      await tx.update(metricDefinitionVersions).set({
        filterExpression: draft.filterExpression ?? null,
        granularitySeconds: draft.granularitySeconds,
        timestampFailurePolicy: timestampColumns(draft.timestampSource).timestampFailurePolicy,
        updatedAt: new Date(),
      }).where(eq(metricDefinitionVersions.id, current.id));
    }
    await replaceAssociations(tx, definitionId, draft.descriptors);
    return { definitionId, metricId, version, revision: definition.revision, breaking };
  }));
}

export async function softDeleteDefinitionUsing(
  database: Database,
  definitionId: string,
  expectedRevision: number,
  authorize?: DefinitionAuthorization,
): Promise<SnapshotMutationResult<{ definitionId: string; deletedAt: Date }>> {
  return withSnapshotMutationUsing(database, async (tx) => {
    const [owner] = await tx
      .select({ namespaceId: metricDefinitions.namespaceId })
      .from(metricDefinitions)
      .where(and(eq(metricDefinitions.id, definitionId), isNull(metricDefinitions.deletedAt)))
      .for("update");
    if (!owner) throw notFound("Metric definition");
    await lockNamespaceMutationScopeUsing(tx, {
      namespaceIds: [owner.namespaceId],
      mutation: { kind: "metric", definitionId },
    });
    await assertLiveNamespaceUsing(tx, owner.namespaceId);
    await authorize?.(tx, [owner.namespaceId]);
    const deletedAt = new Date();
    const [row] = await tx.update(metricDefinitions).set({
      enabled: false,
      deletedAt,
      revision: sql`${metricDefinitions.revision} + 1`,
      updatedAt: deletedAt,
    }).where(and(
      eq(metricDefinitions.id, definitionId),
      eq(metricDefinitions.revision, expectedRevision),
      isNull(metricDefinitions.deletedAt),
    )).returning({ definitionId: metricDefinitions.id, deletedAt: metricDefinitions.deletedAt });
    if (!row?.deletedAt) throw conflict("Metric definition is missing, stale, or already deleted");
    return { definitionId: row.definitionId, deletedAt: row.deletedAt };
  });
}
