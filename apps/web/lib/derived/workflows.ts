import { currentTenantId } from "@/lib/db/client";
import "server-only";

import { and, eq, inArray } from "drizzle-orm";

import { DERIVED_CLICKHOUSE_BUDGET, executeClickHouseQuery } from "../clickhouse/client";
import { getDb, type Database } from "../db/client";
import {
  getDerivedMetric,
  getDerivedMetricUsing,
  type DerivedMetricAuthoringView,
} from "../db/derived";
import { metricDefinitionVersions } from "../db/schema";
import { conflict, validationError, type FieldErrors } from "../errors/application-error";
import { buildDerivedQuery } from "../query/derived-sql";
import {
  invalidateDriverAlignment,
  normalizeDerivedDraft,
  parseDerivedMetricDraft,
  parseDerivedPreviewQuery,
  type DerivedMetricDraft,
} from "./draft";
import {
  mapPreviewRows,
  parsePreviewJsonEachRow,
  resolveDraftForPreviewUsing,
  validateDraftUsing,
  type DerivedPreviewStage,
} from "./preview";

export async function previewDerivedMetricUsing(
  database: Database,
  input: { stage: unknown; draft: unknown; query: unknown },
) {
  if (input.stage !== "alignment" && input.stage !== "calculation") {
    throw validationError({ stage: ["must be alignment or calculation"] });
  }
  const stage: DerivedPreviewStage = input.stage;
  const draft = parseDerivedMetricDraft(input.draft);
  const query = parseDerivedPreviewQuery(input.query);
  const { diagnostics } = await validateDraftUsing(
    database,
    draft,
    stage === "alignment" ? "alignment_preview" : "calculation_preview",
  );
  if (diagnostics.length) {
    const fields: FieldErrors = {};
    for (const diagnostic of diagnostics) {
      (fields[diagnostic.field] ??= []).push(diagnostic.message);
    }
    throw validationError(fields);
  }

  const version = await resolveDraftForPreviewUsing(database, draft);
  const built = buildDerivedQuery(
    version,
    {
      namespaceId: version.namespaceId,
      definitionId: version.definitionId,
      version: { mode: "current" },
      ...query,
    },
    stage === "alignment" ? "alignment_preview" : "preview", currentTenantId(),
  );
  const raw = parsePreviewJsonEachRow(
    await executeClickHouseQuery(
      built.sql,
      built.parameters,
      undefined,
      DERIVED_CLICKHOUSE_BUDGET,
    ),
  );
  if (raw.length > query.pointLimit) {
    throw validationError({
      pointLimit: [`the selected range produces more than ${query.pointLimit} preview rows`],
    });
  }

  const rows = mapPreviewRows(version, raw, stage);
  const series = new Set(rows.map((row) => JSON.stringify(row.labels)));
  if (series.size > query.seriesLimit) {
    throw validationError({
      seriesLimit: [`the selected range produces more than ${query.seriesLimit} series`],
    });
  }

  const columns = [...version.inputs]
    .sort((left, right) => left.slot - right.slot)
    .map((entry) => ({
      slot: entry.slot,
      alias: entry.alias,
      alignmentByDimension: entry.slot === version.driverSlot
        ? {}
        : Object.fromEntries(
          version.outputDimensions.map((dimension) => [
            dimension.name,
            entry.labelMappings.some(
              (mapping) => mapping.outputDimensionId === dimension.id,
            ) ? ("match" as const) : ("broadcast" as const),
          ]),
        ),
    }));

  if (stage === "calculation") for (const c of version.calculations ?? []) {
    const source = version.inputs.find(i => i.slot === c.inputSlots[0])!;
    columns.push({ slot: c.slot, alias: c.alias, alignmentByDimension: Object.fromEntries(version.outputDimensions.map(d => [d.name,
      source.labelMappings.some(m => m.outputDimensionId === d.id) ? "match" as const : "broadcast" as const])) });
  }
  const byInput: Record<string, { presentRows: number; totalDriverRows: number }> = {};
  for (const column of columns) {
    byInput[String(column.slot)] = {
      presentRows: rows.filter((row) => row.inputs.some(
        (entry) => entry.slot === column.slot && entry.value !== null,
      )).length,
      totalDriverRows: rows.length,
    };
  }

  if (stage === "alignment") {
    return { stage, columns, rows, coverage: { driverRows: rows.length, byInput } };
  }
  return {
    stage,
    columns,
    rows,
    coverage: {
      driverRows: rows.length,
      outputRows: (rows as { value: number | null }[])
        .filter((row) => row.value !== null).length,
      byInput,
    },
  };
}

