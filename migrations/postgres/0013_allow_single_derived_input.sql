-- Derived metrics accept one through eight inputs. A single input is
-- necessarily the driver: no non-driver joins, no mapping/broadcast answers,
-- and no missing-value substitutions. Function-only replacement so
-- already-bootstrapped databases pick up the new lower bound; the constraint
-- trigger from 0012 keeps pointing at this function.
CREATE OR REPLACE FUNCTION "derived_metric_versions_assert_input_count"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  input_count integer;
BEGIN
  SELECT count(*) INTO input_count
  FROM "derived_metric_inputs"
  WHERE "derived_version_id" = NEW."id";
  IF input_count < 1 OR input_count > 8 THEN
    RAISE EXCEPTION
      'derived metric version % has % inputs; between 1 and 8 are required',
      NEW."id", input_count
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;--> statement-breakpoint
