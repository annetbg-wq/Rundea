-- Per-node audit journal. Store only bounded counts and measured bytes, not
-- deployment contents, secrets, arbitrary host paths or raw Docker output.
CREATE TABLE IF NOT EXISTS node_storage_actions (
  plan_id uuid PRIMARY KEY,
  node_id uuid NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
  status text NOT NULL CHECK (status IN ('RUNNING','SUCCEEDED','PARTIAL','UNKNOWN')),
  requested_tags integer NOT NULL CHECK (requested_tags BETWEEN 0 AND 64),
  requested_containers integer NOT NULL CHECK (requested_containers BETWEEN 0 AND 64),
  requested_cache boolean NOT NULL,
  removed_tags integer CHECK (removed_tags BETWEEN 0 AND 64),
  removed_containers integer CHECK (removed_containers BETWEEN 0 AND 64),
  reclaimed_bytes bigint CHECK (reclaimed_bytes >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS node_storage_actions_node_history ON node_storage_actions(node_id,created_at DESC,plan_id DESC);
