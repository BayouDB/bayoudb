ALTER TABLE "derived_metric_versions" ADD COLUMN "calculations" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "derived_metric_versions" ADD CONSTRAINT "derived_metric_versions_calculations_check" CHECK (jsonb_typeof("derived_metric_versions"."calculations") = 'array' AND jsonb_array_length("derived_metric_versions"."calculations") <= 8);
--> statement-breakpoint

CREATE OR REPLACE FUNCTION "derived_metric_versions_reject_mutation"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - 'is_current') IS DISTINCT FROM (to_jsonb(OLD) - 'is_current') THEN
    RAISE EXCEPTION 'derived metric version % is immutable; only is_current may change', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
