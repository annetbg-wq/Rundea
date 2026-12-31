-- The host worker, not the API container, owns privileged platform upgrades.
CREATE TABLE IF NOT EXISTS platform_update_host (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  current_sha text CHECK (current_sha ~ '^[0-9a-f]{40}$'),
  available_sha text CHECK (available_sha ~ '^[0-9a-f]{40}$'),
  checked_at timestamptz,
  last_seen_at timestamptz,
  check_error text
);
INSERT INTO platform_update_host(singleton) VALUES(true) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS platform_update_jobs (
  id uuid PRIMARY KEY,
  previous_sha text NOT NULL CHECK (previous_sha ~ '^[0-9a-f]{40}$'),
  target_sha text NOT NULL CHECK (target_sha ~ '^[0-9a-f]{40}$' AND target_sha <> previous_sha),
  status text NOT NULL CHECK (status IN ('QUEUED','RUNNING','SUCCEEDED','FAILED','ROLLED_BACK','RECOVERY_REQUIRED')),
  phase text NOT NULL CHECK (phase IN ('QUEUED','PREPARING','SWITCHING','VERIFYING','ROLLBACK','DONE')),
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS platform_update_single_active
  ON platform_update_jobs((true)) WHERE status IN ('QUEUED','RUNNING','RECOVERY_REQUIRED');

-- Shared advisory lock on transitions into active operations; the updater
-- takes the exclusive lock when claiming an idle platform. This also covers
-- webhook and background dispatch paths without relying on browser state.
CREATE OR REPLACE FUNCTION platform_update_guard() RETURNS trigger AS $$
BEGIN
  IF NOT (NEW.status = ANY(TG_ARGV)) THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status = ANY(TG_ARGV) THEN RETURN NEW; END IF;
  END IF;
  PERFORM pg_advisory_xact_lock_shared(72616370125::bigint);
  IF EXISTS(SELECT 1 FROM platform_update_jobs WHERE status IN ('RUNNING','RECOVERY_REQUIRED')) THEN
    RAISE EXCEPTION 'platform update in progress; retry after completion' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS platform_update_guard ON deployments;
CREATE TRIGGER platform_update_guard BEFORE INSERT OR UPDATE OF status ON deployments
FOR EACH ROW EXECUTE FUNCTION platform_update_guard('QUEUED','BUILDING','DEPLOYING','HEALTHCHECK');
DROP TRIGGER IF EXISTS platform_update_guard ON build_jobs;
CREATE TRIGGER platform_update_guard BEFORE INSERT OR UPDATE OF status ON build_jobs
FOR EACH ROW EXECUTE FUNCTION platform_update_guard('QUEUED','CLAIMED','BUILDING');
DROP TRIGGER IF EXISTS platform_update_guard ON runtime_actions;
CREATE TRIGGER platform_update_guard BEFORE INSERT OR UPDATE OF status ON runtime_actions
FOR EACH ROW EXECUTE FUNCTION platform_update_guard('RUNNING');
DROP TRIGGER IF EXISTS platform_update_guard ON node_maintenance_actions;
CREATE TRIGGER platform_update_guard BEFORE INSERT OR UPDATE OF status ON node_maintenance_actions
FOR EACH ROW EXECUTE FUNCTION platform_update_guard('RUNNING');
DROP TRIGGER IF EXISTS platform_update_guard ON node_qualifications;
CREATE TRIGGER platform_update_guard BEFORE INSERT OR UPDATE OF status ON node_qualifications
FOR EACH ROW EXECUTE FUNCTION platform_update_guard('RUNNING');
DROP TRIGGER IF EXISTS platform_update_guard ON node_ingress_reconciliations;
CREATE TRIGGER platform_update_guard BEFORE INSERT OR UPDATE OF status ON node_ingress_reconciliations
FOR EACH ROW EXECUTE FUNCTION platform_update_guard('RUNNING');
