-- READY is immutable revision history; lifecycle state is separate.
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS runtime_paused boolean NOT NULL DEFAULT false;
ALTER TABLE runtime_actions DROP CONSTRAINT IF EXISTS runtime_actions_kind_check;
ALTER TABLE runtime_actions ADD CONSTRAINT runtime_actions_kind_check CHECK (kind IN ('RESTART','PAUSE','RESUME'));

-- Preserve paused deployments and prohibit implicit resume via a GitHub push,
-- rollback or manual deploy. A deliberate, capacity-checked resume is required.
CREATE OR REPLACE FUNCTION rundea_guard_paused_deployment()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM deployments d
    WHERE d.status='READY' AND d.runtime_paused
      AND ((NEW.service_id IS NOT NULL AND d.service_id=NEW.service_id)
        OR (NEW.service_id IS NULL AND d.service_id IS NULL AND d.service_name=NEW.service_name))
  ) THEN
    RAISE EXCEPTION 'service is paused; resume it before deploying a new revision';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS deployments_guard_paused_before_insert ON deployments;
CREATE TRIGGER deployments_guard_paused_before_insert
BEFORE INSERT ON deployments FOR EACH ROW EXECUTE FUNCTION rundea_guard_paused_deployment();
