#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ "$(id -u)" == 0 ]] || { echo "Run as root"; exit 1; }
ENV_FILE="$(realpath "${1:?usage: INSTALL_PLATFORM_UPDATER.sh /absolute/path/to/staging.env [compose-file]}")"
COMPOSE_FILE="$(realpath "${2:-$(dirname "$ENV_FILE")/docker-compose.staging.yml}")"
for file in "$ENV_FILE" "$COMPOSE_FILE"; do
  [[ "$file" =~ ^/[a-zA-Z0-9_./-]+$ && -f "$file" && ! -L "$file" && "$(stat -c %u "$file")" == 0 ]] || { echo "Invalid root-owned deployment file"; exit 1; }
  mode="$(stat -c %a "$file")"
  (( (8#$mode & 0022) == 0 )) || { echo "Deployment file is group/world writable"; exit 1; }
done
command -v docker >/dev/null
command -v python3 >/dev/null
command -v flock >/dev/null
HERE="$(cd "$(dirname "$0")" && pwd)"
TARGET=/usr/local/lib/rundea-platform-updater
install -d -m 0700 "$TARGET" /var/lib/rundea-platform-updater
install -m 0600 "$HERE/platform_updater.py" "$TARGET/platform_updater.py"
install -m 0700 "$HERE/RUN_PLATFORM_UPDATER.sh" "$TARGET/RUN_PLATFORM_UPDATER.sh"
cat > /etc/systemd/system/rundea-platform-updater.service <<EOF
[Unit]
Description=Rundea platform update worker
After=docker.service network-online.target
Wants=network-online.target
Requires=docker.service

[Service]
Type=oneshot
UMask=0077
ExecStart=$TARGET/RUN_PLATFORM_UPDATER.sh $ENV_FILE $COMPOSE_FILE
TimeoutStartSec=30min
NoNewPrivileges=true
PrivateTmp=true
EOF
cat > /etc/systemd/system/rundea-platform-updater.timer <<'EOF'
[Unit]
Description=Poll Rundea platform update queue

[Timer]
OnBootSec=20s
OnUnitInactiveSec=30s
Unit=rundea-platform-updater.service

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now rundea-platform-updater.timer
echo "Platform updater timer installed. The Rundea Platform page will become available after the first successful check."
