ALTER TABLE "ai_recommendation_settings" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "recommendation_jobs" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "recommendation_schedule" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "recommendation_shape_state" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "recommendation_usage_daily" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "suggestions" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "ai_recommendation_settings" CASCADE;--> statement-breakpoint
DROP TABLE "recommendation_jobs" CASCADE;--> statement-breakpoint
DROP TABLE "recommendation_schedule" CASCADE;--> statement-breakpoint
DROP TABLE "recommendation_shape_state" CASCADE;--> statement-breakpoint
DROP TABLE "recommendation_usage_daily" CASCADE;--> statement-breakpoint
DROP TABLE "suggestions" CASCADE;--> statement-breakpoint
ALTER TABLE "descriptors" DROP CONSTRAINT "descriptors_sampling_ttl_hours_check";--> statement-breakpoint
ALTER TABLE "unmatched_sampling_config" DROP CONSTRAINT "unmatched_sampling_config_ttl_hours_check";--> statement-breakpoint
ALTER TABLE "unmatched_sampling_config" DROP CONSTRAINT "unmatched_sampling_config_revision_positive_check";--> statement-breakpoint
ALTER TABLE "roles" DROP CONSTRAINT "roles_permissions_check";--> statement-breakpoint
ALTER TABLE "roles" DROP CONSTRAINT "roles_namespace_scope_check";--> statement-breakpoint
DELETE FROM "roles"
WHERE "system_key" IS NULL
  AND "permissions" <@ ARRAY['sampling:write', 'ai_settings:write', 'suggestions:read', 'suggestions:write']::control_permission[];--> statement-breakpoint
UPDATE "roles"
SET "permissions" = array_remove(
  array_remove(
    array_remove(
      array_remove("permissions", 'sampling:write'::control_permission),
      'ai_settings:write'::control_permission
    ),
    'suggestions:read'::control_permission
  ),
  'suggestions:write'::control_permission
)
WHERE "permissions" && ARRAY['sampling:write', 'ai_settings:write', 'suggestions:read', 'suggestions:write']::control_permission[];--> statement-breakpoint
ALTER TABLE "roles" ALTER COLUMN "permissions" SET DATA TYPE text;--> statement-breakpoint
DROP TYPE "public"."control_permission";--> statement-breakpoint
CREATE TYPE "public"."control_permission" AS ENUM('descriptors:read', 'descriptors:write', 'definitions:read', 'definitions:write', 'namespaces:manage', 'ingestion_keys:read', 'ingestion_keys:write', 'validation:write', 'descriptor_samples:read', 'unmatched_samples:read', 'queries:read');--> statement-breakpoint
ALTER TABLE "roles" ALTER COLUMN "permissions" SET DATA TYPE "public"."control_permission"[] USING "permissions"::"public"."control_permission"[];--> statement-breakpoint
ALTER TABLE "roles" ADD CONSTRAINT "roles_permissions_check" CHECK ((
  "roles"."system_key" = 'administrator' AND "roles"."permissions" IS NULL
) OR (
  "roles"."system_key" IS NULL
  AND "roles"."permissions" IS NOT NULL
  AND cardinality("roles"."permissions") > 0
));--> statement-breakpoint
ALTER TABLE "roles" ADD CONSTRAINT "roles_namespace_scope_check" CHECK ("roles"."namespace_scope" = 'all' OR (
  "roles"."permissions" && ARRAY[
    'definitions:read',
    'definitions:write',
    'queries:read'
  ]::control_permission[]
));--> statement-breakpoint
ALTER TABLE "descriptors" DROP COLUMN "sampling_enabled";--> statement-breakpoint
ALTER TABLE "descriptors" DROP COLUMN "sampling_ttl_hours";--> statement-breakpoint
ALTER TABLE "unmatched_sampling_config" DROP COLUMN "enabled";--> statement-breakpoint
ALTER TABLE "unmatched_sampling_config" DROP COLUMN "ttl_hours";--> statement-breakpoint
ALTER TABLE "unmatched_sampling_config" DROP COLUMN "revision";--> statement-breakpoint
DROP TYPE "public"."ai_scope_kind";--> statement-breakpoint
DROP TYPE "public"."recommendation_job_status";--> statement-breakpoint
DROP TYPE "public"."recommendation_trigger";--> statement-breakpoint
DROP TYPE "public"."suggestion_kind";--> statement-breakpoint
DROP TYPE "public"."suggestion_status";
