import { readStorageConnection } from "../storage/store";
import { and, asc, eq, isNull } from "drizzle-orm";

import { getSystemDb, type Database, type DatabaseTransaction } from "../db/client";
import type { TimestampSource } from "../db/metadata-types";
import { rowSourceFromColumns } from "../db/row-sources";
import { effectiveTimestampSource, timestampSourceFromColumns } from "../db/timestamps";
import {
  organization,
  descriptors,
  ingestionApiKeys,
  metricDefinitionDescriptors,
  metricDefinitions,
  metricDefinitionVersions,
  snapshotState,
  unmatchedSamplingConfig,
} from "../db/schema";
import {
  SNAPSHOT_SCHEMA_VERSION,
  type DefinitionDescriptorSnapshot,
  type DefinitionSnapshot,
  type DescriptorSnapshot,
  type SnapshotReadResult,
  type SnapshotVersion,
  type TenantSnapshot,
} from "./snapshot";

const DESCRIPTOR_SAMPLE_TTL_HOURS = 168;
const UNMATCHED_SAMPLE_TTL_HOURS = 24;

export interface SnapshotStore {
  read(expectedVersion?: SnapshotVersion): Promise<SnapshotReadResult>;
}

export class PostgresSnapshotStore implements SnapshotStore {
  constructor(private readonly database: Database = getSystemDb()) {}

  async read(expectedVersion?: SnapshotVersion): Promise<SnapshotReadResult> {
    return readSnapshotUsing(this.database, expectedVersion);
  }
}

