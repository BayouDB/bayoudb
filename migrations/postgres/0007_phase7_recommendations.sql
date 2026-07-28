CREATE TYPE "public"."ai_scope_kind" AS ENUM('unmatched', 'descriptor');--> statement-breakpoint
CREATE TYPE "public"."recommendation_job_status" AS ENUM('queued', 'running', 'succeeded', 'failed');--> statement-breakpoint
CREATE TYPE "public"."recommendation_trigger" AS ENUM('descriptor_created', 'consent_enabled', 'periodic', 'shape_drift');--> statement-breakpoint
CREATE TYPE "public"."suggestion_kind" AS ENUM('descriptor', 'definition');--> statement-breakpoint
CREATE TYPE "public"."suggestion_status" AS ENUM('suggested', 'accepted', 'dismissed');--> statement-breakpoint
CREATE TABLE "ai_recommendation_settings" (
	"scope_key" text PRIMARY KEY NOT NULL,
	"scope_kind" "ai_scope_kind" NOT NULL,
	"descriptor_id" uuid,
	"enabled" boolean DEFAULT false NOT NULL,
	"disclosure_version" text,
	"consented_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_recommendation_settings_scope_check" CHECK ((
      "ai_recommendation_settings"."scope_kind" = 'unmatched' AND "ai_recommendation_settings"."scope_key" = 'unmatched' AND "ai_recommendation_settings"."descriptor_id" IS NULL
    ) OR (
      "ai_recommendation_settings"."scope_kind" = 'descriptor' AND "ai_recommendation_settings"."scope_key" = "ai_recommendation_settings"."descriptor_id"::text AND "ai_recommendation_settings"."descriptor_id" IS NOT NULL
    )),
	CONSTRAINT "ai_recommendation_settings_consent_check" CHECK (NOT "ai_recommendation_settings"."enabled" OR ("ai_recommendation_settings"."disclosure_version" IS NOT NULL AND "ai_recommendation_settings"."consented_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "recommendation_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"scope_key" text NOT NULL,
	"descriptor_id" uuid,
	"trigger" "recommendation_trigger" NOT NULL,
	"trigger_key" text NOT NULL,
	"shape_hash" text,
	"status" "recommendation_job_status" DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 4 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	"last_error_kind" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "recommendation_jobs_trigger_key_unique" UNIQUE("trigger_key"),
	CONSTRAINT "recommendation_jobs_attempts_check" CHECK ("recommendation_jobs"."attempts" >= 0 AND "recommendation_jobs"."max_attempts" BETWEEN 1 AND 10 AND "recommendation_jobs"."attempts" <= "recommendation_jobs"."max_attempts"),
	CONSTRAINT "recommendation_jobs_scope_check" CHECK (("recommendation_jobs"."scope_key" = 'unmatched' AND "recommendation_jobs"."descriptor_id" IS NULL) OR ("recommendation_jobs"."scope_key" = "recommendation_jobs"."descriptor_id"::text AND "recommendation_jobs"."descriptor_id" IS NOT NULL)),
	CONSTRAINT "recommendation_jobs_shape_hash_check" CHECK ("recommendation_jobs"."shape_hash" IS NULL OR "recommendation_jobs"."shape_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "recommendation_schedule" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"last_periodic_at" timestamp with time zone,
	CONSTRAINT "recommendation_schedule_singleton_check" CHECK ("recommendation_schedule"."singleton")
);
--> statement-breakpoint
CREATE TABLE "recommendation_shape_state" (
	"scope_key" text PRIMARY KEY NOT NULL,
	"shape_hash" text NOT NULL,
	"committed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recommendation_shape_state_hash_check" CHECK ("recommendation_shape_state"."shape_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "recommendation_usage_daily" (
	"day_utc" text PRIMARY KEY NOT NULL,
	"calls" integer DEFAULT 0 NOT NULL,
	"input_bytes" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recommendation_usage_daily_day_check" CHECK ("recommendation_usage_daily"."day_utc" ~ '^\d{4}-\d{2}-\d{2}$'),
	CONSTRAINT "recommendation_usage_daily_nonnegative_check" CHECK ("recommendation_usage_daily"."calls" >= 0 AND "recommendation_usage_daily"."input_bytes" >= 0)
);
--> statement-breakpoint
CREATE TABLE "suggestions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" "suggestion_kind" NOT NULL,
	"scope_key" text NOT NULL,
	"descriptor_id" uuid,
	"proposal" jsonb NOT NULL,
	"evidence_sample_ids" jsonb NOT NULL,
	"evidence_shape_hash" text NOT NULL,
	"fingerprint" text NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"prompt_version" text NOT NULL,
	"provider_request_id" text,
	"status" "suggestion_status" DEFAULT 'suggested' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"accepted_at" timestamp with time zone,
	"dismissed_at" timestamp with time zone,
	CONSTRAINT "suggestions_scope_fingerprint_key" UNIQUE("kind","scope_key","fingerprint"),
	CONSTRAINT "suggestions_fingerprint_check" CHECK ("suggestions"."fingerprint" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "suggestions_shape_hash_check" CHECK ("suggestions"."evidence_shape_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "suggestions_evidence_array_check" CHECK (jsonb_typeof("suggestions"."evidence_sample_ids") = 'array' AND jsonb_array_length("suggestions"."evidence_sample_ids") >= 2),
	CONSTRAINT "suggestions_scope_check" CHECK (("suggestions"."kind" = 'descriptor' AND "suggestions"."scope_key" = 'unmatched' AND "suggestions"."descriptor_id" IS NULL) OR ("suggestions"."kind" = 'definition' AND "suggestions"."scope_key" = "suggestions"."descriptor_id"::text AND "suggestions"."descriptor_id" IS NOT NULL)),
	CONSTRAINT "suggestions_status_timestamps_check" CHECK (("suggestions"."status" = 'suggested' AND "suggestions"."accepted_at" IS NULL AND "suggestions"."dismissed_at" IS NULL) OR ("suggestions"."status" = 'accepted' AND "suggestions"."accepted_at" IS NOT NULL AND "suggestions"."dismissed_at" IS NULL) OR ("suggestions"."status" = 'dismissed' AND "suggestions"."dismissed_at" IS NOT NULL AND "suggestions"."accepted_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "ai_recommendation_settings" ADD CONSTRAINT "ai_recommendation_settings_descriptor_fk" FOREIGN KEY ("descriptor_id") REFERENCES "public"."descriptors"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recommendation_jobs" ADD CONSTRAINT "recommendation_jobs_descriptor_fk" FOREIGN KEY ("descriptor_id") REFERENCES "public"."descriptors"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "suggestions" ADD CONSTRAINT "suggestions_descriptor_fk" FOREIGN KEY ("descriptor_id") REFERENCES "public"."descriptors"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "recommendation_jobs_claim_idx" ON "recommendation_jobs" USING btree ("status","available_at","lease_expires_at");--> statement-breakpoint
INSERT INTO "ai_recommendation_settings" ("scope_key", "scope_kind", "enabled") VALUES ('unmatched', 'unmatched', false);--> statement-breakpoint
INSERT INTO "recommendation_schedule" ("singleton") VALUES (true);