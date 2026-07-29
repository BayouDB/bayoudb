ALTER TABLE "metric_definition_descriptors" ADD COLUMN "key_binding" jsonb;--> statement-breakpoint
-- NULL means the association is unbound: every value on that descriptor's
-- index. A bound association holds a non-empty array of
-- `{"path": …, "values": [TaggedScalar, …]}` entries. Deeper shape validation
-- deliberately stops here: the load-bearing rule -- a bound path must be a
-- *key* selector of that descriptor, never a match selector whose value is
-- already pinned -- needs a join against `descriptors.selectors`, which a row
-- CHECK cannot see. The application layer (control-plane validation and the
-- engine snapshot build) owns that rule, plus canonical decimal texts, unique
-- paths, unique values, and the 1,024-combination cross-product cap.
ALTER TABLE "metric_definition_descriptors" ADD CONSTRAINT "metric_definition_descriptors_key_binding_array_check"
  CHECK ("key_binding" IS NULL OR (jsonb_typeof("key_binding") = 'array' AND jsonb_array_length("key_binding") >= 1));--> statement-breakpoint
-- The serialized definition contract changed shape (`descriptorIds` became
-- `descriptors`) without any row changing, so bump the singleton once. Without
-- this an engine holding the previous ETag would receive a 304 and keep serving
-- a snapshot form that no longer exists.
UPDATE "snapshot_state" SET "snapshot_version" = "snapshot_version" + 1 WHERE "singleton" = true;
