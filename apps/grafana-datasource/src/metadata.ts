import { hasTemplate } from "./templating";
import type { BayouFunction, BayouMetricDefinitionMetadata, BayouMetricVersionMetadata, BayouVersion } from "./types";

/**
 * What a target charts the moment a definition is chosen. A string metric can
 * only be counted distinctly; everything else sums.
 */
export function defaultAggregations(valueType: "numeric" | "string"): BayouFunction[] {
  return [valueType === "string" ? { kind: "approx_distinct" } : { kind: "sum" }];
}

/**
 * The coarsest bucket every selected version divides into, so charting a
 * history together never asks for a resolution one of them cannot answer at.
 */
export function compatibleGranularity(versions: BayouMetricVersionMetadata[]): number {
  return versions.reduce((result, version) => {
    let a = result;
    let b = version.granularitySeconds;
    while (b !== 0) [a, b] = [b, a % b];
    return (result / a) * version.granularitySeconds;
  }, 1);
}

export function selectedVersions(definition: BayouMetricDefinitionMetadata | undefined, version: BayouVersion): BayouMetricVersionMetadata[] {
  if (!definition) return [];
  if (version.mode === "all") return definition.versions;
  const number = version.mode === "number" ? version.number : definition.currentVersion;
  return definition.versions.filter((item) => item.version === number);
}

/**
 * Whether a version range charts as one thing. Differing value types or label
 * sets cannot share a frame, so the editor names the incompatibility rather
 * than charting an arbitrary one of them.
 */
export function versionsAreCompatible(versions: BayouMetricVersionMetadata[]): boolean {
  if (versions.length < 2) return true;
  const valueType = versions[0]!.valueType;
  const labels = new Set(versions[0]!.labels.map(({ name }) => name));
  return versions.every((version) =>
    version.valueType === valueType
    && version.labels.length === labels.size
    && version.labels.every(({ name }) => labels.has(name)));
}

// Unresolved expressions remain authored so the reconciled target can report
// the interpolation error. Resolved durations that fail parsing or alignment
// are incompatible with the new selection and can be dropped.
export function durationFits(value: number | string, parse: (value: number | string) => number | undefined, granularities: number[], resolve: (value: string) => string): boolean {
  let resolved = value;
  if (typeof value === "string") {
    try { resolved = resolve(value); } catch { return hasTemplate(value); }
  }
  try {
    const seconds = parse(resolved);
    return seconds === undefined || granularities.every(width => seconds % width === 0);
  } catch { return false; }
}
