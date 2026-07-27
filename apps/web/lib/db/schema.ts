import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

export const metricValueType = pgEnum("metric_value_type", [
  "numeric",
  "string",
]);

/** One row, locked by UPDATE whenever snapshot-bearing metadata changes. */
export const snapshotState = pgTable(
  "snapshot_state",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    snapshotVersion: bigint("snapshot_version", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
  },
  (table) => [
    check("snapshot_state_singleton_check", sql`${table.singleton}`),
    check(
      "snapshot_state_version_nonnegative_check",
      sql`${table.snapshotVersion} >= 0`,
    ),
  ],
);

/** Stable logical identity shown and deduplicated by the control plane. */
/** Hashed producer credentials. Plaintext keys are never persisted. */
export const ingestionApiKeys = pgTable(
  "ingestion_api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    keyPrefix: text("key_prefix").notNull(),
    sha256: text("sha256").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [
    check("ingestion_api_keys_name_nonempty_check", sql`length(btrim(${table.name})) > 0`),
    check("ingestion_api_keys_prefix_check", sql`${table.keyPrefix} ~ '^byu_[A-Za-z0-9_-]{8}$'`),
    check("ingestion_api_keys_sha256_check", sql`${table.sha256} ~ '^[0-9a-f]{64}$'`),
  ],
);

export const metricDefinitions = pgTable("metric_definitions", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  description: text("description"),
  enabled: boolean("enabled").notNull().default(true),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/**
 * Data-compatible series identity. `id` is the UUID written as `metric_id` to
 * ClickHouse; breaking edits create a new row instead of reusing it.
 */
export const metricDefinitionVersions = pgTable(
  "metric_definition_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    definitionId: uuid("definition_id").notNull(),
    version: integer("version").notNull(),
    valueExpression: text("value_expression").notNull(),
    filterExpression: text("filter_expression"),
    valueType: metricValueType("value_type").notNull(),
    granularitySeconds: integer("granularity_seconds").notNull(),
    isCurrent: boolean("is_current").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      name: "metric_versions_definition_fk",
      columns: [table.definitionId],
      foreignColumns: [metricDefinitions.id],
    }).onDelete("restrict"),
    check("metric_definition_versions_version_positive_check", sql`${table.version} > 0`),
    check(
      "metric_definition_versions_granularity_positive_check",
      sql`${table.granularitySeconds} > 0`,
    ),
    unique("metric_definition_versions_definition_version_key").on(
      table.definitionId,
      table.version,
    ),
    uniqueIndex("metric_definition_versions_one_current_idx")
      .on(table.definitionId)
      .where(sql`${table.isCurrent}`),
  ],
);
