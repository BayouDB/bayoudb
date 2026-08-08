CREATE TYPE "public"."metric_row_source_kind" AS ENUM('event', 'array');--> statement-breakpoint
ALTER TABLE "metric_definition_versions" ADD COLUMN "row_source_kind" "metric_row_source_kind";--> statement-breakpoint
ALTER TABLE "metric_definition_versions" ADD COLUMN "row_source_path" text;--> statement-breakpoint
DROP TRIGGER IF EXISTS metric_definition_versions_breaking_update_guard ON metric_definition_versions;--> statement-breakpoint
UPDATE "metric_definition_versions"
SET "row_source_kind" = 'event'
WHERE "row_source_kind" IS NULL;--> statement-breakpoint
UPDATE "metric_definition_versions" AS version
SET "labels" = (
  SELECT COALESCE(
    jsonb_agg(
      CASE
        WHEN entry.label ? 'source' THEN entry.label
        ELSE entry.label || '{"source":"event"}'::jsonb
      END
      ORDER BY entry.ordinality
    ),
    '[]'::jsonb
  )
  FROM jsonb_array_elements(version."labels") WITH ORDINALITY AS entry(label, ordinality)
)
WHERE EXISTS (
  SELECT 1
  FROM jsonb_array_elements(version."labels") AS entry(label)
  WHERE NOT entry.label ? 'source'
);--> statement-breakpoint
ALTER TABLE "metric_definition_versions" ALTER COLUMN "row_source_kind" SET NOT NULL;--> statement-breakpoint
CREATE OR REPLACE FUNCTION metric_definition_labels_have_valid_sources(labels jsonb, row_source_kind metric_row_source_kind)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT COALESCE(
    bool_and(
      jsonb_typeof(entry.label) = 'object'
      AND COALESCE(entry.label->>'source' IN ('event', 'item'), false)
      AND (row_source_kind = 'array' OR entry.label->>'source' = 'event')
    ),
    true
  )
  FROM jsonb_array_elements(labels) AS entry(label)
$$;--> statement-breakpoint
ALTER TABLE "metric_definition_versions" ADD CONSTRAINT "metric_definition_versions_row_source_configuration_check" CHECK ((
        ("metric_definition_versions"."row_source_kind" = 'event' AND "metric_definition_versions"."row_source_path" IS NULL)
        OR (
          "metric_definition_versions"."row_source_kind" = 'array'
          AND "metric_definition_versions"."row_source_path" IS NOT NULL
          AND length(btrim("metric_definition_versions"."row_source_path")) > 0
        )
      ));--> statement-breakpoint
ALTER TABLE "metric_definition_versions" ADD CONSTRAINT "metric_definition_versions_label_source_check"
CHECK (metric_definition_labels_have_valid_sources(
  "metric_definition_versions"."labels",
  "metric_definition_versions"."row_source_kind"
));--> statement-breakpoint
CREATE OR REPLACE FUNCTION reject_breaking_metric_version_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.value_expression IS DISTINCT FROM OLD.value_expression
     OR NEW.value_type IS DISTINCT FROM OLD.value_type
     OR NEW.labels IS DISTINCT FROM OLD.labels
     OR NEW.timestamp_source IS DISTINCT FROM OLD.timestamp_source
     OR NEW.timestamp_path IS DISTINCT FROM OLD.timestamp_path
     OR NEW.timestamp_encoding IS DISTINCT FROM OLD.timestamp_encoding
     OR NEW.granularity_seconds < OLD.granularity_seconds
     OR NEW.row_source_kind IS DISTINCT FROM OLD.row_source_kind
     OR NEW.row_source_path IS DISTINCT FROM OLD.row_source_path THEN
    RAISE EXCEPTION 'breaking metric fields require a new metric_definition_versions row'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER metric_definition_versions_breaking_update_guard
BEFORE UPDATE ON metric_definition_versions
FOR EACH ROW
EXECUTE FUNCTION reject_breaking_metric_version_update();--> statement-breakpoint
UPDATE "snapshot_state"
SET "snapshot_version" = "snapshot_version" + 1
WHERE "singleton" = true;