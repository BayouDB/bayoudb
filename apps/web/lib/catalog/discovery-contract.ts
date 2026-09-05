/** Browser-safe contract. Search metadata never contains a sample payload. */
export type SampleDiscoveryRequest = {
  mode: "groups" | "examples";
  paths: string[];
  search: string;
  searchIn?: "payload" | "group";
  /** Empty groups by top-level field names, without requiring identical payloads. */
  groupBy: string;
  /** Omitted means every group. Empty string names missing/non-scalar values. */
  groupValue?: string;
  cursor?: string;
  limit?: number;
  /** Restrict to one authorized live descriptor; never grants sample access. */
  descriptorId?: string;
  /** Exact canonical key values: AND across paths, OR within a path. */
  keyFilters?: { path: string; values: string[] }[];
};

export type DiscoveredSample = {
  kind: "descriptor" | "unmatched";
  scopeId: string;
  keyHash: string;
  sourceName: string;
  fields: string[];
  values: Record<string, string>;
  lastSeenAt: string;
  payloadBytes: number;
};

export type SampleDiscoveryPage = {
  groups: { value: string; label?: string; entries: number }[];
  examples: DiscoveredSample[];
  nextCursor: string | null;
};
