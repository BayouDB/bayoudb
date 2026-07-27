import { and, eq } from "drizzle-orm";

import { getDb, type Database } from "./client";
import type {
  LabelDeclaration,
  TimestampFailurePolicy,
  TimestampSource,
} from "./metadata-types";
import {
  metricDefinitions,
  metricDefinitionVersions,
  metricValueType,
} from "./schema";
import {
  type SnapshotMutationResult,
  withSnapshotMutationUsing,
} from "./snapshot-transaction";

type MetricValueType = (typeof metricValueType.enumValues)[number];

export type CreateMetricDefinition = {
  name: string;
  description?: string | null;
  valueExpression: string;
  filterExpression?: string | null;
  valueType: MetricValueType;
  granularitySeconds: number;
  labels: LabelDeclaration[];
  timestampSource: TimestampSource;
};

export type NonBreakingMetricDefinitionEdit = {
  name: string;
  description?: string | null;
  enabled: boolean;
  filterExpression?: string | null;
  granularitySeconds: number;
  /** Only the policy is data-compatible; source/path/encoding require a breaking edit. */
  timestampFailurePolicy?: TimestampFailurePolicy;
};

export type BreakingMetricDefinitionEdit = NonBreakingMetricDefinitionEdit & {
  valueExpression: string;
  valueType: MetricValueType;
  labels: LabelDeclaration[];
  timestampSource: TimestampSource;
};

export type MetricDefinitionMutation = {
  definitionId: string;
  metricId: string;
  version: number;
};

function validateInput(input: {
  name: string;
  granularitySeconds: number;
  valueExpression?: string;
  labels?: LabelDeclaration[];
  timestampSource?: TimestampSource;
}) {
  if (!input.name.trim()) throw new Error("metric definition name must not be empty");
  if (!Number.isSafeInteger(input.granularitySeconds) || input.granularitySeconds <= 0) {
    throw new Error("granularitySeconds must be a positive integer");
  }
  if (input.valueExpression !== undefined && !input.valueExpression.trim()) {
    throw new Error("valueExpression must not be empty");
  }
  if (input.labels) {
    const names = new Set<string>();
    for (const label of input.labels) {
      const name = label.name.trim();
      if (!name || !label.path.trim()) {
        throw new Error("label names and paths must not be empty");
      }
      if (names.has(name)) throw new Error(`duplicate label name: ${name}`);
      names.add(name);
    }
  }
  if (input.timestampSource?.kind === "field" && !input.timestampSource.path.trim()) {
    throw new Error("timestamp field path must not be empty");
  }
}

function timestampColumns(source: TimestampSource) {
  if (source.kind === "wallClock") {
    return {
      timestampSource: "wall_clock" as const,
      timestampPath: null,
      timestampEncoding: null,
      timestampFailurePolicy: null,
    };
  }
  const encoding = {
    epochSeconds: "epoch_seconds",
    epochMillis: "epoch_millis",
    iso8601: "iso8601",
  } as const;
  const failurePolicy = {
    wallClockFallback: "wall_clock_fallback",
    rejectOutput: "reject_output",
  } as const;
  return {
    timestampSource: "field" as const,
    timestampPath: source.path.trim(),
    timestampEncoding: encoding[source.encoding],
    timestampFailurePolicy: failurePolicy[source.onFailure],
  };
}

function normalizedLabels(labels: LabelDeclaration[]): LabelDeclaration[] {
  return labels.map((label) => ({ name: label.name.trim(), path: label.path.trim() }));
}

export function createMetricDefinition(
  input: CreateMetricDefinition,
): Promise<SnapshotMutationResult<MetricDefinitionMutation>> {
  return createMetricDefinitionUsing(getDb(), input);
}

export async function createMetricDefinitionUsing(
  database: Database,
  input: CreateMetricDefinition,
): Promise<SnapshotMutationResult<MetricDefinitionMutation>> {
  validateInput(input);
  return withSnapshotMutationUsing(database, async (tx) => {
    const [definition] = await tx
      .insert(metricDefinitions)
      .values({ name: input.name.trim(), description: input.description ?? null })
      .returning({ id: metricDefinitions.id });
    if (!definition) throw new Error("failed to create metric definition");

    const [version] = await tx
      .insert(metricDefinitionVersions)
      .values({
        definitionId: definition.id,
        version: 1,
        valueExpression: input.valueExpression,
        filterExpression: input.filterExpression ?? null,
        valueType: input.valueType,
        granularitySeconds: input.granularitySeconds,
        labels: normalizedLabels(input.labels),
        ...timestampColumns(input.timestampSource),
      })
      .returning({ id: metricDefinitionVersions.id, version: metricDefinitionVersions.version });
    if (!version) throw new Error("failed to create metric definition version");
    return { definitionId: definition.id, metricId: version.id, version: version.version };
  });
}

