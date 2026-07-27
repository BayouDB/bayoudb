CREATE TYPE "public"."metric_value_type" AS ENUM('numeric', 'string');--> statement-breakpoint
CREATE TABLE "metric_definition_versions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"definition_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"value_expression" text NOT NULL,
	"filter_expression" text,
	"value_type" "metric_value_type" NOT NULL,
	"granularity_seconds" integer NOT NULL,
	"is_current" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "metric_definition_versions_definition_version_key" UNIQUE("definition_id","version"),
	CONSTRAINT "metric_definition_versions_version_positive_check" CHECK ("metric_definition_versions"."version" > 0),
	CONSTRAINT "metric_definition_versions_granularity_positive_check" CHECK ("metric_definition_versions"."granularity_seconds" > 0)
);
--> statement-breakpoint
CREATE TABLE "metric_definitions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "snapshot_state" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"snapshot_version" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "snapshot_state_singleton_check" CHECK ("snapshot_state"."singleton"),
	CONSTRAINT "snapshot_state_version_nonnegative_check" CHECK ("snapshot_state"."snapshot_version" >= 0)
);
--> statement-breakpoint
INSERT INTO "snapshot_state" ("singleton", "snapshot_version") VALUES (true, 0);
--> statement-breakpoint
ALTER TABLE "metric_definition_versions" ADD CONSTRAINT "metric_versions_definition_fk" FOREIGN KEY ("definition_id") REFERENCES "public"."metric_definitions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "metric_definition_versions_one_current_idx" ON "metric_definition_versions" USING btree ("definition_id") WHERE "metric_definition_versions"."is_current";