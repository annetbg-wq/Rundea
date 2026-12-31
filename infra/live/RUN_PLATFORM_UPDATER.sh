#!/usr/bin/env bash
set -euo pipefail
umask 077
ENV_FILE="${1:?environment file required}"
COMPOSE_FILE="${2:?compose file required}"
shift 2
STATE_DIR=/var/lib/rundea-platform-updater
set -a
# Root-owned deployment environment, never a browser-supplied path.
source "$ENV_FILE"
set +a
exec /usr/bin/flock -n "$STATE_DIR/worker.lock" /usr/bin/python3 "$(dirname "$0")/platform_updater.py" "$ENV_FILE" "$COMPOSE_FILE" "$STATE_DIR" "$@"
