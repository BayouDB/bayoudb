-- Metric namespaces: a shared scope for logical base and derived definitions.
--
-- Drizzle generated the table, the foreign keys, and the partial uniques. Three
-- things it cannot express are hand-written here, in this order:
--
--   1. A preflight integrity gate. Before 0014 there is no name uniqueness
--      guard at all, so an existing database may already hold two live base (or
--      two live derived) definitions whose names collide once normalized. Every
--      row lands in one seeded namespace, where such a pair would violate the
--      new partial unique. Remediation is the operator's call: this migration
--      fails fast and never auto-renames or rehomes data.
--   2. Seed-then-backfill ordering. `namespace_id` is required, but the columns
--      have to exist and be filled before they can be `NOT NULL`, so they are
--      added nullable, backfilled from the seeded `default` row, and only then
--      tightened. No permanent column default is added: a caller must always
--      name the namespace it means.
--   3. A base and a derived metric may share one name. The two partial uniques
--      are per-catalog and per-namespace, never global.
--
-- ClickHouse migrations are untouched: a namespace is a control-plane scope, and
-- metric-version UUIDs remain the only series identity on the write path.
DO $$
DECLARE
  duplicate record;
BEGIN
  FOR duplicate IN
    SELECT 'metric' AS kind, lower(btrim("name")) AS normalized_name, count(*) AS live_count
      FROM "metric_definitions"
      WHERE "deleted_at" IS NULL
      GROUP BY lower(btrim("name"))
      HAVING count(*) > 1
    UNION ALL
    SELECT 'derived_metric' AS kind, lower(btrim("name")) AS normalized_name, count(*) AS live_count
      FROM "derived_metric_definitions"
      WHERE "deleted_at" IS NULL
      GROUP BY lower(btrim("name"))
      HAVING count(*) > 1
    ORDER BY 1, 2
  LOOP
    RAISE EXCEPTION 'metric namespace migration blocked by duplicate live names'
      USING
        DETAIL = format(
          'kind=%s normalized_name=%L live_count=%s',
          duplicate.kind,
          duplicate.normalized_name,
          duplicate.live_count
        ),
        HINT = 'Rename or soft-delete duplicates, then rerun the migration';
  END LOOP;
END
$$;--> statement-breakpoint
CREATE TABLE "namespaces" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"is_default" boolean DEFAULT false NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "namespaces_revision_positive_check" CHECK ("namespaces"."revision" > 0),
	CONSTRAINT "namespaces_name_length_check" CHECK (length(btrim("namespaces"."name")) BETWEEN 1 AND 63 AND "namespaces"."name" = btrim("namespaces"."name")),
	CONSTRAINT "namespaces_default_live_check" CHECK (NOT "namespaces"."is_default" OR "namespaces"."deleted_at" IS NULL)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "namespaces_live_name_key" ON "namespaces" USING btree (lower(btrim("name"))) WHERE "namespaces"."deleted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "namespaces_one_default_key" ON "namespaces" USING btree ("is_default") WHERE "namespaces"."is_default" AND "namespaces"."deleted_at" IS NULL;--> statement-breakpoint
INSERT INTO "namespaces" ("name", "is_default", "revision") VALUES ('default', true, 1);--> statement-breakpoint
ALTER TABLE "derived_metric_definitions" ADD COLUMN "namespace_id" uuid;--> statement-breakpoint
ALTER TABLE "metric_definitions" ADD COLUMN "namespace_id" uuid;--> statement-breakpoint
UPDATE "metric_definitions" SET "namespace_id" = (SELECT "id" FROM "namespaces" WHERE "is_default" AND "deleted_at" IS NULL);--> statement-breakpoint
UPDATE "derived_metric_definitions" SET "namespace_id" = (SELECT "id" FROM "namespaces" WHERE "is_default" AND "deleted_at" IS NULL);--> statement-breakpoint
ALTER TABLE "metric_definitions" ALTER COLUMN "namespace_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "derived_metric_definitions" ALTER COLUMN "namespace_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "derived_metric_definitions" ADD CONSTRAINT "derived_metric_definitions_namespace_id_namespaces_id_fk" FOREIGN KEY ("namespace_id") REFERENCES "public"."namespaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metric_definitions" ADD CONSTRAINT "metric_definitions_namespace_id_namespaces_id_fk" FOREIGN KEY ("namespace_id") REFERENCES "public"."namespaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "derived_metric_definitions_namespace_live_name_key" ON "derived_metric_definitions" USING btree ("namespace_id",lower(btrim("name"))) WHERE "derived_metric_definitions"."deleted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "metric_definitions_namespace_live_name_key" ON "metric_definitions" USING btree ("namespace_id",lower(btrim("name"))) WHERE "metric_definitions"."deleted_at" IS NULL;
