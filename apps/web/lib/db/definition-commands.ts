import "server-only";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import { conflict, lifecycleConflict, notFound, validationError } from "../errors/application-error";
import { normalizeStaticPath } from "../validation/static-path";
import type { Database, DatabaseTransaction } from "./client";
import type { LabelDeclaration, TimestampSource } from "./metadata-types";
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
  descriptorIds: string[];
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

function normalizeDraft(input: DefinitionDraft): DefinitionDraft {
  const fields: Record<string, string[]> = {};
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) fields.name = ["must be a non-empty string"];
  if (!Number.isSafeInteger(input.granularitySeconds) || input.granularitySeconds <= 0) {
    fields.granularitySeconds = ["must be a positive integer"];
  }
  const valueExpression = typeof input.valueExpression === "string" ? input.valueExpression.trim() : "";
  if (!valueExpression) fields.valueExpression = ["must be a non-empty expression"];
  if (!Array.isArray(input.descriptorIds) || new Set(input.descriptorIds).size !== input.descriptorIds.length) {
    fields.descriptorIds = ["must contain unique descriptor IDs"];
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
    descriptorIds: [...input.descriptorIds],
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

async function assertScheduling(tx: Parameters<Parameters<Database["transaction"]>[0]>[0], draft: DefinitionDraft) {
  if (!draft.enabled) return;
  if (draft.descriptorIds.length === 0) {
    throw lifecycleConflict("Enabled definitions require at least one active descriptor");
  }
  const active = await tx
    .select({ id: descriptors.id })
    .from(descriptors)
    .where(and(
      inArray(descriptors.id, draft.descriptorIds),
      eq(descriptors.enabled, true),
      isNull(descriptors.deletedAt),
    ));
  if (active.length === 0) {
    throw lifecycleConflict("Enabled definitions require at least one active descriptor");
  }
  if (active.length !== new Set(draft.descriptorIds).size) {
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

async function replaceAssociations(tx: Parameters<Parameters<Database["transaction"]>[0]>[0], definitionId: string, descriptorIds: string[]) {
  await tx.delete(metricDefinitionDescriptors).where(eq(metricDefinitionDescriptors.definitionId, definitionId));
  if (descriptorIds.length) {
    await tx.insert(metricDefinitionDescriptors).values(
      descriptorIds.map((descriptorId) => ({ definitionId, descriptorId })),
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
    await replaceAssociations(tx, definition.id, draft.descriptorIds);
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
    await replaceAssociations(tx, definitionId, draft.descriptorIds);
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
