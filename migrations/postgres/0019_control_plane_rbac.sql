CREATE TYPE "public"."control_permission" AS ENUM('descriptors:read', 'descriptors:write', 'definitions:read', 'definitions:write', 'namespaces:manage', 'ingestion_keys:read', 'ingestion_keys:write', 'validation:write', 'descriptor_samples:read', 'unmatched_samples:read', 'sampling:write', 'ai_settings:write', 'suggestions:read', 'suggestions:write', 'queries:read');--> statement-breakpoint
CREATE TYPE "public"."role_namespace_scope" AS ENUM('all', 'selected');--> statement-breakpoint
CREATE TABLE "login_throttle" (
	"credential_hash" text PRIMARY KEY NOT NULL,
	"failed_attempts" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "loginThrottle_credentialHash_check" CHECK ("login_throttle"."credential_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "loginThrottle_failedAttempts_nonnegative_check" CHECK ("login_throttle"."failed_attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "oauth_session_lineage" (
	"session_id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"session_generation" integer DEFAULT 1 NOT NULL,
	"authenticated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "oauthSessionLineage_sessionGeneration_positive_check" CHECK ("oauth_session_lineage"."session_generation" > 0),
	CONSTRAINT "oauthSessionLineage_expiry_check" CHECK ("oauth_session_lineage"."expires_at" > "oauth_session_lineage"."authenticated_at")
);
--> statement-breakpoint
CREATE TABLE "role_namespaces" (
	"role_id" uuid NOT NULL,
	"namespace_id" uuid NOT NULL,
	CONSTRAINT "role_namespaces_pk" PRIMARY KEY("role_id","namespace_id")
);
--> statement-breakpoint
CREATE TABLE "roles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"system_key" text,
	"permissions" "control_permission"[],
	"namespace_scope" "role_namespace_scope" DEFAULT 'all' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "roles_name_format_check" CHECK (length(btrim("roles"."name")) BETWEEN 1 AND 63 AND "roles"."name" = btrim("roles"."name")),
	CONSTRAINT "roles_description_length_check" CHECK ("roles"."description" IS NULL OR length("roles"."description") <= 255),
	CONSTRAINT "roles_system_key_check" CHECK ("roles"."system_key" IS NULL OR "roles"."system_key" = 'administrator'),
	CONSTRAINT "roles_revision_positive_check" CHECK ("roles"."revision" > 0),
	CONSTRAINT "roles_permissions_check" CHECK ((
        "roles"."system_key" = 'administrator' AND "roles"."permissions" IS NULL
      ) OR (
        "roles"."system_key" IS NULL
        AND "roles"."permissions" IS NOT NULL
        AND cardinality("roles"."permissions") > 0
      )),
	CONSTRAINT "roles_namespace_scope_check" CHECK ("roles"."namespace_scope" = 'all' OR (
        "roles"."permissions" && ARRAY[
          'definitions:read',
          'definitions:write',
          'queries:read'
        ]::control_permission[]
      ))
);
--> statement-breakpoint
INSERT INTO "roles" ("name", "system_key", "permissions", "namespace_scope", "revision")
SELECT 'Administrator', 'administrator', NULL, 'all', 1
WHERE NOT EXISTS (
  SELECT 1 FROM "roles" WHERE "system_key" = 'administrator'
);
--> statement-breakpoint
CREATE TABLE "user_roles" (
	"user_id" text NOT NULL,
	"role_id" uuid NOT NULL,
	CONSTRAINT "user_roles_pk" PRIMARY KEY("user_id","role_id")
);
--> statement-breakpoint
DROP TABLE IF EXISTS "admin_login_throttle" CASCADE;
ALTER TABLE "user" DROP CONSTRAINT "user_email_unique";--> statement-breakpoint
ALTER TABLE "oauth_refresh_token" DROP CONSTRAINT "oauth_refresh_token_session_id_session_id_fk";
--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "user_session_generation" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_userSessionGeneration_positive_check" CHECK ("session"."user_session_generation" > 0);--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "disabled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "must_change_password" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "authorization_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "session_generation" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_session_lineage" ADD CONSTRAINT "oauth_session_lineage_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
INSERT INTO "oauth_session_lineage" (
  "session_id",
  "user_id",
  "session_generation",
  "authenticated_at",
  "expires_at"
)
SELECT
  current_session."id",
  current_session."user_id",
  current_user_row."session_generation",
  current_session."created_at",
  current_session."expires_at" + INTERVAL '30 days'
FROM "session" AS current_session
INNER JOIN "user" AS current_user_row
  ON current_user_row."id" = current_session."user_id"
WHERE NOT EXISTS (
  SELECT 1
  FROM "oauth_session_lineage" AS lineage
  WHERE lineage."session_id" = current_session."id"
);
--> statement-breakpoint
ALTER TABLE "role_namespaces" ADD CONSTRAINT "role_namespaces_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."roles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_namespaces" ADD CONSTRAINT "role_namespaces_namespace_id_namespaces_id_fk" FOREIGN KEY ("namespace_id") REFERENCES "public"."namespaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."roles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "loginThrottle_updatedAt_idx" ON "login_throttle" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "oauthSessionLineage_userId_idx" ON "oauth_session_lineage" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "oauthSessionLineage_expiresAt_idx" ON "oauth_session_lineage" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "roleNamespaces_namespaceId_idx" ON "role_namespaces" USING btree ("namespace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "roles_name_lower_uidx" ON "roles" USING btree (lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "roles_system_key_uidx" ON "roles" USING btree ("system_key") WHERE "roles"."system_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "roles_namespaceScope_idx" ON "roles" USING btree ("namespace_scope");--> statement-breakpoint
CREATE INDEX "userRoles_roleId_idx" ON "user_roles" USING btree ("role_id");--> statement-breakpoint
CREATE UNIQUE INDEX "user_email_lower_uidx" ON "user" USING btree (lower("email"));--> statement-breakpoint
ALTER TABLE "user" ADD CONSTRAINT "user_authorizationRevision_positive_check" CHECK ("user"."authorization_revision" > 0);--> statement-breakpoint
ALTER TABLE "user" ADD CONSTRAINT "user_sessionGeneration_positive_check" CHECK ("user"."session_generation" > 0);