CREATE TABLE "ingestion_api_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"key_prefix" text NOT NULL,
	"sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "ingestion_api_keys_sha256_unique" UNIQUE("sha256"),
	CONSTRAINT "ingestion_api_keys_name_nonempty_check" CHECK (length(btrim("ingestion_api_keys"."name")) > 0),
	CONSTRAINT "ingestion_api_keys_prefix_check" CHECK ("ingestion_api_keys"."key_prefix" ~ '^byu_[A-Za-z0-9_-]{8}$'),
	CONSTRAINT "ingestion_api_keys_sha256_check" CHECK ("ingestion_api_keys"."sha256" ~ '^[0-9a-f]{64}$')
);
