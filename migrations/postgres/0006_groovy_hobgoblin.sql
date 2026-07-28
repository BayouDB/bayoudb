CREATE TABLE "admin_login_throttle" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"failed_attempts" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "admin_login_throttle_singleton_check" CHECK ("admin_login_throttle"."singleton"),
	CONSTRAINT "admin_login_throttle_failed_attempts_nonnegative_check" CHECK ("admin_login_throttle"."failed_attempts" >= 0)
);
--> statement-breakpoint
INSERT INTO "admin_login_throttle" ("singleton") VALUES (true);
