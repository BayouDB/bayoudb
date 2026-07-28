ALTER TABLE "descriptors" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "metric_definitions" ADD COLUMN "revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "descriptors" ADD CONSTRAINT "descriptors_revision_positive_check" CHECK ("revision" > 0);--> statement-breakpoint
ALTER TABLE "metric_definitions" ADD CONSTRAINT "metric_definitions_revision_positive_check" CHECK ("revision" > 0);--> statement-breakpoint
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
     OR NEW.granularity_seconds < OLD.granularity_seconds THEN
    RAISE EXCEPTION 'breaking metric fields require a new metric_definition_versions row'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
