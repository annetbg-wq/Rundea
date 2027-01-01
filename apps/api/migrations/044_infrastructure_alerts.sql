-- Durable operator notifications; one active episode per node and code.
CREATE TABLE IF NOT EXISTS infrastructure_alerts (
 id uuid PRIMARY KEY,
 node_id uuid NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
 code text NOT NULL CHECK(code IN ('OFFLINE','HEARTBEAT_STALE','DISK_TELEMETRY_STALE','DISK_CRITICAL','DISK_LOW','DISK_FAST_GROWTH','MEMORY_LOW','CPU_PRESSURE','CLEANUP_OUTCOME_UNKNOWN','MAINTENANCE_ATTENTION','HOST_MAINTENANCE_UNKNOWN')),
 severity text NOT NULL CHECK(severity IN ('WARNING','CRITICAL')),
 opened_at timestamptz NOT NULL DEFAULT now(),
 last_seen_at timestamptz NOT NULL DEFAULT now(),
 acknowledged_at timestamptz,
 resolved_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS infrastructure_alerts_active_unique ON infrastructure_alerts(node_id,code) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS infrastructure_alerts_feed ON infrastructure_alerts(opened_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS infrastructure_alerts_unread ON infrastructure_alerts(opened_at DESC) WHERE acknowledged_at IS NULL AND resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS infrastructure_alerts_closed_retention ON infrastructure_alerts(resolved_at) WHERE resolved_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS node_host_actions_reboot_reconcile ON node_host_actions(node_id,started_at) WHERE kind='REBOOT' AND status IN ('REBOOT_REQUESTED','UNKNOWN') AND acknowledged_at IS NULL;
