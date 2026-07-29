import "server-only";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import { conflict, lifecycleConflict, notFound, validationError } from "../errors/application-error";
import { normalizeStaticPath } from "../validation/static-path";
import type { Database, DatabaseTransaction } from "./client";
import { isTaggedScalar } from "./descriptors";
import {
  isKeySelector,
  MAX_BINDING_COMBINATIONS,
  type DefinitionDescriptor,
  type DescriptorSelector,
  type KeyBindingEntry,
  type LabelDeclaration,
  type TaggedScalar,
  type TimestampSource,
} from "./metadata-types";
import {
  descriptors,
  metricDefinitionDescriptors,
  metricDefinitions,
  metricDefinitionVersions,
} from "./schema";
import { lockSchedulingInvariant } from "./scheduling-invariant";
import { withSnapshotMutationUsing, type SnapshotMutationResult } from "./snapshot-transaction";

export type DefinitionDraft = {
  name: string;
  description?: string | null;
  enabled: boolean;
  descriptors: DefinitionDescriptor[];
  valueExpression: string;
  filterExpression?: string | null;
  valueType: "numeric" | "string";
  granularitySeconds: number;
  labels: LabelDeclaration[];
  timestampSource: TimestampSource;
};

export type DefinitionSaveResult = {
  definitionId: string;
  metricId: string;
  version: number;
  revision: number;
  breaking: boolean;
};

export type ExpressionValidator = (valueExpression: string, filterExpression: string | null) => void | Promise<void>;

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

function normalizeDraft(input: DefinitionDraft): DefinitionDraft {
  const fields: Record<string, string[]> = {};
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) fields.name = ["must be a non-empty string"];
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
  const names = new Set<string>();
  const labels = Array.isArray(input.labels) ? input.labels.map((label, index) => {
    const labelName = typeof label.name === "string" ? label.name.trim() : "";
    if (!labelName) fields[`labels.${index}.name`] = ["must be non-empty"];
    if (names.has(labelName)) fields[`labels.${index}.name`] = ["must be unique"];
    names.add(labelName);
    return { name: labelName, path: normalizeStaticPath(label.path, `labels.${index}.path`) };
  }) : [];
  if (!Array.isArray(input.labels)) fields.labels = ["must be an array"];
  let timestampSource = input.timestampSource;
  if (!timestampSource || (timestampSource.kind !== "wallClock" && timestampSource.kind !== "field")) {
    fields.timestampSource = ["must be wallClock or field"];
  } else if (timestampSource.kind === "field") {
    timestampSource = { ...timestampSource, path: normalizeStaticPath(timestampSource.path, "timestampSource.path") };
  }
  if (Object.keys(fields).length) throw validationError(fields);
  return {
    ...input,
    name,
    valueExpression,
    filterExpression: input.filterExpression?.trim() || null,
    descriptors: associations,
    labels,
    timestampSource,
  };
}

