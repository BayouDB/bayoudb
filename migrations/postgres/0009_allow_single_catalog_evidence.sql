ALTER TABLE "suggestions" DROP CONSTRAINT "suggestions_evidence_array_check";
ALTER TABLE "suggestions" ADD CONSTRAINT "suggestions_evidence_array_check"
  CHECK (jsonb_typeof("evidence_sample_ids") = 'array' AND jsonb_array_length("evidence_sample_ids") >= 1);
