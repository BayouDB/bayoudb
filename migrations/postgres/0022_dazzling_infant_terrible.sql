CREATE TABLE "invitation" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"email" text NOT NULL,
	"role" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"inviter_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "member" (
	"id" text PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "member_organization_user_key" UNIQUE("organization_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "organization" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"logo" text,
	"metadata" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "organization_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "query_api_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" text DEFAULT nullif(current_setting('bayou.tenant_id', true), '') NOT NULL,
	"name" text NOT NULL,
	"sha256" text NOT NULL,
	"key_prefix" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "query_api_keys_sha256_unique" UNIQUE("sha256")
);
--> statement-breakpoint
INSERT INTO organization (id, name, slug) VALUES ('default', 'Default', 'default');
--> statement-breakpoint
SELECT set_config('bayou.tenant_id', 'default', true);
--> statement-breakpoint
-- Outstanding grants predate tenant binding; require fresh authorization.
DELETE FROM oauth_access_token;
DELETE FROM oauth_refresh_token;
DELETE FROM oauth_consent;
DELETE FROM oauth_session_lineage;
DELETE FROM session;
--> statement-breakpoint
INSERT INTO member (id, organization_id, user_id, role)
SELECT gen_random_uuid()::text, 'default', id, 'member' FROM "user";
--> statement-breakpoint
DROP INDEX "namespaces_live_name_key";--> statement-breakpoint
DROP INDEX "namespaces_one_default_key";--> statement-breakpoint
DROP INDEX "roles_name_lower_uidx";--> statement-breakpoint
DROP INDEX "roles_system_key_uidx";--> statement-breakpoint
ALTER TABLE "unmatched_sampling_config" DROP CONSTRAINT "unmatched_sampling_config_pkey";--> statement-breakpoint
ALTER TABLE "derived_metric_definitions" ADD COLUMN "tenant_id" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "derived_metric_inputs" ADD COLUMN "tenant_id" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "derived_metric_versions" ADD COLUMN "tenant_id" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "descriptors" ADD COLUMN "tenant_id" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "ingestion_api_keys" ADD COLUMN "tenant_id" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "metric_definition_descriptors" ADD COLUMN "tenant_id" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "metric_definition_versions" ADD COLUMN "tenant_id" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "metric_definitions" ADD COLUMN "tenant_id" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "namespaces" ADD COLUMN "tenant_id" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "oauth_session_lineage" ADD COLUMN "tenant_id" text NOT NULL;--> statement-breakpoint
ALTER TABLE "role_namespaces" ADD COLUMN "tenant_id" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "roles" ADD COLUMN "tenant_id" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "active_organization_id" text;--> statement-breakpoint
ALTER TABLE "unmatched_sampling_config" ADD COLUMN "tenant_id" text PRIMARY KEY DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "user_roles" ADD COLUMN "tenant_id" text DEFAULT 'default' NOT NULL;--> statement-breakpoint
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_inviter_id_user_id_fk" FOREIGN KEY ("inviter_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_organization_id_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "query_api_keys" ADD CONSTRAINT "query_api_keys_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "derived_metric_definitions" ADD CONSTRAINT "derived_metric_definitions_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "derived_metric_inputs" ADD CONSTRAINT "derived_metric_inputs_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "derived_metric_versions" ADD CONSTRAINT "derived_metric_versions_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "descriptors" ADD CONSTRAINT "descriptors_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingestion_api_keys" ADD CONSTRAINT "ingestion_api_keys_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metric_definition_descriptors" ADD CONSTRAINT "metric_definition_descriptors_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metric_definition_versions" ADD CONSTRAINT "metric_definition_versions_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "metric_definitions" ADD CONSTRAINT "metric_definitions_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "namespaces" ADD CONSTRAINT "namespaces_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "oauth_session_lineage" ADD CONSTRAINT "oauth_session_lineage_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_namespaces" ADD CONSTRAINT "role_namespaces_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "roles" ADD CONSTRAINT "roles_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_active_organization_id_organization_id_fk" FOREIGN KEY ("active_organization_id") REFERENCES "public"."organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "unmatched_sampling_config" ADD CONSTRAINT "unmatched_sampling_config_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_roles" ADD CONSTRAINT "user_roles_tenant_id_organization_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "namespaces_live_name_key" ON "namespaces" USING btree ("tenant_id",lower(btrim("name"))) WHERE "namespaces"."deleted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "namespaces_one_default_key" ON "namespaces" USING btree ("tenant_id") WHERE "namespaces"."is_default" AND "namespaces"."deleted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "roles_name_lower_uidx" ON "roles" USING btree ("tenant_id",lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "roles_system_key_uidx" ON "roles" USING btree ("tenant_id","system_key") WHERE "roles"."system_key" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE roles ADD CONSTRAINT roles_tenant_id_key UNIQUE (tenant_id, id);
--> statement-breakpoint
ALTER TABLE ingestion_api_keys ADD CONSTRAINT ingestion_api_keys_tenant_id_key UNIQUE (tenant_id, id);
--> statement-breakpoint
ALTER TABLE query_api_keys ADD CONSTRAINT query_api_keys_tenant_id_key UNIQUE (tenant_id, id);
--> statement-breakpoint
ALTER TABLE descriptors ADD CONSTRAINT descriptors_tenant_id_key UNIQUE (tenant_id, id);
--> statement-breakpoint
ALTER TABLE namespaces ADD CONSTRAINT namespaces_tenant_id_key UNIQUE (tenant_id, id);
--> statement-breakpoint
ALTER TABLE metric_definitions ADD CONSTRAINT metric_definitions_tenant_id_key UNIQUE (tenant_id, id);
--> statement-breakpoint
ALTER TABLE metric_definition_versions ADD CONSTRAINT metric_definition_versions_tenant_id_key UNIQUE (tenant_id, id);
--> statement-breakpoint
ALTER TABLE derived_metric_definitions ADD CONSTRAINT derived_metric_definitions_tenant_id_key UNIQUE (tenant_id, id);
--> statement-breakpoint
ALTER TABLE derived_metric_versions ADD CONSTRAINT derived_metric_versions_tenant_id_key UNIQUE (tenant_id, id);
--> statement-breakpoint
ALTER TABLE user_roles ADD CONSTRAINT user_roles_role_id_tenant_fk FOREIGN KEY (tenant_id, role_id) REFERENCES roles (tenant_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE user_roles ADD CONSTRAINT user_roles_user_id_tenant_fk FOREIGN KEY (tenant_id, user_id) REFERENCES member (organization_id, user_id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE role_namespaces ADD CONSTRAINT role_namespaces_role_id_tenant_fk FOREIGN KEY (tenant_id, role_id) REFERENCES roles (tenant_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE role_namespaces ADD CONSTRAINT role_namespaces_namespace_id_tenant_fk FOREIGN KEY (tenant_id, namespace_id) REFERENCES namespaces (tenant_id, id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE metric_definitions ADD CONSTRAINT metric_definitions_namespace_id_tenant_fk FOREIGN KEY (tenant_id, namespace_id) REFERENCES namespaces (tenant_id, id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE derived_metric_definitions ADD CONSTRAINT derived_metric_definitions_namespace_id_tenant_fk FOREIGN KEY (tenant_id, namespace_id) REFERENCES namespaces (tenant_id, id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE metric_definition_versions ADD CONSTRAINT metric_definition_versions_definition_id_tenant_fk FOREIGN KEY (tenant_id, definition_id) REFERENCES metric_definitions (tenant_id, id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE derived_metric_versions ADD CONSTRAINT derived_metric_versions_definition_id_tenant_fk FOREIGN KEY (tenant_id, definition_id) REFERENCES derived_metric_definitions (tenant_id, id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE metric_definition_descriptors ADD CONSTRAINT metric_definition_descriptors_definition_id_tenant_fk FOREIGN KEY (tenant_id, definition_id) REFERENCES metric_definitions (tenant_id, id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE metric_definition_descriptors ADD CONSTRAINT metric_definition_descriptors_descriptor_id_tenant_fk FOREIGN KEY (tenant_id, descriptor_id) REFERENCES descriptors (tenant_id, id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE derived_metric_inputs ADD CONSTRAINT derived_metric_inputs_derived_version_id_tenant_fk FOREIGN KEY (tenant_id, derived_version_id) REFERENCES derived_metric_versions (tenant_id, id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE derived_metric_inputs ADD CONSTRAINT derived_metric_inputs_source_definition_id_tenant_fk FOREIGN KEY (tenant_id, source_definition_id) REFERENCES metric_definitions (tenant_id, id) ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE derived_metric_inputs ADD CONSTRAINT derived_metric_inputs_source_metric_version_id_tenant_fk FOREIGN KEY (tenant_id, source_metric_version_id) REFERENCES metric_definition_versions (tenant_id, id) ON DELETE RESTRICT;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bayou_tenant') THEN
    CREATE ROLE bayou_tenant NOLOGIN NOSUPERUSER NOBYPASSRLS;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bayou_tenant' AND (rolsuper OR rolbypassrls OR rolcanlogin)) THEN
    RAISE EXCEPTION 'bayou_tenant must be a restricted NOLOGIN role';
  END IF;
  EXECUTE format('GRANT bayou_tenant TO %I', current_user);
END $$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO bayou_tenant;
--> statement-breakpoint
ALTER TABLE roles ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON roles TO bayou_tenant USING (tenant_id = nullif(current_setting('bayou.tenant_id', true), '')) WITH CHECK (tenant_id = nullif(current_setting('bayou.tenant_id', true), ''));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON roles TO bayou_tenant;
--> statement-breakpoint
ALTER TABLE user_roles ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON user_roles TO bayou_tenant USING (tenant_id = nullif(current_setting('bayou.tenant_id', true), '')) WITH CHECK (tenant_id = nullif(current_setting('bayou.tenant_id', true), ''));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON user_roles TO bayou_tenant;
--> statement-breakpoint
ALTER TABLE ingestion_api_keys ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON ingestion_api_keys TO bayou_tenant USING (tenant_id = nullif(current_setting('bayou.tenant_id', true), '')) WITH CHECK (tenant_id = nullif(current_setting('bayou.tenant_id', true), ''));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ingestion_api_keys TO bayou_tenant;
--> statement-breakpoint
ALTER TABLE query_api_keys ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON query_api_keys TO bayou_tenant USING (tenant_id = nullif(current_setting('bayou.tenant_id', true), '')) WITH CHECK (tenant_id = nullif(current_setting('bayou.tenant_id', true), ''));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON query_api_keys TO bayou_tenant;
--> statement-breakpoint
ALTER TABLE descriptors ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON descriptors TO bayou_tenant USING (tenant_id = nullif(current_setting('bayou.tenant_id', true), '')) WITH CHECK (tenant_id = nullif(current_setting('bayou.tenant_id', true), ''));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON descriptors TO bayou_tenant;
--> statement-breakpoint
ALTER TABLE unmatched_sampling_config ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON unmatched_sampling_config TO bayou_tenant USING (tenant_id = nullif(current_setting('bayou.tenant_id', true), '')) WITH CHECK (tenant_id = nullif(current_setting('bayou.tenant_id', true), ''));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON unmatched_sampling_config TO bayou_tenant;
--> statement-breakpoint
ALTER TABLE namespaces ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON namespaces TO bayou_tenant USING (tenant_id = nullif(current_setting('bayou.tenant_id', true), '')) WITH CHECK (tenant_id = nullif(current_setting('bayou.tenant_id', true), ''));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON namespaces TO bayou_tenant;
--> statement-breakpoint
ALTER TABLE role_namespaces ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON role_namespaces TO bayou_tenant USING (tenant_id = nullif(current_setting('bayou.tenant_id', true), '')) WITH CHECK (tenant_id = nullif(current_setting('bayou.tenant_id', true), ''));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON role_namespaces TO bayou_tenant;
--> statement-breakpoint
ALTER TABLE metric_definitions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON metric_definitions TO bayou_tenant USING (tenant_id = nullif(current_setting('bayou.tenant_id', true), '')) WITH CHECK (tenant_id = nullif(current_setting('bayou.tenant_id', true), ''));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON metric_definitions TO bayou_tenant;
--> statement-breakpoint
ALTER TABLE metric_definition_versions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON metric_definition_versions TO bayou_tenant USING (tenant_id = nullif(current_setting('bayou.tenant_id', true), '')) WITH CHECK (tenant_id = nullif(current_setting('bayou.tenant_id', true), ''));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON metric_definition_versions TO bayou_tenant;
--> statement-breakpoint
ALTER TABLE metric_definition_descriptors ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON metric_definition_descriptors TO bayou_tenant USING (tenant_id = nullif(current_setting('bayou.tenant_id', true), '')) WITH CHECK (tenant_id = nullif(current_setting('bayou.tenant_id', true), ''));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON metric_definition_descriptors TO bayou_tenant;
--> statement-breakpoint
ALTER TABLE derived_metric_definitions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON derived_metric_definitions TO bayou_tenant USING (tenant_id = nullif(current_setting('bayou.tenant_id', true), '')) WITH CHECK (tenant_id = nullif(current_setting('bayou.tenant_id', true), ''));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON derived_metric_definitions TO bayou_tenant;
--> statement-breakpoint
ALTER TABLE derived_metric_versions ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON derived_metric_versions TO bayou_tenant USING (tenant_id = nullif(current_setting('bayou.tenant_id', true), '')) WITH CHECK (tenant_id = nullif(current_setting('bayou.tenant_id', true), ''));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON derived_metric_versions TO bayou_tenant;
--> statement-breakpoint
ALTER TABLE derived_metric_inputs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON derived_metric_inputs TO bayou_tenant USING (tenant_id = nullif(current_setting('bayou.tenant_id', true), '')) WITH CHECK (tenant_id = nullif(current_setting('bayou.tenant_id', true), ''));
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON derived_metric_inputs TO bayou_tenant;
--> statement-breakpoint
GRANT SELECT, UPDATE (snapshot_version) ON snapshot_state TO bayou_tenant;
--> statement-breakpoint
GRANT SELECT ON "user" TO bayou_tenant;
--> statement-breakpoint
GRANT UPDATE (authorization_revision, updated_at) ON "user" TO bayou_tenant;
--> statement-breakpoint
ALTER TABLE "user" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_members ON "user" TO bayou_tenant USING (EXISTS (SELECT 1 FROM member WHERE member.user_id = "user".id AND organization_id = current_setting('bayou.tenant_id', true)));
--> statement-breakpoint
GRANT SELECT ON member TO bayou_tenant;
--> statement-breakpoint
ALTER TABLE member ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_membership ON member TO bayou_tenant USING (organization_id = current_setting('bayou.tenant_id', true));
--> statement-breakpoint
GRANT SELECT (user_id, provider_id) ON account TO bayou_tenant;
--> statement-breakpoint
GRANT SELECT (user_id, expires_at, user_session_generation, active_organization_id) ON session TO bayou_tenant;
--> statement-breakpoint
SELECT set_config('bayou.tenant_id', '', true);

--> statement-breakpoint
ALTER TABLE derived_metric_definitions ALTER COLUMN tenant_id SET DEFAULT nullif(current_setting('bayou.tenant_id', true), '');
--> statement-breakpoint
ALTER TABLE derived_metric_inputs ALTER COLUMN tenant_id SET DEFAULT nullif(current_setting('bayou.tenant_id', true), '');
--> statement-breakpoint
ALTER TABLE derived_metric_versions ALTER COLUMN tenant_id SET DEFAULT nullif(current_setting('bayou.tenant_id', true), '');
--> statement-breakpoint
ALTER TABLE descriptors ALTER COLUMN tenant_id SET DEFAULT nullif(current_setting('bayou.tenant_id', true), '');
--> statement-breakpoint
ALTER TABLE ingestion_api_keys ALTER COLUMN tenant_id SET DEFAULT nullif(current_setting('bayou.tenant_id', true), '');
--> statement-breakpoint
ALTER TABLE metric_definition_descriptors ALTER COLUMN tenant_id SET DEFAULT nullif(current_setting('bayou.tenant_id', true), '');
--> statement-breakpoint
ALTER TABLE metric_definition_versions ALTER COLUMN tenant_id SET DEFAULT nullif(current_setting('bayou.tenant_id', true), '');
--> statement-breakpoint
ALTER TABLE metric_definitions ALTER COLUMN tenant_id SET DEFAULT nullif(current_setting('bayou.tenant_id', true), '');
--> statement-breakpoint
ALTER TABLE namespaces ALTER COLUMN tenant_id SET DEFAULT nullif(current_setting('bayou.tenant_id', true), '');
--> statement-breakpoint
ALTER TABLE role_namespaces ALTER COLUMN tenant_id SET DEFAULT nullif(current_setting('bayou.tenant_id', true), '');
--> statement-breakpoint
ALTER TABLE roles ALTER COLUMN tenant_id SET DEFAULT nullif(current_setting('bayou.tenant_id', true), '');
--> statement-breakpoint
ALTER TABLE unmatched_sampling_config ALTER COLUMN tenant_id SET DEFAULT nullif(current_setting('bayou.tenant_id', true), '');
--> statement-breakpoint
ALTER TABLE user_roles ALTER COLUMN tenant_id SET DEFAULT nullif(current_setting('bayou.tenant_id', true), '');

--> statement-breakpoint
UPDATE snapshot_state SET snapshot_version = snapshot_version + 1 WHERE singleton;
