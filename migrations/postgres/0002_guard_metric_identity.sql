CREATE OR REPLACE FUNCTION reject_breaking_metric_version_update()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.value_expression IS DISTINCT FROM OLD.value_expression
     OR NEW.value_type IS DISTINCT FROM OLD.value_type THEN
    RAISE EXCEPTION 'breaking metric fields require a new metric_definition_versions row'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER metric_definition_versions_breaking_update_guard
BEFORE UPDATE ON metric_definition_versions
FOR EACH ROW
EXECUTE FUNCTION reject_breaking_metric_version_update();
