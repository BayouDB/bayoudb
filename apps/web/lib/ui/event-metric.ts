import type { CatalogPayload, Descriptor } from "@/components/console/api";
import { MAX_DESCRIPTOR_EXAMPLE_BYTES } from "./descriptor-examples";
import { metricExampleInScope } from "./metric-examples";
import { newMetricAssociation } from "./metric-scope";
import type { PayloadPath } from "./payload-paths";

export const SIMPLE_VALUE_PATH = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;

export function canMeasure({ path, kind }: PayloadPath) {
  return (kind === "number" || kind === "string") && SIMPLE_VALUE_PATH.test(path)
    && !/^(true|false|null)(\.|$)/.test(path);
}

// The fetched payload must still match every typed selector. A stale catalog
// entry must never turn a one-identity action into an unbounded association.
export function eventMetricSource(descriptor: Descriptor, payload: CatalogPayload, json: string) {
  if (!descriptor.enabled || new TextEncoder().encode(json).length > MAX_DESCRIPTOR_EXAMPLE_BYTES) return null;
  try {
    const association = newMetricAssociation(descriptor, payload.keyValues);
    if (!metricExampleInScope(json, [association], [descriptor])) return null;
    return { association, json };
  } catch {
    return null;
  }
}

export type EventMetric = NonNullable<ReturnType<typeof eventMetricSource>> & (
  | { mode: "field"; field: PayloadPath }
  | { mode: "expression" | "count"; field?: never }
);
