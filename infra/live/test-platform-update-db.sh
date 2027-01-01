#!/usr/bin/env bash
set -euo pipefail
container="rundea-platform-test-$$"
trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT
docker run -d --name "$container" -e POSTGRES_PASSWORD=test postgres:17-alpine >/dev/null
## The temporary init server only listens on Unix sockets. Wait for the final TCP server.
ready=0
for _ in $(seq 1 45); do
  if docker exec "$container" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
if [[ "$ready" != 1 ]]; then
  docker logs "$container" >&2 || true
  exit 1
fi
sql() { docker exec -i -e PGPASSWORD=test "$container" psql -h 127.0.0.1 -X -v ON_ERROR_STOP=1 -U postgres -d postgres "$@"; }
sql <<'SQL'
CREATE TABLE deployments(status text NOT NULL);
CREATE TABLE build_jobs(status text NOT NULL);
CREATE TABLE runtime_actions(status text NOT NULL);
CREATE TABLE node_maintenance_actions(status text NOT NULL);
CREATE TABLE node_qualifications(status text NOT NULL);
CREATE TABLE node_ingress_reconciliations(status text NOT NULL);
SQL
sql < apps/api/migrations/040_platform_update.sql
# Migration is replayed at every API startup, including when an upgrade is active.
sql <<'SQL'
INSERT INTO platform_update_jobs(id, previous_sha, target_sha,status,phase)
VALUES ('00000000-0000-4000-8000-000000000001',repeat('a',40),repeat('b',40),'RUNNING','SWITCHING');
SQL
sql < apps/api/migrations/040_platform_update.sql
sql <<'SQL'
DO $$
DECLARE target record;
BEGIN
  FOR target IN SELECT * FROM (VALUES
    ('deployments','QUEUED'), ('build_jobs','CLAIMED'), ('runtime_actions','RUNNING'),
    ('node_maintenance_actions','RUNNING'), ('node_qualifications','RUNNING'),
    ('node_ingress_reconciliations','RUNNING')
  ) AS t(table_name,active_status)
  LOOP
    BEGIN
      EXECUTE format('INSERT INTO %I(status) VALUES (%L)', target.table_name, target.active_status);
      RAISE EXCEPTION 'active operation was admitted: %', target.table_name;
    EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
    END;
  END LOOP;
  INSERT INTO deployments(status) VALUES ('READY');
  BEGIN
    UPDATE deployments SET status='QUEUED' WHERE status='READY';
    RAISE EXCEPTION 'transition was admitted';
  EXCEPTION WHEN SQLSTATE '55000' THEN NULL;
  END;
  BEGIN
    INSERT INTO platform_update_jobs(id,previous_sha,target_sha,status,phase)
      VALUES ('00000000-0000-4000-8000-000000000002',repeat('a',40),repeat('c',40),'QUEUED','QUEUED');
    RAISE EXCEPTION 'second update was admitted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
END;
$$;
UPDATE platform_update_jobs SET status='SUCCEEDED',phase='DONE';
INSERT INTO deployments(status) VALUES ('QUEUED');
INSERT INTO build_jobs(status) VALUES ('BUILDING');
INSERT INTO runtime_actions(status) VALUES ('RUNNING');
SQL
