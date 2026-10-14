DROP TRIGGER IF EXISTS metric_definition_versions_breaking_update_guard ON metric_definition_versions;--> statement-breakpoint
ALTER TABLE "metric_definition_versions" RENAME COLUMN "row_source_path" TO "row_source_expression";--> statement-breakpoint
-- Convert static traversal to Zen-safe syntax, including numeric/hyphenated keys.
CREATE FUNCTION pg_temp.array_source_expression(source text)
RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
  parts text[] := string_to_array(regexp_replace(source, '^\$\.', ''), '.');
  segment text;
  expression text := '';
BEGIN
  FOREACH segment IN ARRAY parts LOOP
    IF segment ~ '^[A-Za-z_][A-Za-z0-9_]*$'
       AND segment NOT IN ('true','false','null','as','and','or') THEN
      expression := expression || CASE WHEN expression = '' THEN '' ELSE '.' END || segment;
    ELSE
      expression := CASE WHEN expression = '' THEN '$event' ELSE expression END || '[' || to_json(segment)::text || ']';
    END IF;
  END LOOP;
  RETURN expression;
END;
$$;--> statement-breakpoint
UPDATE "metric_definition_versions"
SET "row_source_expression" = pg_temp.array_source_expression("row_source_expression")
WHERE "row_source_kind" = 'array';--> statement-breakpoint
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
     OR NEW.row_source_expression IS DISTINCT FROM OLD.row_source_expression THEN
    RAISE EXCEPTION 'breaking metric fields require a new metric_definition_versions row'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER metric_definition_versions_breaking_update_guard
BEFORE UPDATE ON metric_definition_versions
FOR EACH ROW EXECUTE FUNCTION reject_breaking_metric_version_update();--> statement-breakpoint
-- Pinned replay snapshots migrate with the live snapshot contract; no dual reader.
UPDATE metric_backfills AS job
SET snapshot = jsonb_set(
  jsonb_set(job.snapshot, '{schemaVersion}', '6'::jsonb),
  '{tenants}',
  (SELECT COALESCE(jsonb_agg(jsonb_set(tenant.value, '{definitions}',
    (SELECT COALESCE(jsonb_agg(
      CASE WHEN definition.value->'rowSource'->>'kind' = 'array'
      THEN jsonb_set(definition.value, '{rowSource}',
        jsonb_build_object('kind', 'array', 'expression',
          pg_temp.array_source_expression(definition.value->'rowSource'->>'path')))
      ELSE definition.value END ORDER BY definition.ordinality), '[]'::jsonb)
     FROM jsonb_array_elements(tenant.value->'definitions') WITH ORDINALITY AS definition(value, ordinality))
  ) ORDER BY tenant.ordinality), '[]'::jsonb)
   FROM jsonb_array_elements(job.snapshot->'tenants') WITH ORDINALITY AS tenant(value, ordinality))
);--> statement-breakpoint
UPDATE "snapshot_state"
SET "snapshot_version" = "snapshot_version" + 1
WHERE "singleton" = true;--> statement-breakpoint
DROP FUNCTION pg_temp.array_source_expression(text);
