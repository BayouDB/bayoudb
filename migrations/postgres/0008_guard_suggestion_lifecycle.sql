CREATE OR REPLACE FUNCTION reject_invalid_suggestion_update() RETURNS trigger AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.kind IS DISTINCT FROM OLD.kind
    OR NEW.scope_key IS DISTINCT FROM OLD.scope_key
    OR NEW.descriptor_id IS DISTINCT FROM OLD.descriptor_id
    OR NEW.proposal IS DISTINCT FROM OLD.proposal
    OR NEW.evidence_sample_ids IS DISTINCT FROM OLD.evidence_sample_ids
    OR NEW.evidence_shape_hash IS DISTINCT FROM OLD.evidence_shape_hash
    OR NEW.fingerprint IS DISTINCT FROM OLD.fingerprint
    OR NEW.provider IS DISTINCT FROM OLD.provider
    OR NEW.model IS DISTINCT FROM OLD.model
    OR NEW.prompt_version IS DISTINCT FROM OLD.prompt_version
    OR NEW.provider_request_id IS DISTINCT FROM OLD.provider_request_id
    OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'suggestion proposal and audit identity are immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.status <> 'suggested' OR NEW.status NOT IN ('accepted', 'dismissed') THEN
    RAISE EXCEPTION 'suggestion lifecycle permits only suggested to accepted or dismissed' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER suggestions_immutable_lifecycle
BEFORE UPDATE ON suggestions
FOR EACH ROW EXECUTE FUNCTION reject_invalid_suggestion_update();
