import { and, eq, inArray } from "drizzle-orm";

import { authorizeControlRequest } from "@/lib/auth/request";
import { getDb } from "@/lib/db/client";
import { getDerivedMetric } from "@/lib/db/derived";
import { metricDefinitionVersions } from "@/lib/db/schema";
import { invalidateDriverAlignment, normalizeDerivedDraft, type DerivedMetricDraft } from "@/lib/derived/draft";
import { conflict } from "@/lib/errors/application-error";
import { controlHandler } from "@/lib/errors/http";
import { parseJsonObject, requiredRevision } from "@/lib/validation/request";

type Context = { params: Promise<{ id: string }> };

/**
 * Re-pin a `needs_review` definition's inputs onto their sources' current
 * versions and hand the result back *unpersisted*. A re-pinned input arrives
 * unconfirmed and unmapped on purpose: a new source version can change the
 * value type, the granularity, and the declared labels, so every answer the
 * operator gave about the old one has to be given again.
 */
export async function POST(request: Request, context: Context): Promise<Response> {
  return controlHandler(async () => {
    await authorizeControlRequest(request, "definitions:write", true);
    const body = await parseJsonObject(request);
    const revision = requiredRevision(body.revision);
    const { id } = await context.params;

    const view = await getDerivedMetric(id);
    if (view.revision !== revision) {
      throw conflict(`Derived metric was modified: expected revision ${revision}, found ${view.revision}`);
    }

    const definitionIds = [...new Set(view.currentVersion.inputs.map((input) => input.sourceDefinitionId))];
    const currentRows = definitionIds.length
      ? await getDb()
        .select({ id: metricDefinitionVersions.id, definitionId: metricDefinitionVersions.definitionId })
        .from(metricDefinitionVersions)
        .where(and(
          inArray(metricDefinitionVersions.definitionId, definitionIds),
          eq(metricDefinitionVersions.isCurrent, true),
        ))
      : [];
    const currentByDefinition = new Map(currentRows.map((row) => [row.definitionId, row.id]));

    const changedSlots: number[] = [];
    const inputs = view.currentVersion.inputs.map((input) => {
      const current = currentByDefinition.get(input.sourceDefinitionId);
      const changed = current !== undefined && current !== input.sourceMetricVersionId;
      if (changed) changedSlots.push(input.slot);
      const mapped = new Set(input.labelMappings.map((mapping) => mapping.outputDimensionId));
      return {
        slot: input.slot,
        alias: input.alias,
        sourceDefinitionId: input.sourceDefinitionId,
        sourceMetricVersionId: changed ? current! : input.sourceMetricVersionId,
        aggregation: input.aggregation,
        percentileLevel: input.percentileLevel,
        aggregationConfirmed: !changed,
        filters: input.filters,
        labelMappings: changed ? [] : input.labelMappings,
        // A published row records broadcast as the *absence* of a mapping, so
        // reconstructing the draft means re-deriving the confirmation.
        confirmedBroadcastDimensionIds: changed || input.slot === view.currentVersion.driverSlot
          ? []
          : view.currentVersion.outputDimensions
            .filter((dimension) => !mapped.has(dimension.id))
            .map((dimension) => dimension.id),
        missingPolicy: input.missingPolicy,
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
    };
    // Dimensions are named by the driver's own labels, so a re-pinned driver
    // invalidates the *whole* alignment — including every non-driver's answers,
    // which were given against dimensions whose driver label is now unknown.
    // One shared helper, so the browser's own driver transitions cannot
    // disagree with this route about what a driver change withdraws.
    const draft: DerivedMetricDraft = normalizeDerivedDraft(
      driverChanged ? invalidateDriverAlignment(reconstructed) : reconstructed,
    );

    return { draft, changedSlots };
  });
}
