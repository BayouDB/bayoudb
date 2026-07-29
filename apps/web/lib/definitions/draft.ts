import type { DefinitionDraft } from "../db/definition-commands";
import type { DefinitionDescriptor, KeyBindingEntry } from "../db/metadata-types";
import { validationError } from "../errors/application-error";

function string(value: unknown, field: string, optional = false): string {
  if (typeof value !== "string" || (!optional && !value.trim())) throw validationError({ [field]: [optional ? "must be a string" : "must be a non-empty string"] });
  return value;
}

/**
 * Shape-check the association list. This is the transport boundary, so it only
 * establishes that the JSON is the right *kind* of thing; whether a bound path
 * is a key selector of that descriptor, whether a number is canonical, and the
 * combination cap are all decided in `normalizeDraft`/`assertScheduling`, which
 * can see the descriptor row.
 */
function descriptorAssociations(value: unknown): DefinitionDescriptor[] {
  if (!Array.isArray(value)) throw validationError({ descriptors: ["must be an array of descriptor associations"] });
  return value.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw validationError({ [`descriptors.${index}`]: ["must be an object"] });
    const association = item as Record<string, unknown>;
    const descriptorId = string(association.descriptorId, `descriptors.${index}.descriptorId`);
    // Absent and null both mean unbound, and both must produce a value with no
    // `keyBinding` property at all rather than one holding null.
    if (association.keyBinding === undefined || association.keyBinding === null) return { descriptorId };
    if (!Array.isArray(association.keyBinding)) throw validationError({ [`descriptors.${index}.keyBinding`]: ["must be an array of bound paths"] });
    const keyBinding = association.keyBinding.map((rawEntry, entryIndex): KeyBindingEntry => {
      const entryKey = `descriptors.${index}.keyBinding.${entryIndex}`;
      if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) throw validationError({ [entryKey]: ["must be an object"] });
      const entry = rawEntry as Record<string, unknown>;
      if (!Array.isArray(entry.values)) throw validationError({ [`${entryKey}.values`]: ["must be an array of tagged scalars"] });
      return { path: string(entry.path, `${entryKey}.path`), values: entry.values as KeyBindingEntry["values"] };
    });
    return { descriptorId, keyBinding };
  });
}

export function parseDefinitionDraft(value: unknown): DefinitionDraft {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw validationError({ body: ["must be a definition object"] });
  const body = value as Record<string, unknown>;
  if (typeof body.enabled !== "boolean") throw validationError({ enabled: ["must be a boolean"] });
  if (body.valueType !== "numeric" && body.valueType !== "string") throw validationError({ valueType: ["must be numeric or string"] });
  if (!Number.isSafeInteger(body.granularitySeconds) || (body.granularitySeconds as number) < 1) throw validationError({ granularitySeconds: ["must be a positive integer"] });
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
    descriptors: descriptorAssociations(body.descriptors),
    valueExpression: string(body.valueExpression, "valueExpression"),
    filterExpression: body.filterExpression == null ? null : string(body.filterExpression, "filterExpression", true),
    valueType: body.valueType,
    granularitySeconds: body.granularitySeconds as number,
    labels,
    timestampSource,
  };
}
