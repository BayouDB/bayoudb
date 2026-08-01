import "server-only";

import type { Definition, Descriptor } from "@/components/console/api";
import { listDefinitionsUsing, listDescriptorsUsing } from "@/lib/db/control-queries";

export async function metricDefinitions(): Promise<Definition[]> {
  const rows = await listDefinitionsUsing();
  return rows.map((row) => ({
    id: row.id as string,
    name: row.name as string,
    description: row.description as string | null,
    enabled: row.enabled as boolean,
    revision: row.revision as number,
    metricId: row.metricId as string,
    version: row.version as number,
    valueExpression: row.valueExpression as string,
    filterExpression: row.filterExpression as string | null,
    valueType: row.valueType as Definition["valueType"],
    granularitySeconds: row.granularitySeconds as number,
    labels: row.labels as Definition["labels"],
    timestampSource: row.timestampSource as Definition["timestampSource"],
    timestampPath: row.timestampPath as string | null,
    timestampEncoding: row.timestampEncoding as Definition["timestampEncoding"],
    timestampFailurePolicy: row.timestampFailurePolicy as Definition["timestampFailurePolicy"],
    descriptors: row.descriptors,
    schedulingStatus: row.schedulingStatus as Definition["schedulingStatus"],
  }));
}

export async function metricDescriptors(): Promise<Descriptor[]> {
  const rows = await listDescriptorsUsing();
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    selectors: row.selectors,
    enabled: row.enabled,
    samplingEnabled: row.samplingEnabled,
    samplingTtlHours: row.samplingTtlHours,
    revision: row.revision,
    timestampSource: row.timestampSource,
    timestampPath: row.timestampPath,
    timestampEncoding: row.timestampEncoding,
    timestampFailurePolicy: row.timestampFailurePolicy,
    definitions: row.definitions,
  }));
}
