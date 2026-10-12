import type {
  DefinitionDescriptor,
  KeyBindingEntry,
  RowSource,
  ScopedLabelDeclaration,
  TaggedScalar,
  TimestampSource,
} from "../db/metadata-types";

export const SNAPSHOT_SCHEMA_VERSION = 5 as const;

export type SnapshotVersion = string;

export type TaggedScalarSnapshot = TaggedScalar;

/** A key selector serializes as `{ path }`; `expected` is omitted entirely. */
export type DescriptorSelectorSnapshot = {
  path: string;
  expected?: TaggedScalarSnapshot;
};

export type DescriptorSnapshot = {
  archiveRetentionHours?: number | null;
  descriptorId: string;
  selectors: DescriptorSelectorSnapshot[];
  sampling?: { enabled: boolean; ttlHours: number };
};

export type UnmatchedSamplingSnapshot = {
  enabled: boolean;
  ttlHours: number;
  sampleScopeId: string;
};

export type LabelSnapshot = ScopedLabelDeclaration;
export type RowSourceSnapshot = RowSource;
export type TimestampSourceSnapshot = TimestampSource;

export type KeyBindingEntrySnapshot = KeyBindingEntry;

/**
 * One scheduling association. `keyBinding` is omitted entirely — never `null` —
 * when the association is unbound, so the engine reads "every value on this
 * index" from the absent property, mirroring how a key selector is the absence
 * of `expected`.
 */
export type DefinitionDescriptorSnapshot = DefinitionDescriptor;

export type DefinitionSnapshot = {
  definitionId: string;
  metricId: string;
  version: number;
  valueExpression: string;
  filterExpression: string | null;
  valueType: "numeric" | "string";
  granularitySeconds: number;
  descriptors: DefinitionDescriptorSnapshot[];
  rowSource: RowSourceSnapshot;
  labels: LabelSnapshot[];
  timestampSource: TimestampSourceSnapshot;
};

export type IngestionApiKeySnapshot = {
  id: string;
  /** Lowercase hexadecimal SHA-256 digest; plaintext never enters a snapshot. */
  sha256: string;
};

export type EngineSnapshot = {
  storage: import("../storage/types").StorageConnection | null;
  schemaVersion: typeof SNAPSHOT_SCHEMA_VERSION;
  snapshotVersion: SnapshotVersion;
  tenants: TenantSnapshot[];
};

export type TenantSnapshot = {
  tenantId: string;
  descriptors: DescriptorSnapshot[];
  definitions: DefinitionSnapshot[];
  ingestionApiKeys: IngestionApiKeySnapshot[];
  unmatchedSampling?: UnmatchedSamplingSnapshot;
};

export type SnapshotReadResult =
  | { kind: "not-modified"; version: SnapshotVersion }
  | { kind: "snapshot"; snapshot: EngineSnapshot };

export function snapshotEtag(version: SnapshotVersion): string {
  return `"bayou-snapshot-${version}"`;
}

export function versionFromEtag(value: string | null): SnapshotVersion | undefined {
  if (!value) return undefined;
  const match = /^"bayou-snapshot-(0|[1-9][0-9]*)"$/.exec(value.trim());
  return match?.[1];
}