export function editMetricDefinitionNonBreaking(
  definitionId: string,
  input: NonBreakingMetricDefinitionEdit,
): Promise<SnapshotMutationResult<MetricDefinitionMutation>> {
  return editMetricDefinitionNonBreakingUsing(getDb(), definitionId, input);
}

export async function editMetricDefinitionNonBreakingUsing(
  database: Database,
  definitionId: string,
  input: NonBreakingMetricDefinitionEdit,
): Promise<SnapshotMutationResult<MetricDefinitionMutation>> {
  validateInput(input);
  return withSnapshotMutationUsing(database, async (tx) => {
    const [definition] = await tx
      .update(metricDefinitions)
      .set({
        name: input.name.trim(),
        description: input.description ?? null,
        enabled: input.enabled,
        updatedAt: new Date(),
      })
      .where(eq(metricDefinitions.id, definitionId))
      .returning({ id: metricDefinitions.id });
    if (!definition) throw new Error("metric definition not found");

    const timestampPolicy = input.timestampFailurePolicy
      ? {
          timestampFailurePolicy:
            input.timestampFailurePolicy === "wallClockFallback"
              ? ("wall_clock_fallback" as const)
              : ("reject_output" as const),
        }
      : {};
    const [version] = await tx
      .update(metricDefinitionVersions)
      .set({
        filterExpression: input.filterExpression ?? null,
        granularitySeconds: input.granularitySeconds,
        ...timestampPolicy,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(metricDefinitionVersions.definitionId, definitionId),
          eq(metricDefinitionVersions.isCurrent, true),
        ),
      )
      .returning({ id: metricDefinitionVersions.id, version: metricDefinitionVersions.version });
    if (!version) throw new Error("current metric definition version not found");
    return { definitionId, metricId: version.id, version: version.version };
  });
}

export function editMetricDefinitionBreaking(
  definitionId: string,
  input: BreakingMetricDefinitionEdit,
): Promise<SnapshotMutationResult<MetricDefinitionMutation>> {
  return editMetricDefinitionBreakingUsing(getDb(), definitionId, input);
}

export async function editMetricDefinitionBreakingUsing(
  database: Database,
  definitionId: string,
  input: BreakingMetricDefinitionEdit,
): Promise<SnapshotMutationResult<MetricDefinitionMutation>> {
  validateInput(input);
  return withSnapshotMutationUsing(database, async (tx) => {
    const [definition] = await tx
      .update(metricDefinitions)
      .set({
        name: input.name.trim(),
        description: input.description ?? null,
        enabled: input.enabled,
        updatedAt: new Date(),
      })
      .where(eq(metricDefinitions.id, definitionId))
      .returning({ id: metricDefinitions.id });
    if (!definition) throw new Error("metric definition not found");

    const [current] = await tx
      .select({ id: metricDefinitionVersions.id, version: metricDefinitionVersions.version })
      .from(metricDefinitionVersions)
      .where(
        and(
          eq(metricDefinitionVersions.definitionId, definitionId),
          eq(metricDefinitionVersions.isCurrent, true),
        ),
      )
      .for("update");
    if (!current) throw new Error("current metric definition version not found");

    await tx
      .update(metricDefinitionVersions)
      .set({ isCurrent: false, updatedAt: new Date() })
      .where(eq(metricDefinitionVersions.id, current.id));

    const [next] = await tx
      .insert(metricDefinitionVersions)
      .values({
        definitionId,
        version: current.version + 1,
        valueExpression: input.valueExpression,
        filterExpression: input.filterExpression ?? null,
        valueType: input.valueType,
        granularitySeconds: input.granularitySeconds,
        labels: normalizedLabels(input.labels),
        ...timestampColumns(input.timestampSource),
      })
      .returning({ id: metricDefinitionVersions.id, version: metricDefinitionVersions.version });
    if (!next) throw new Error("failed to create metric definition version");
    return { definitionId, metricId: next.id, version: next.version };
  });
}
