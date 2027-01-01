#!/usr/bin/env bash
set -euo pipefail
umask 077
ENV_FILE="${1:?environment file required}"
COMPOSE_FILE="${2:?compose file required}"
shift 2
STATE_DIR=/var/lib/rundea-platform-updater
set -a
source "$ENV_FILE"
set +a
# Stable root-owned launcher. Only a worker staged from a successfully
# verified immutable platform release can create the pending marker.
exec /usr/bin/flock -n "$STATE_DIR/worker.lock" /bin/bash -c '
  set -euo pipefail
  directory="$1"; shift
  script="$directory/platform_updater.py"
  pending="$directory/.pending-worker"
  previous="$directory/platform_updater.py.previous"
  digest=""
  if [[ -f "$pending" && ! -L "$pending" ]]; then
    expected="$(cat "$pending")"
    actual="$(sha256sum "$script" | cut -d " " -f 1)"
    if [[ "$expected" =~ ^[0-9a-f]{64}$ && "$expected" == "$actual" ]]; then digest="$actual"; fi
  fi
  if /usr/bin/python3 "$script" "$@"; then
    # A successful current worker may have staged a newer release during this
    # invocation. Never clear a marker that belongs to the next invocation.
    if [[ -n "$digest" && -f "$pending" && "$(cat "$pending")" == "$digest" ]]; then rm -- "$pending"; fi
    exit 0
  fi
  if [[ -n "$digest" && -f "$previous" && ! -L "$previous" && -f "$pending" && "$(cat "$pending")" == "$digest" ]]; then
    mv -f -- "$previous" "$script"
    rm -- "$pending"
    exec /usr/bin/python3 "$script" "$@"
  fi
  exit 1
' rundea-worker "$(dirname "$0")" "$ENV_FILE" "$COMPOSE_FILE" "$STATE_DIR" "$@"