export function previewDerivedMetric(input: {
  stage: unknown;
  draft: unknown;
  query: unknown;
}) {
  return previewDerivedMetricUsing(getDb(), input);
}

async function reviewDerivedMetricSourcesFromViewUsing(
  database: Database,
  view: DerivedMetricAuthoringView,
  revision: number,
): Promise<{ draft: DerivedMetricDraft; changedSlots: number[] }> {
  if (view.revision !== revision) {
    throw conflict(
      `Equation was modified: expected revision ${revision}, found ${view.revision}`,
    );
  }

  const definitionIds = [...new Set(
    view.currentVersion.inputs.map((input) => input.sourceDefinitionId),
  )];
  const currentRows = definitionIds.length
    ? await database
      .select({
        id: metricDefinitionVersions.id,
        definitionId: metricDefinitionVersions.definitionId,
      })
      .from(metricDefinitionVersions)
      .where(and(
        inArray(metricDefinitionVersions.definitionId, definitionIds),
        eq(metricDefinitionVersions.isCurrent, true),
      ))
    : [];
  const currentByDefinition = new Map(
    currentRows.map((row) => [row.definitionId, row.id]),
  );

  const changedSlots: number[] = [];
  const inputs = view.currentVersion.inputs.map((input) => {
    const current = currentByDefinition.get(input.sourceDefinitionId);
    const changed = current !== undefined && current !== input.sourceMetricVersionId;
    if (changed) changedSlots.push(input.slot);
    const mapped = new Set(
      input.labelMappings.map((mapping) => mapping.outputDimensionId),
    );
    return {
      slot: input.slot,
      alias: input.alias,
      sourceDefinitionId: input.sourceDefinitionId,
      sourceMetricVersionId: changed ? current : input.sourceMetricVersionId,
      aggregation: input.aggregation,
      percentileLevel: input.percentileLevel,
      aggregationConfirmed: !changed,
      filters: input.filters,
      labelMappings: changed ? [] : input.labelMappings,
      confirmedBroadcastDimensionIds: changed
        || input.slot === view.currentVersion.driverSlot
        ? []
        : view.currentVersion.outputDimensions
          .filter((dimension) => !mapped.has(dimension.id))
          .map((dimension) => dimension.id),
      missingPolicy: input.missingPolicy,
      offsetSeconds: input.offsetSeconds,
    };
  });

  const driverChanged = changedSlots.includes(view.currentVersion.driverSlot);
  const reconstructed = {
    namespaceId: view.namespaceId,
    name: view.name,
    description: view.description,
    enabled: view.enabled,
    outputUnit: view.currentVersion.outputUnit,
    inputs,
    driverSlot: view.currentVersion.driverSlot,
    outputDimensions: view.currentVersion.outputDimensions.map((dimension) => ({
      id: dimension.id,
      name: dimension.name,
      driverSourceLabelName: dimension.driverSourceLabelName,
      driverMappingConfirmed: true,
    })),
    formulaAst: view.currentVersion.formulaAst,
    calculations: view.currentVersion.calculations ?? [],
  };
  const draft = normalizeDerivedDraft(
    driverChanged ? invalidateDriverAlignment(reconstructed) : reconstructed,
  );
  return { draft, changedSlots };
}
export async function reviewDerivedMetricSourcesUsing(
  database: Database,
  definitionId: string,
  revision: number,
) {
  return reviewDerivedMetricSourcesFromViewUsing(
    database,
    await getDerivedMetricUsing(database, definitionId),
    revision,
  );
}

export async function reviewDerivedMetricSources(
  definitionId: string,
  revision: number,
) {
  return reviewDerivedMetricSourcesFromViewUsing(
    getDb(),
    await getDerivedMetric(definitionId),
    revision,
  );
}
