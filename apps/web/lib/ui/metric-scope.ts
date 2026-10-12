import {
  isKeySelector,
  type DefinitionDescriptor,
  type DescriptorSelector,
} from "../db/metadata-types";
import { taggedScalarFromKeyValue } from "./authoring-model";

/** Catalog handoffs bind every key exactly; ordinary associations start unfinished. */
export function newMetricAssociation(descriptor: {
  id: string;
  selectors: DescriptorSelector[];
}, keyValues?: Record<string, string>): DefinitionDescriptor {
  const keyBinding = descriptor.selectors
    .filter(isKeySelector)
    .map(({ path }) => {
      if (!keyValues) return { path, values: [] };
      const value = keyValues[path] === undefined ? null : taggedScalarFromKeyValue(keyValues[path]);
      if (!value) throw new Error("The retained event no longer matches the descriptor's keys.");
      return { path, values: [value] };
    });
  return {
    descriptorId: descriptor.id,
    ...(keyBinding.length ? { keyBinding } : {}),
  };
}
