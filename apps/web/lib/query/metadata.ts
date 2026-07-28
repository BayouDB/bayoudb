import "server-only";

import { and, asc, eq, isNull } from "drizzle-orm";

import { getDb, type Database } from "../db/client";
import { metricDefinitions, metricDefinitionVersions } from "../db/schema";
import type { QueryRequest } from "./contract";
import type { ResolvedMetricVersion } from "./types";

export async function resolveMetricVersionsUsing(
  database: Database,
  request: Pick<QueryRequest, "definitionId" | "version">,
): Promise<ResolvedMetricVersion[]> {
  const explicit = request.version.mode === "number";
  const conditions = [eq(metricDefinitions.id, request.definitionId)];
  if (!explicit) conditions.push(isNull(metricDefinitions.deletedAt));
  if (request.version.mode === "current") conditions.push(eq(metricDefinitionVersions.isCurrent, true));
  if (request.version.mode === "number") conditions.push(eq(metricDefinitionVersions.version, request.version.number));

  return database
    .select({
      definitionId: metricDefinitions.id,
      metricId: metricDefinitionVersions.id,
      version: metricDefinitionVersions.version,
      valueType: metricDefinitionVersions.valueType,
      granularitySeconds: metricDefinitionVersions.granularitySeconds,
      labels: metricDefinitionVersions.labels,
    })
    .from(metricDefinitions)
    .innerJoin(metricDefinitionVersions, eq(metricDefinitionVersions.definitionId, metricDefinitions.id))
    .where(and(...conditions))
    .orderBy(asc(metricDefinitionVersions.version));
}

export function resolveMetricVersions(request: Pick<QueryRequest, "definitionId" | "version">) {
  return resolveMetricVersionsUsing(getDb(), request);
}
