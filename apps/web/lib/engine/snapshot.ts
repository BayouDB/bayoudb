export const SNAPSHOT_SCHEMA_VERSION = 1 as const;

export type SnapshotVersion = string;

export type DefinitionSnapshot = {
  definitionId: string;
  metricId: string;
  version: number;
  valueExpression: string;
  filterExpression: string | null;
  valueType: "numeric" | "string";
  granularitySeconds: number;
};

export type IngestionApiKeySnapshot = {
  id: string;
  /** Lowercase hexadecimal SHA-256 digest; plaintext never enters a snapshot. */
  sha256: string;
};

export type EngineSnapshot = {
  schemaVersion: typeof SNAPSHOT_SCHEMA_VERSION;
  snapshotVersion: SnapshotVersion;
  definitions: DefinitionSnapshot[];
  ingestionApiKeys: IngestionApiKeySnapshot[];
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
