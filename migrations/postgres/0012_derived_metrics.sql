-- Derived metrics: logical definition, immutable published versions, and the
-- pinned inputs a version aggregates.
--
-- Drizzle's generator diffs against `meta/0007_snapshot.json` (migrations 0008
-- through 0011 are hand-written and carry no snapshot), so its output also
-- re-emitted statements those migrations already applied. Only the derived
-- statements and the one new supporting unique are retained here; the freshly
-- written `meta/0012_snapshot.json` now describes the true state.
--
-- Three invariants below cannot be expressed in the Drizzle schema and are
-- appended by hand:
--
--   1. The driver foreign key is composite (so the driver provably belongs to
--      the same derived version) *and* DEFERRABLE (so one transaction can
--      insert the version row before the input rows it points at).
--   2. "Exactly 2-8 inputs per version" and "exactly one current version per
--      definition" are deferred constraint triggers. The partial unique index
--      only proves "at most one current"; a mint legitimately passes through
--      zero current rows mid-transaction, so the "at least one" half has to be
--      checked at COMMIT.
--   3. A published version is immutable. Only `is_current` may change on a
--      version row, and an input row may never be updated or deleted. New
--      value-bearing state is a new row, never an edit, because a retained
--      version has to keep describing exactly what a stored result meant.
CREATE TYPE "public"."derived_metric_aggregation" AS ENUM('count', 'min', 'max', 'sum', 'avg', 'first', 'last', 'variance', 'stddev', 'approx_distinct', 'percentile');--> statement-breakpoint
CREATE TYPE "public"."derived_metric_missing_policy" AS ENUM('omit', 'zero');--> statement-breakpoint
CREATE TABLE "derived_metric_definitions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "derived_metric_definitions_revision_positive_check" CHECK ("derived_metric_definitions"."revision" > 0),
	CONSTRAINT "derived_metric_definitions_name_present_check" CHECK (length(btrim("derived_metric_definitions"."name")) > 0)
);
--> statement-breakpoint
CREATE TABLE "derived_metric_inputs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"derived_version_id" uuid NOT NULL,
	"slot" integer NOT NULL,
	"alias" text NOT NULL,
	"source_definition_id" uuid NOT NULL,
	"source_metric_version_id" uuid NOT NULL,
	"aggregation" "derived_metric_aggregation" NOT NULL,
	"percentile_level" double precision,
	"filters" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"label_mappings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"missing_policy" "derived_metric_missing_policy" DEFAULT 'omit' NOT NULL,
	CONSTRAINT "derived_metric_inputs_version_slot_key" UNIQUE("derived_version_id","slot"),
	CONSTRAINT "derived_metric_inputs_version_alias_key" UNIQUE("derived_version_id","alias"),
	CONSTRAINT "derived_metric_inputs_id_version_key" UNIQUE("id","derived_version_id"),
	CONSTRAINT "derived_metric_inputs_slot_range_check" CHECK ("derived_metric_inputs"."slot" >= 0 AND "derived_metric_inputs"."slot" <= 7),
	CONSTRAINT "derived_metric_inputs_alias_present_check" CHECK (length(btrim("derived_metric_inputs"."alias")) > 0),
	CONSTRAINT "derived_metric_inputs_percentile_check" CHECK (("derived_metric_inputs"."aggregation" = 'percentile') = ("derived_metric_inputs"."percentile_level" IS NOT NULL)
        AND (
          "derived_metric_inputs"."percentile_level" IS NULL
          OR (
            "derived_metric_inputs"."percentile_level" > 0
            AND "derived_metric_inputs"."percentile_level" < 1
            AND "derived_metric_inputs"."percentile_level" = "derived_metric_inputs"."percentile_level"
          )
        )),
	CONSTRAINT "derived_metric_inputs_filters_array_check" CHECK (jsonb_typeof("derived_metric_inputs"."filters") = 'array' AND jsonb_array_length("derived_metric_inputs"."filters") <= 20),
	CONSTRAINT "derived_metric_inputs_mappings_array_check" CHECK (jsonb_typeof("derived_metric_inputs"."label_mappings") = 'array' AND jsonb_array_length("derived_metric_inputs"."label_mappings") <= 32)
);
--> statement-breakpoint
CREATE TABLE "derived_metric_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"definition_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"is_current" boolean DEFAULT true NOT NULL,
	"driver_input_id" uuid NOT NULL,
	"output_dimensions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"formula_ast" jsonb NOT NULL,
	"output_unit" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "derived_metric_versions_definition_version_key" UNIQUE("definition_id","version"),
	CONSTRAINT "derived_metric_versions_version_positive_check" CHECK ("derived_metric_versions"."version" > 0),
	CONSTRAINT "derived_metric_versions_dimensions_shape_check" CHECK (jsonb_typeof("derived_metric_versions"."output_dimensions") = 'array' AND jsonb_array_length("derived_metric_versions"."output_dimensions") <= 32),
	CONSTRAINT "derived_metric_versions_formula_object_check" CHECK (jsonb_typeof("derived_metric_versions"."formula_ast") = 'object')
);
--> statement-breakpoint
ALTER TABLE "derived_metric_inputs" ADD CONSTRAINT "derived_metric_inputs_version_fk" FOREIGN KEY ("derived_version_id") REFERENCES "public"."derived_metric_versions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metric_definition_versions" ADD CONSTRAINT "metric_definition_versions_id_definition_key" UNIQUE("id","definition_id");--> statement-breakpoint
ALTER TABLE "derived_metric_inputs" ADD CONSTRAINT "derived_metric_inputs_source_fk" FOREIGN KEY ("source_metric_version_id","source_definition_id") REFERENCES "public"."metric_definition_versions"("id","definition_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "derived_metric_versions" ADD CONSTRAINT "derived_metric_versions_definition_fk" FOREIGN KEY ("definition_id") REFERENCES "public"."derived_metric_definitions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "derived_metric_versions_one_current_idx" ON "derived_metric_versions" USING btree ("definition_id") WHERE "derived_metric_versions"."is_current";--> statement-breakpoint

-- (1) Composite, deferrable driver foreign key.
ALTER TABLE "derived_metric_versions"
  ADD CONSTRAINT "derived_metric_versions_driver_input_fk"
  FOREIGN KEY ("driver_input_id", "id")
  REFERENCES "public"."derived_metric_inputs"("id", "derived_version_id")
  ON DELETE RESTRICT ON UPDATE NO ACTION
  DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint

-- (2a) Exactly 2-8 inputs, evaluated at COMMIT.
CREATE FUNCTION "derived_metric_versions_assert_input_count"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  input_count integer;
BEGIN
  SELECT count(*) INTO input_count
  FROM "derived_metric_inputs"
  WHERE "derived_version_id" = NEW."id";
  IF input_count < 2 OR input_count > 8 THEN
    RAISE EXCEPTION
      'derived metric version % has % inputs; between 2 and 8 are required',
      NEW."id", input_count
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "derived_metric_versions_input_count_trigger"
  AFTER INSERT ON "derived_metric_versions"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "derived_metric_versions_assert_input_count"();--> statement-breakpoint

-- (2b) Exactly one current version per definition, evaluated at COMMIT. The
-- partial unique index above already rejects two; this rejects zero.
CREATE FUNCTION "derived_metric_versions_assert_one_current"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  current_count integer;
BEGIN
  SELECT count(*) INTO current_count
  FROM "derived_metric_versions"
  WHERE "definition_id" = NEW."definition_id" AND "is_current";
  IF current_count <> 1 THEN
    RAISE EXCEPTION
      'derived metric definition % has % current versions; exactly one is required',
      NEW."definition_id", current_count
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "derived_metric_versions_one_current_trigger"
  AFTER INSERT OR UPDATE ON "derived_metric_versions"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "derived_metric_versions_assert_one_current"();--> statement-breakpoint

-- (3) Immutability. A published version may only be flipped out of current.
CREATE FUNCTION "derived_metric_versions_reject_mutation"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."id" IS DISTINCT FROM OLD."id"
    OR NEW."definition_id" IS DISTINCT FROM OLD."definition_id"
    OR NEW."version" IS DISTINCT FROM OLD."version"
    OR NEW."driver_input_id" IS DISTINCT FROM OLD."driver_input_id"
    OR NEW."output_dimensions" IS DISTINCT FROM OLD."output_dimensions"
    OR NEW."formula_ast" IS DISTINCT FROM OLD."formula_ast"
    OR NEW."output_unit" IS DISTINCT FROM OLD."output_unit"
    OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
  THEN
    RAISE EXCEPTION
      'derived metric version % is immutable; only is_current may change', OLD."id"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "derived_metric_versions_immutable_trigger"
  BEFORE UPDATE ON "derived_metric_versions"
  FOR EACH ROW EXECUTE FUNCTION "derived_metric_versions_reject_mutation"();--> statement-breakpoint
CREATE FUNCTION "derived_metric_inputs_reject_mutation"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION
    'derived metric inputs are immutable; publish a new version instead'
    USING ERRCODE = 'check_violation';
END;
$$;--> statement-breakpoint
CREATE TRIGGER "derived_metric_inputs_immutable_trigger"
  BEFORE UPDATE OR DELETE ON "derived_metric_inputs"
  FOR EACH ROW EXECUTE FUNCTION "derived_metric_inputs_reject_mutation"();
