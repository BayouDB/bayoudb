CREATE TYPE "public"."metric_timestamp_encoding" AS ENUM('epoch_seconds', 'epoch_millis', 'iso8601');--> statement-breakpoint
CREATE TYPE "public"."metric_timestamp_failure_policy" AS ENUM('wall_clock_fallback', 'reject_output');--> statement-breakpoint
CREATE TYPE "public"."metric_timestamp_source" AS ENUM('wall_clock', 'field');--> statement-breakpoint
CREATE OR REPLACE FUNCTION descriptor_numeric_selectors_are_canonical(selector_list jsonb)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
AS $$
DECLARE
  selector jsonb;
  raw_value text;
  unsigned_value text;
  fraction text;
  unscaled numeric;
BEGIN
  IF jsonb_typeof(selector_list) <> 'array' THEN
    RETURN false;
  END IF;

  FOR selector IN SELECT value FROM jsonb_array_elements(selector_list)
  LOOP
    IF selector #>> '{expected,type}' = 'number' THEN
      IF jsonb_typeof(selector #> '{expected,value}') IS DISTINCT FROM 'string' THEN
        RETURN false;
      END IF;

      raw_value := selector #>> '{expected,value}';
      IF raw_value !~ '^-?(0|[1-9][0-9]*)([.][0-9]+)?$' THEN
        RETURN false;
      END IF;

      unsigned_value := ltrim(raw_value, '-');
      fraction := split_part(unsigned_value, '.', 2);
      IF length(fraction) > 28 OR (fraction <> '' AND right(fraction, 1) = '0') THEN
        RETURN false;
      END IF;

      unscaled := replace(unsigned_value, '.', '')::numeric;
      IF unscaled > 79228162514264337593543950335::numeric
         OR (raw_value LIKE '-%' AND unscaled = 0) THEN
        RETURN false;
      END IF;
    END IF;
  END LOOP;

  RETURN true;
END;
$$;--> statement-breakpoint
CREATE TABLE "descriptors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"selectors" jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "descriptors_name_nonempty_check" CHECK (length(btrim("descriptors"."name")) > 0),
	CONSTRAINT "descriptors_selectors_nonempty_array_check" CHECK (jsonb_typeof("descriptors"."selectors") = 'array' AND jsonb_array_length("descriptors"."selectors") > 0),
	CONSTRAINT "descriptors_numeric_selectors_canonical_check" CHECK (descriptor_numeric_selectors_are_canonical("descriptors"."selectors"))
);
--> statement-breakpoint
CREATE TABLE "metric_definition_descriptors" (
	"definition_id" uuid NOT NULL,
	"descriptor_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "metric_definition_descriptors_pk" PRIMARY KEY("definition_id","descriptor_id")
);
--> statement-breakpoint
ALTER TABLE "metric_definition_versions" ADD COLUMN "labels" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "metric_definition_versions" ADD COLUMN "timestamp_source" "metric_timestamp_source" DEFAULT 'wall_clock' NOT NULL;--> statement-breakpoint
ALTER TABLE "metric_definition_versions" ADD COLUMN "timestamp_path" text;--> statement-breakpoint
ALTER TABLE "metric_definition_versions" ADD COLUMN "timestamp_encoding" "metric_timestamp_encoding";--> statement-breakpoint
ALTER TABLE "metric_definition_versions" ADD COLUMN "timestamp_failure_policy" "metric_timestamp_failure_policy";--> statement-breakpoint
ALTER TABLE "metric_definition_descriptors" ADD CONSTRAINT "metric_definition_descriptors_definition_fk" FOREIGN KEY ("definition_id") REFERENCES "public"."metric_definitions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metric_definition_descriptors" ADD CONSTRAINT "metric_definition_descriptors_descriptor_fk" FOREIGN KEY ("descriptor_id") REFERENCES "public"."descriptors"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metric_definition_versions" ADD CONSTRAINT "metric_definition_versions_labels_array_check" CHECK (jsonb_typeof("metric_definition_versions"."labels") = 'array');--> statement-breakpoint
ALTER TABLE "metric_definition_versions" ADD CONSTRAINT "metric_definition_versions_timestamp_configuration_check" CHECK ((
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
     OR NEW.timestamp_encoding IS DISTINCT FROM OLD.timestamp_encoding THEN
    RAISE EXCEPTION 'breaking metric fields require a new metric_definition_versions row'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
UPDATE "snapshot_state"
SET "snapshot_version" = "snapshot_version" + 1
WHERE "singleton" = true;