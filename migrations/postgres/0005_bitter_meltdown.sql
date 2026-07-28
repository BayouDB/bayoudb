CREATE TABLE "unmatched_sampling_config" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"ttl_hours" integer DEFAULT 24 NOT NULL,
	"sample_scope_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	CONSTRAINT "unmatched_sampling_config_sample_scope_id_unique" UNIQUE("sample_scope_id"),
	CONSTRAINT "unmatched_sampling_config_singleton_check" CHECK ("unmatched_sampling_config"."singleton"),
	CONSTRAINT "unmatched_sampling_config_ttl_hours_check" CHECK ("unmatched_sampling_config"."ttl_hours" BETWEEN 1 AND 720)
);
--> statement-breakpoint
INSERT INTO "unmatched_sampling_config" ("singleton") VALUES (true);
--> statement-breakpoint
ALTER TABLE "descriptors" ADD COLUMN "sampling_enabled" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "descriptors" ADD COLUMN "sampling_ttl_hours" integer DEFAULT 168 NOT NULL;
--> statement-breakpoint
ALTER TABLE "descriptors" ADD CONSTRAINT "descriptors_sampling_ttl_hours_check" CHECK ("descriptors"."sampling_ttl_hours" BETWEEN 1 AND 720);
--> statement-breakpoint
UPDATE "snapshot_state" SET "snapshot_version" = "snapshot_version" + 1 WHERE "singleton" = true;
