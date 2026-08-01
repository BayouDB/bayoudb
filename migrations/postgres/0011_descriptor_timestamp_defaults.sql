-- Descriptors become the owner of the default timestamp policy, and a metric
-- version's timestamp columns become a nullable override.
--
-- Nothing is deployed, so this is a clean cutover rather than a backfill: there
-- is no defensible way to invent a descriptor default from existing metric rows
-- (several metrics on one descriptor may disagree, and the old model had no
-- descriptor-level answer at all), and a half-migrated catalog would schedule
-- metrics whose timestamps silently changed meaning. Every application row is
-- discarded and only the five required singletons are recreated at defaults.
-- The coordinated ClickHouse reset lives in `just migrate`; see
-- migrations/clickhouse/README.md.
--
-- This DELETES producer credentials, AI consent, recommendation usage, and all
-- authoring state. Operators re-create ingestion keys and re-grant consent.
TRUNCATE TABLE
  "snapshot_state",
  "admin_login_throttle",
  "ingestion_api_keys",
  "descriptors",
  "unmatched_sampling_config",
  "ai_recommendation_settings",
  "metric_definitions",
  "metric_definition_versions",
  "metric_definition_descriptors",
  "suggestions",
  "recommendation_jobs",
  "recommendation_shape_state",
  "recommendation_usage_daily",
  "recommendation_schedule"
CASCADE;--> statement-breakpoint
-- Recreate every singleton the application requires to exist. Each of these is
-- read with `LIMIT 1` and treated as an invariant, so a missing row is a hard
-- failure rather than a lazily created default.
INSERT INTO "snapshot_state" ("singleton", "snapshot_version") VALUES (true, 0);--> statement-breakpoint
INSERT INTO "admin_login_throttle" ("singleton", "failed_attempts") VALUES (true, 0);--> statement-breakpoint
-- A fresh scope UUID: retained unmatched samples are being deleted in
-- ClickHouse, so reusing the old scope would let a stale row read as current.
INSERT INTO "unmatched_sampling_config" ("singleton", "enabled", "ttl_hours", "sample_scope_id")
  VALUES (true, false, 24, gen_random_uuid());--> statement-breakpoint
INSERT INTO "ai_recommendation_settings" ("scope_key", "scope_kind", "descriptor_id", "enabled")
  VALUES ('unmatched', 'unmatched', NULL, false);--> statement-breakpoint
INSERT INTO "recommendation_schedule" ("singleton", "last_periodic_at") VALUES (true, NULL);--> statement-breakpoint
-- Descriptors own the default. NOT NULL with a wall-clock default: an
-- inheriting metric must always resolve to exactly one policy, so "no answer"
-- is not a state a descriptor is allowed to be in.
ALTER TABLE "descriptors" ADD COLUMN "timestamp_source" "metric_timestamp_source" DEFAULT 'wall_clock' NOT NULL;--> statement-breakpoint
ALTER TABLE "descriptors" ADD COLUMN "timestamp_path" text;--> statement-breakpoint
ALTER TABLE "descriptors" ADD COLUMN "timestamp_encoding" "metric_timestamp_encoding";--> statement-breakpoint
ALTER TABLE "descriptors" ADD COLUMN "timestamp_failure_policy" "metric_timestamp_failure_policy";--> statement-breakpoint
ALTER TABLE "descriptors" ADD CONSTRAINT "descriptors_timestamp_configuration_check" CHECK ((
        "descriptors"."timestamp_source" = 'wall_clock'
        AND "descriptors"."timestamp_path" IS NULL
        AND "descriptors"."timestamp_encoding" IS NULL
        AND "descriptors"."timestamp_failure_policy" IS NULL
      ) OR (
        "descriptors"."timestamp_source" = 'field'
        AND length(btrim("descriptors"."timestamp_path")) > 0
        AND "descriptors"."timestamp_encoding" IS NOT NULL
        AND "descriptors"."timestamp_failure_policy" IS NOT NULL
      ));--> statement-breakpoint
-- A metric's four timestamp columns become one nullable unit. All four NULL is
-- the *only* representation of "inherit the descriptor default"; there is no
-- parallel flag, so no reader can see a contradiction between them.
ALTER TABLE "metric_definition_versions" ALTER COLUMN "timestamp_source" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "metric_definition_versions" ALTER COLUMN "timestamp_source" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "metric_definition_versions" DROP CONSTRAINT "metric_definition_versions_timestamp_configuration_check";--> statement-breakpoint
ALTER TABLE "metric_definition_versions" ADD CONSTRAINT "metric_definition_versions_timestamp_configuration_check" CHECK ((
        "metric_definition_versions"."timestamp_source" IS NULL
        AND "metric_definition_versions"."timestamp_path" IS NULL
        AND "metric_definition_versions"."timestamp_encoding" IS NULL
        AND "metric_definition_versions"."timestamp_failure_policy" IS NULL
      ) OR (
        "metric_definition_versions"."timestamp_source" = 'wall_clock'
        AND "metric_definition_versions"."timestamp_path" IS NULL
        AND "metric_definition_versions"."timestamp_encoding" IS NULL
        AND "metric_definition_versions"."timestamp_failure_policy" IS NULL
      ) OR (
        "metric_definition_versions"."timestamp_source" = 'field'
        AND length(btrim("metric_definition_versions"."timestamp_path")) > 0
        AND "metric_definition_versions"."timestamp_encoding" IS NOT NULL
        AND "metric_definition_versions"."timestamp_failure_policy" IS NOT NULL
      ));--> statement-breakpoint
-- `IS DISTINCT FROM` already treats NULL as a value, so setting or clearing an
-- override is caught as a breaking in-place update exactly like changing one
-- field path. Restated here so the trigger body documents the nullable source
-- rather than reading as though the column were still NOT NULL.
CREATE OR REPLACE FUNCTION reject_breaking_metric_version_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.value_expression IS DISTINCT FROM OLD.value_expression
     OR NEW.value_type IS DISTINCT FROM OLD.value_type
     OR NEW.labels IS DISTINCT FROM OLD.labels
     -- NULL (inherit) versus a non-null override is a distinct pair, so
     -- gaining or losing an override cannot slip through in place.
     OR NEW.timestamp_source IS DISTINCT FROM OLD.timestamp_source
     OR NEW.timestamp_path IS DISTINCT FROM OLD.timestamp_path
     OR NEW.timestamp_encoding IS DISTINCT FROM OLD.timestamp_encoding
     OR NEW.granularity_seconds < OLD.granularity_seconds THEN
    RAISE EXCEPTION 'breaking metric fields require a new metric_definition_versions row'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
-- The serialized definition contract did not change shape, but every row an
-- engine could be holding was just deleted. Bump the reseeded singleton so a
-- running engine cannot be handed a 304 against its pre-cutover ETag.
UPDATE "snapshot_state" SET "snapshot_version" = "snapshot_version" + 1 WHERE "singleton" = true;
