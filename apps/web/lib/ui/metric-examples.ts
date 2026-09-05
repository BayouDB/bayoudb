import type {
  DescriptorSelector,
  DefinitionDescriptor,
} from "../db/metadata-types";
import {
  descriptorExampleMatch,
  scalarAtPath,
  scalarText,
  type DescriptorExample,
} from "./descriptor-examples";
import { keyValueFromTaggedScalar } from "./authoring-model";
import {
  payloadPaths,
  rowContextPaths,
  type PayloadPath,
} from "./payload-paths";

export function metricExampleInScope(
  json: string,
  associations: readonly DefinitionDescriptor[],
  descriptors: readonly {
    id: string;
    enabled: boolean;
    selectors: DescriptorSelector[];
  }[],
): boolean {
  return associations.some((association) => {
    const descriptor = descriptors.find(
      (d) => d.id === association.descriptorId,
    );
    if (
      !descriptor?.enabled ||
      descriptorExampleMatch(json, descriptor.selectors).kind !== "match"
    )
      return false;
    return (association.keyBinding ?? []).every((entry) => {
      const value = scalarAtPath(json, entry.path);
      return (
        value !== null &&
        entry.values.some(
          (expected) =>
            keyValueFromTaggedScalar(expected) ===
            keyValueFromTaggedScalar(value),
        )
      );
    });
  });
}

export function metricExampleLabel(
  example: DescriptorExample,
  index: number,
): string {
  const name = scalarAtPath(example.json, "eventName");
  return name
    ? `${name.type === "string" ? name.value : scalarText(name)} · ${index + 1}`
    : `Example ${index + 1}`;
}

export function metricExpressionFields(
  examples: readonly DescriptorExample[],
  selectedId: string | null,
  arrayPath?: string,
) {
  const fields = new Map<
    string,
    PayloadPath & { presence: string; observed: boolean }
  >();
  const counts = new Map<string, number>();
  const active = new Set<string>();
  for (const example of examples) {
    const paths =
      arrayPath !== undefined
        ? (() => {
            const row = rowContextPaths(example.json, arrayPath);
            return [...row.itemPaths, ...row.eventPaths];
          })()
        : payloadPaths(example.json).paths;
    for (const field of paths) {
      counts.set(field.path, (counts.get(field.path) ?? 0) + 1);
      if (example.id === selectedId) active.add(field.path);
      if (!fields.has(field.path) || example.id === selectedId)
        fields.set(field.path, { ...field, presence: "", observed: false });
    }
  }
  return [...fields.values()].map((field) => ({
    ...field,
    observed: active.has(field.path),
    preview: active.has(field.path)
      ? field.preview
      : "Absent from selected example",
    presence: `${counts.get(field.path)} of ${examples.length} examples`,
  }));
}
