CREATE TABLE "deployment_storage" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"connection_id" uuid NOT NULL,
	CONSTRAINT "deployment_storage_singleton_check" CHECK ("deployment_storage"."singleton")
);
--> statement-breakpoint
CREATE TABLE "storage_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"host" text NOT NULL,
	"port" integer NOT NULL,
	"secure" boolean NOT NULL,
	"database" text NOT NULL,
	"username" text NOT NULL,
	"encrypted_password" text NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"schema_version" integer NOT NULL,
	CONSTRAINT "storage_connection_port_check" CHECK ("storage_connections"."port" BETWEEN 1 AND 65535),
	CONSTRAINT "storage_connection_revision_check" CHECK ("storage_connections"."revision" > 0 AND "storage_connections"."schema_version" > 0)
);
--> statement-breakpoint
ALTER TABLE "deployment_storage" ADD CONSTRAINT "deployment_storage_connection_id_storage_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."storage_connections"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
-- Snapshot v4 adds a required nullable storage connection.
UPDATE "snapshot_state" SET "snapshot_version" = "snapshot_version" + 1 WHERE "singleton" = true;
