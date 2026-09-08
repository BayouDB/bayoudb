import {
  isKeySelector,
  type DefinitionDescriptor,
  type DescriptorSelector,
} from "../db/metadata-types";

/** New associations are unfinished until each key is chosen or explicitly unbound. */
export function newMetricAssociation(descriptor: {
  id: string;
  selectors: DescriptorSelector[];
}): DefinitionDescriptor {
  const keyBinding = descriptor.selectors
    .filter(isKeySelector)
    .map(({ path }) => ({ path, values: [] }));
  return {
    descriptorId: descriptor.id,
    ...(keyBinding.length ? { keyBinding } : {}),
  };
}
