-- Separate one-shot host operation journal; no raw command/output or paths.
CREATE TABLE IF NOT EXISTS node_host_actions (
 id uuid PRIMARY KEY,
 node_id uuid NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
 kind text NOT NULL CHECK(kind IN ('START_SERVICE','STOP_SERVICE','RESTART_SERVICE','VACUUM_JOURNAL','CLEAN_APT_CACHE','REFRESH_APT_INDEX','UPDATE_OS','REBOOT','SYNC_PLATFORM_UPDATER')),
 status text NOT NULL CHECK(status IN ('PLANNED','RUNNING','SUCCEEDED','REBOOT_REQUESTED','FAILED','UNKNOWN','EXPIRED')),
 spec jsonb NOT NULL,
 preview jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL,
 started_at timestamptz,
 completed_at timestamptz,
 result_boot_id text,
 acknowledged_at timestamptz,
 error text
);
CREATE INDEX IF NOT EXISTS node_host_actions_history ON node_host_actions(node_id,created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS node_host_actions_active ON node_host_actions(node_id) WHERE status IN ('RUNNING','REBOOT_REQUESTED');
