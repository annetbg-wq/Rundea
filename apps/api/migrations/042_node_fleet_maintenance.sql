-- Optional low-cost fleet telemetry and explicit per-node maintenance policy.
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS host_memory_total_bytes bigint,
  ADD COLUMN IF NOT EXISTS host_memory_available_bytes bigint,
  ADD COLUMN IF NOT EXISTS host_cpu_count integer,
  ADD COLUMN IF NOT EXISTS host_load_one double precision,
  ADD COLUMN IF NOT EXISTS host_resource_sampled_at timestamptz,
  ADD COLUMN IF NOT EXISTS disk_baseline_available_bytes bigint,
  ADD COLUMN IF NOT EXISTS disk_baseline_at timestamptz;
ALTER TABLE node_storage_actions ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'MANUAL'
  CHECK (origin IN ('MANUAL','AUTOMATIC'));
CREATE TABLE IF NOT EXISTS node_storage_policies (
  node_id uuid PRIMARY KEY REFERENCES nodes(id) ON DELETE RESTRICT,
  mode text NOT NULL DEFAULT 'DISABLED' CHECK(mode IN ('DISABLED','PREVIEW','AUTOMATIC')),
  interval_hours integer NOT NULL DEFAULT 24 CHECK(interval_hours BETWEEN 1 AND 168),
  min_free_percent integer NOT NULL DEFAULT 20 CHECK(min_free_percent BETWEEN 5 AND 50),
  prune_build_cache boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_attempt_at timestamptz,
  last_state text CHECK(last_state IN ('RUNNING','PREVIEW','NOOP','SUCCEEDED','PARTIAL','FAILED','UNKNOWN')),
  last_candidate_count integer CHECK(last_candidate_count BETWEEN 0 AND 64),
  last_reclaimed_bytes bigint CHECK(last_reclaimed_bytes >= 0),
  run_token uuid,
  lease_until timestamptz,
  CONSTRAINT storage_policy_lease_pair CHECK ((run_token IS NULL) = (lease_until IS NULL))
);
CREATE INDEX IF NOT EXISTS node_storage_policies_due ON node_storage_policies(last_attempt_at,node_id) WHERE mode <> 'DISABLED';