/** Injectable seam used to verify the transaction contract. */
export async function readSnapshotUsing(
  database: Database,
  expectedVersion?: SnapshotVersion,
): Promise<SnapshotReadResult> {
  return database.transaction(
    async (tx) => readInTransaction(tx, expectedVersion),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

async function readInTransaction(
  tx: DatabaseTransaction,
  expectedVersion?: SnapshotVersion,
): Promise<SnapshotReadResult> {
  const [state] = await tx
    .select({ snapshotVersion: snapshotState.snapshotVersion })
    .from(snapshotState)
    .where(eq(snapshotState.singleton, true));

  if (!state) throw new Error("snapshot_state singleton is missing");
  const version = state.snapshotVersion.toString();

  // This branch intentionally precedes every component query. A 304 is a
  // singleton-row read, not a full snapshot read whose result is discarded.
  if (expectedVersion === version) return { kind: "not-modified", version };

  const organizations = await tx.select({ id: organization.id }).from(organization).orderBy(asc(organization.id));
  const tenants: TenantSnapshot[] = [];
  for (const { id } of organizations) tenants.push(await readTenant(tx, id));
  return { kind: "snapshot", snapshot: { schemaVersion: SNAPSHOT_SCHEMA_VERSION, snapshotVersion: version,
    storage: await readStorageConnection(tx), tenants } };
}

export async function readTenant(tx: DatabaseTransaction, tenantId: string): Promise<TenantSnapshot> {
  const descriptorRows = await tx
    .select({
      descriptorId: descriptors.id,
      archiveRetentionHours: descriptors.archiveRetentionHours,
      selectors: descriptors.selectors,
      timestampSource: descriptors.timestampSource,
      timestampPath: descriptors.timestampPath,
      timestampEncoding: descriptors.timestampEncoding,
      timestampFailurePolicy: descriptors.timestampFailurePolicy,
    })
    .from(descriptors)
    .where(and(eq(descriptors.tenantId, tenantId), eq(descriptors.enabled, true), isNull(descriptors.deletedAt)))
    .orderBy(asc(descriptors.id));
  const descriptorSnapshots: DescriptorSnapshot[] = descriptorRows.map((row) => ({
    descriptorId: row.descriptorId,
    selectors: row.selectors,
    archiveRetentionHours: row.archiveRetentionHours,
    sampling: { enabled: true, ttlHours: DESCRIPTOR_SAMPLE_TTL_HOURS },
  }));
  // The descriptor's default never reaches the wire. It exists only to resolve
  // an inheriting definition into the single required timestamp policy emitted
  // by the snapshot contract, so no runtime precedence or per-descriptor evaluation is
  // introduced.
  const defaultsByDescriptor = new Map<string, TimestampSource>();
  for (const row of descriptorRows) {
    const policy = timestampSourceFromColumns(row, `descriptor ${row.descriptorId}`);
    if (policy === null) throw new Error(`descriptor ${row.descriptorId} has no timestamp default`);
    defaultsByDescriptor.set(row.descriptorId, policy);
  }

  const definitionRows = await tx
    .select({
      definitionId: metricDefinitions.id,
      metricId: metricDefinitionVersions.id,
      version: metricDefinitionVersions.version,
      valueExpression: metricDefinitionVersions.valueExpression,
      filterExpression: metricDefinitionVersions.filterExpression,
      valueType: metricDefinitionVersions.valueType,
      granularitySeconds: metricDefinitionVersions.granularitySeconds,
      rowSourceKind: metricDefinitionVersions.rowSourceKind,
      rowSourceExpression: metricDefinitionVersions.rowSourceExpression,
      labels: metricDefinitionVersions.labels,
      timestampSource: metricDefinitionVersions.timestampSource,
      timestampPath: metricDefinitionVersions.timestampPath,
      timestampEncoding: metricDefinitionVersions.timestampEncoding,
      timestampFailurePolicy: metricDefinitionVersions.timestampFailurePolicy,
    })
    .from(metricDefinitions)
    .innerJoin(
      metricDefinitionVersions,
      eq(metricDefinitionVersions.definitionId, metricDefinitions.id),
    )
    .where(
      and(
        eq(metricDefinitions.tenantId, tenantId),
        eq(metricDefinitions.enabled, true),
        isNull(metricDefinitions.deletedAt),
        eq(metricDefinitionVersions.isCurrent, true),
      ),
    )
    .orderBy(asc(metricDefinitions.id));

  const associationRows = await tx
    .select({
      definitionId: metricDefinitionDescriptors.definitionId,
      descriptorId: metricDefinitionDescriptors.descriptorId,
      keyBinding: metricDefinitionDescriptors.keyBinding,
    })
    .from(metricDefinitionDescriptors)
    .innerJoin(
      metricDefinitions,
      eq(metricDefinitions.id, metricDefinitionDescriptors.definitionId),
    )
    .innerJoin(
      descriptors,
      eq(descriptors.id, metricDefinitionDescriptors.descriptorId),
    )
    .where(
      and(
        eq(metricDefinitions.tenantId, tenantId),
        eq(metricDefinitions.enabled, true),
        isNull(metricDefinitions.deletedAt),
        eq(descriptors.enabled, true),
        isNull(descriptors.deletedAt),
      ),
    )
    .orderBy(
      asc(metricDefinitionDescriptors.definitionId),
      asc(metricDefinitionDescriptors.descriptorId),
    );

  // Ordered by `(definitionId, descriptorId)` above, so the array a definition
  // gets here is a pure function of the rows — a snapshot with the same content
  // serializes to the same bytes and therefore keeps its ETag stable.
  const associationsByDefinition = new Map<string, DefinitionDescriptorSnapshot[]>();
  for (const { definitionId, descriptorId, keyBinding } of associationRows) {
    // SQL NULL means unbound, and the wire spells that as an absent property
    // rather than `"keyBinding": null` — one representation, mirroring how a key
    // selector is the absence of `expected`.
    const association: DefinitionDescriptorSnapshot = keyBinding
      ? { descriptorId, keyBinding }
      : { descriptorId };
    const existing = associationsByDefinition.get(definitionId);
    if (existing) existing.push(association);
    else associationsByDefinition.set(definitionId, [association]);
  }

  const definitions: DefinitionSnapshot[] = definitionRows.map((row) => {
    const rowSource = rowSourceFromColumns(
      { rowSourceKind: row.rowSourceKind, rowSourceExpression: row.rowSourceExpression },
      `definition ${row.definitionId} version ${row.version}`,
    );
    const associations = associationsByDefinition.get(row.definitionId) ?? [];
    const override = timestampSourceFromColumns(row, `definition ${row.definitionId}`);
    const defaults = associations
      .map(({ descriptorId }) => defaultsByDescriptor.get(descriptorId))
      .filter((policy): policy is TimestampSource => policy !== undefined);
    // Load loudly. A scheduled definition that cannot resolve one policy would
    // otherwise be served to the engine with an invented timestamp source, and
    // the resulting points would look correct while meaning something else.
    let resolved: TimestampSource | null;
    try {
      resolved = effectiveTimestampSource(override, defaults);
    } catch {
      throw new Error(`definition ${row.definitionId} inherits conflicting descriptor timestamp defaults`);
    }
    if (resolved === null) {
      throw new Error(`definition ${row.definitionId} inherits a timestamp default but has no active descriptor`);
    }
    return {
      definitionId: row.definitionId,
      metricId: row.metricId,
      version: row.version,
      valueExpression: row.valueExpression,
      filterExpression: row.filterExpression,
      valueType: row.valueType,
      granularitySeconds: row.granularitySeconds,
      rowSource,
      descriptors: associations,
      labels: row.labels,
      timestampSource: resolved,
    };
  });

  const [unmatchedSampling] = await tx
    .select({
      sampleScopeId: unmatchedSamplingConfig.sampleScopeId,
    })
    .from(unmatchedSamplingConfig)
    .where(eq(unmatchedSamplingConfig.tenantId, tenantId));
  if (!unmatchedSampling) throw new Error("unmatched_sampling_config singleton is missing");

  const keyRows = await tx
    .select({ id: ingestionApiKeys.id, sha256: ingestionApiKeys.sha256 })
    .from(ingestionApiKeys)
    .where(and(eq(ingestionApiKeys.tenantId, tenantId), isNull(ingestionApiKeys.revokedAt)))
    .orderBy(asc(ingestionApiKeys.id));

  return {
      tenantId,
      descriptors: descriptorSnapshots,
      definitions,
      ingestionApiKeys: keyRows,
      unmatchedSampling: { enabled: true, ttlHours: UNMATCHED_SAMPLE_TTL_HOURS, sampleScopeId: unmatchedSampling.sampleScopeId },
  };
}
