import type { DefinitionDraft } from "../db/definition-commands";
import { validationError } from "../errors/application-error";

function string(value: unknown, field: string, optional = false): string {
  if (typeof value !== "string" || (!optional && !value.trim())) throw validationError({ [field]: [optional ? "must be a string" : "must be a non-empty string"] });
  return value;
}

export function parseDefinitionDraft(value: unknown): DefinitionDraft {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw validationError({ body: ["must be a definition object"] });
  const body = value as Record<string, unknown>;
  if (typeof body.enabled !== "boolean") throw validationError({ enabled: ["must be a boolean"] });
  if (body.valueType !== "numeric" && body.valueType !== "string") throw validationError({ valueType: ["must be numeric or string"] });
  if (!Number.isSafeInteger(body.granularitySeconds) || (body.granularitySeconds as number) < 1) throw validationError({ granularitySeconds: ["must be a positive integer"] });
  if (!Array.isArray(body.descriptorIds) || body.descriptorIds.some((id) => typeof id !== "string")) throw validationError({ descriptorIds: ["must be an array of IDs"] });
  if (!Array.isArray(body.labels)) throw validationError({ labels: ["must be an array"] });
  const labels = body.labels.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw validationError({ [`labels.${index}`]: ["must be an object"] });
    const label = item as Record<string, unknown>;
    return { name: string(label.name, `labels.${index}.name`), path: string(label.path, `labels.${index}.path`) };
  });
  const timestamp = body.timestampSource;
  if (!timestamp || typeof timestamp !== "object" || Array.isArray(timestamp)) throw validationError({ timestampSource: ["must be an object"] });
  const source = timestamp as Record<string, unknown>;
  let timestampSource: DefinitionDraft["timestampSource"];
  if (source.kind === "wallClock") timestampSource = { kind: "wallClock" };
  else if (source.kind === "field") {
    if (source.encoding !== "epochSeconds" && source.encoding !== "epochMillis" && source.encoding !== "iso8601") throw validationError({ "timestampSource.encoding": ["is invalid"] });
    if (source.onFailure !== "wallClockFallback" && source.onFailure !== "rejectOutput") throw validationError({ "timestampSource.onFailure": ["is invalid"] });
    timestampSource = { kind: "field", path: string(source.path, "timestampSource.path"), encoding: source.encoding, onFailure: source.onFailure };
  } else throw validationError({ "timestampSource.kind": ["must be wallClock or field"] });
  return {
    name: string(body.name, "name"),
    description: body.description == null ? null : string(body.description, "description", true),
    enabled: body.enabled,
    descriptorIds: body.descriptorIds as string[],
    valueExpression: string(body.valueExpression, "valueExpression"),
    filterExpression: body.filterExpression == null ? null : string(body.filterExpression, "filterExpression", true),
    valueType: body.valueType,
    granularitySeconds: body.granularitySeconds as number,
    labels,
    timestampSource,
  };
}
