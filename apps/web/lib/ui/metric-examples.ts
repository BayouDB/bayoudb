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
  expressionPayloadPaths,
  mergeExpressionFields,
  rowContextPaths,
  type PayloadPath,
  type RowContextDiscovery,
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
  computed?: RowContextDiscovery | null,
) {
  const fields = new Map<
    string,
    PayloadPath & { presence: string; observed: boolean }
  >();
  const counts = new Map<string, number>();
  const active = new Set<string>();
  for (const example of examples) {
    const eventPaths = expressionPayloadPaths(example.json);
    const paths = arrayPath !== undefined
      ? (() => {
          const row = computed && example.id === selectedId ? computed : rowContextPaths(example.json, arrayPath);
          const items = eventPaths.find((field) => field.path === arrayPath)?.arrayItemFields ?? [];
          const contextual = new Map<string, PayloadPath>([
            ...items.map((field) => [`item.${field.path}`, field] as const),
            ...eventPaths.map((field) => [`event.${field.path}`, field] as const),
          ]);
          return [...row.itemPaths, ...row.eventPaths].map((field) => ({
            ...field,
            arrayItemFields: field.arrayItemFields ?? contextual.get(field.path)?.arrayItemFields,
          }));
        })()
      : eventPaths;
    for (const field of paths) {
      counts.set(field.path, (counts.get(field.path) ?? 0) + 1);
      if (example.id === selectedId) active.add(field.path);
      const previous = fields.get(field.path);
      const preferred = !previous || example.id === selectedId ? field : previous;
      fields.set(field.path, {
        ...preferred, presence: "", observed: false,
        arrayItemFields: previous?.arrayItemFields || field.arrayItemFields
          ? mergeExpressionFields(previous?.arrayItemFields ?? [], field.arrayItemFields ?? []) : undefined,
      });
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
