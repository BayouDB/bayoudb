ALTER TABLE "derived_metric_inputs" ADD COLUMN "offset_seconds" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "derived_metric_inputs" ADD CONSTRAINT "derived_metric_inputs_offset_check" CHECK ("derived_metric_inputs"."offset_seconds" >= 0 AND "derived_metric_inputs"."offset_seconds" <= 31622400);
