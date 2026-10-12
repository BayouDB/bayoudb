CREATE TABLE "metric_backfills" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text DEFAULT nullif(current_setting('bayou.tenant_id', true), '') NOT NULL,
	"definition_id" uuid NOT NULL,
	"metric_id" uuid NOT NULL,
	"namespace_id" uuid NOT NULL,
	"snapshot" jsonb NOT NULL,
	"storage_connection_id" uuid NOT NULL,
	"storage_revision" integer NOT NULL,
	"from_ms" bigint NOT NULL,
	"to_ms" bigint NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"claim_token" uuid,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"scanned_events" integer DEFAULT 0 NOT NULL,
	"committed_rows" integer DEFAULT 0 NOT NULL,
	"error_code" text,
	CONSTRAINT "metric_backfills_metric_unique" UNIQUE("tenant_id","metric_id"),
	CONSTRAINT "metric_backfills_status_check" CHECK ("metric_backfills"."status" IN ('queued','running','completed','failed','interrupted')),
	CONSTRAINT "metric_backfills_range_check" CHECK ("metric_backfills"."from_ms" < "metric_backfills"."to_ms")
);
--> statement-breakpoint
ALTER TABLE "descriptors" ADD COLUMN "archive_retention_hours" integer;--> statement-breakpoint
ALTER TABLE "metric_backfills" ADD CONSTRAINT "metric_backfills_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "metric_backfills_status_index" ON "metric_backfills" USING btree ("status");--> statement-breakpoint
ALTER TABLE "descriptors" ADD CONSTRAINT "descriptors_archive_retention_check" CHECK ("descriptors"."archive_retention_hours" IN (1, 24, 168));
--> statement-breakpoint
ALTER TABLE metric_backfills ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON metric_backfills TO bayou_tenant
USING (tenant_id = nullif(current_setting('bayou.tenant_id', true), ''))
WITH CHECK (tenant_id = nullif(current_setting('bayou.tenant_id', true), ''));
--> statement-breakpoint
GRANT SELECT, INSERT ON metric_backfills TO bayou_tenant;