function timestampColumns(source: TimestampSource) {
  if (source.kind === "wallClock") return {
    timestampSource: "wall_clock" as const,
    timestampPath: null,
    timestampEncoding: null,
    timestampFailurePolicy: null,
  };
  return {
    timestampSource: "field" as const,
    timestampPath: source.path,
    timestampEncoding: ({ epochSeconds: "epoch_seconds", epochMillis: "epoch_millis", iso8601: "iso8601" } as const)[source.encoding],
    timestampFailurePolicy: ({ wallClockFallback: "wall_clock_fallback", rejectOutput: "reject_output" } as const)[source.onFailure],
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

async function assertScheduling(tx: Parameters<Parameters<Database["transaction"]>[0]>[0], draft: DefinitionDraft) {
  const descriptorIds = draft.descriptors.map(({ descriptorId }) => descriptorId);
  // One round trip covers both rules below. `selectors` rides along because
  // binding validation needs it and a second query would only widen the window
  // in which a descriptor edit could interleave.
  const rows = descriptorIds.length
    ? await tx
      .select({ id: descriptors.id, selectors: descriptors.selectors, enabled: descriptors.enabled })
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

  if (!draft.enabled) return;
  if (descriptorIds.length === 0) {
    throw lifecycleConflict("Enabled definitions require at least one active descriptor");
  }
  const active = rows.filter((row) => row.enabled);
  if (active.length === 0) {
    throw lifecycleConflict("Enabled definitions require at least one active descriptor");
  }
  if (active.length !== new Set(descriptorIds).size) {
    throw lifecycleConflict("One or more selected descriptors are missing or disabled");
  }
}

function identityChanged(current: {
  valueExpression: string;
  valueType: "numeric" | "string";
  labels: LabelDeclaration[];
  granularitySeconds: number;
  timestampSource: string;
  timestampPath: string | null;
  timestampEncoding: string | null;
}, draft: DefinitionDraft): boolean {
  const timestamp = timestampColumns(draft.timestampSource);
  return current.valueExpression !== draft.valueExpression
    || current.valueType !== draft.valueType
    || JSON.stringify(current.labels) !== JSON.stringify(draft.labels)
    || current.timestampSource !== timestamp.timestampSource
    || current.timestampPath !== timestamp.timestampPath
    || current.timestampEncoding !== timestamp.timestampEncoding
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

export async function createDefinitionAggregateUsing(
  database: Database,
  input: DefinitionDraft,
  validateExpressions: ExpressionValidator,
  afterCreate?: (tx: DatabaseTransaction, draft: DefinitionDraft, result: DefinitionSaveResult) => Promise<void>,
): Promise<SnapshotMutationResult<DefinitionSaveResult>> {
  const draft = normalizeDraft(input);
  await validateExpressions(draft.valueExpression, draft.filterExpression ?? null);
  return withSnapshotMutationUsing(database, async (tx) => {
    await lockSchedulingInvariant(tx);
    await assertScheduling(tx, draft);
    const [definition] = await tx.insert(metricDefinitions).values({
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
      labels: draft.labels,
      ...timestampColumns(draft.timestampSource),
    }).returning({ id: metricDefinitionVersions.id, version: metricDefinitionVersions.version });
    if (!version) throw new Error("failed to create metric definition version");
    await replaceAssociations(tx, definition.id, draft.descriptors);
    const result = { definitionId: definition.id, metricId: version.id, version: 1, revision: definition.revision, breaking: false };
    await afterCreate?.(tx, draft, result);
    return result;
  });
}

export async function editDefinitionAggregateUsing(
  database: Database,
  definitionId: string,
  expectedRevision: number,
  input: DefinitionDraft,
  validateExpressions: ExpressionValidator,
): Promise<SnapshotMutationResult<DefinitionSaveResult>> {
  const draft = normalizeDraft(input);
  await validateExpressions(draft.valueExpression, draft.filterExpression ?? null);
  return withSnapshotMutationUsing(database, async (tx) => {
    await lockSchedulingInvariant(tx);
    await assertScheduling(tx, draft);
    const [current] = await tx.select({
      id: metricDefinitionVersions.id,
      version: metricDefinitionVersions.version,
      valueExpression: metricDefinitionVersions.valueExpression,
      valueType: metricDefinitionVersions.valueType,
      labels: metricDefinitionVersions.labels,
      granularitySeconds: metricDefinitionVersions.granularitySeconds,
      timestampSource: metricDefinitionVersions.timestampSource,
      timestampPath: metricDefinitionVersions.timestampPath,
      timestampEncoding: metricDefinitionVersions.timestampEncoding,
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
    const breaking = identityChanged(current, draft);
    const [definition] = await tx.update(metricDefinitions).set({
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
  });
}

export async function softDeleteDefinitionUsing(
  database: Database,
  definitionId: string,
  expectedRevision: number,
): Promise<SnapshotMutationResult<{ definitionId: string; deletedAt: Date }>> {
  return withSnapshotMutationUsing(database, async (tx) => {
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
