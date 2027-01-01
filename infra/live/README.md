# Rundea staging live stack

This directory is the A14 staging deployment contract for the live Rundea surface currently bound to `rundea.bachopus.com`.

## Safety boundary

- staging uses its own PostgreSQL volume and staging-only secrets;
- API and Web images are pinned to the same immutable Git commit SHA;
- `RUNDEA_PUBLIC_WEB_MODE=external-auth` is valid only because the browser surface is protected by the dedicated live Web gateway;
- the browser never receives `RUNDEA_CONTROL_TOKEN`; `/api/*` requests are authenticated at the gateway and the bearer token is injected server-side;
- machine endpoints such as `/v0/*`, `/mcp`, `/.well-known/*` and the built-in MCP OAuth server `/oauth/*` keep their existing endpoint authentication and are not converted into browser-auth routes;
- PostgreSQL is not published to the host network;
- the Control Plane publishes port 4000 only on `127.0.0.1`;
- the Web gateway publishes port 4100 only on `127.0.0.1`;
- public ports 80/443 have exactly one owner at a time;
- `/health` stays public, secret-free and `no-store` so readiness can be verified without browser credentials;
- production must use a separate host/state/secrets set and must not reuse this staging volume.

## Browser access

The built React application is served by the `web` container. Browser administration uses HTTP Basic authentication at the live gateway with username `rundea`. Configure the password with `SET_WEB_PASSWORD.sh`; only its bcrypt hash is stored in the protected environment file. The plaintext password is never written to the repository or shipped to browser JavaScript.

## Ingress ownership

A fresh self-hosted Control Plane needs temporary HTTPS before a Rundea Agent can connect. The compose `edge` service therefore exists only under the `bootstrap-ingress` profile.

After Agent `0.1.2` or later is installed on the same node, `TAKEOVER_MANAGED_INGRESS.sh` performs a verified handoff:

1. proves the authenticated Web gateway is healthy on `127.0.0.1:4100`;
2. preserves the bootstrap Caddy ACME state;
3. records `rundea.bachopus.com=4100` as a reserved node-system route in the Agent environment;
4. validates the replacement Caddy configuration before changing public ingress;
5. stops the bootstrap edge and starts the Agent-compatible `rundea-caddy` on host ports 80/443;
6. verifies public HTTPS health;
7. restarts the Agent with the reserved route and switches the live stack to `RUNDEA_INGRESS_MODE=managed`;
8. restores the bootstrap edge if the handoff fails before completion.

Once managed mode is active, the compose deployment path never respawns `edge`. SignalKit and every later workload receive loopback-only host ports and are routed through this same Rundea-owned Caddy instance.

## Bootstrap

1. Copy `staging.env.example` to a protected environment file outside the repository.
2. Replace every staging secret placeholder except the Web password hash.
3. Run `bash SET_WEB_PASSWORD.sh /absolute/path/to/staging.env` and choose the browser password interactively.
4. Set `RUNDEA_IMAGE_TAG` to the exact 40-character SHA successfully published for both API and Web images by `live-runtime-image`.
5. Leave `RUNDEA_INGRESS_MODE=bootstrap` for the initial bring-up.
6. Point the DNS record for `rundea.bachopus.com` at the staging host.
7. Authenticate the host to GHCR with read-only package access if the package is private.
8. Start the stack with `bash DEPLOY_STAGING.sh /absolute/path/to/staging.env`.
9. Require PostgreSQL, API, Web and public HTTPS health before installing the same-node Agent.
10. Install Agent `0.1.2` or later and confirm the node is `ONLINE`.
11. Run `bash TAKEOVER_MANAGED_INGRESS.sh /absolute/path/to/staging.env rundea.bachopus.com` (port 4100 is the safe default).
12. Re-check `https://rundea.bachopus.com/health` and browser login before attaching workload domains.

The current public hostname does not change the runtime safety boundary: this stack still runs with `RUNDEA_ENVIRONMENT=staging`. Before a final production promotion, production state/secrets and the long-term staging hostname must remain operationally separated.


## Backup and disaster recovery

The canonical encrypted backup/restore procedure is in `infra/dr/README.md`.

Before treating this live stack as recoverable, install the daily backup timer, keep the recovery key outside both the VPS and backup volume, replicate backups off-host, and pass the clean-environment DR acceptance. The backup includes PostgreSQL, the protected environment containing the original `RUNDEA_MASTER_KEY`, and managed Caddy/Agent host state required to reconstruct ingress ownership.

## Platform updates (one-time host setup)

The **Platform → Update Platform** page updates the Control Plane API and Web gateway together. It is independent of the Agent version and project revisions. It is disabled until the host-side updater is installed and reporting a fresh release check.

**Bootstrap once:** deploy the first release containing this feature using the existing pinned-image procedure. From that published image's `/app/infra/live` directory, obtain `INSTALL_PLATFORM_UPDATER.sh`, `RUN_PLATFORM_UPDATER.sh` and `platform_updater.py` together. Review them and install them as root from the same trusted revision:

```bash
bash INSTALL_PLATFORM_UPDATER.sh /opt/rundea-staging/staging.env /opt/rundea-staging/docker-compose.staging.yml
```

The installer creates a local systemd timer, not a new network service. The host must have Python 3, Docker Compose with `--wait`, and read-only GHCR credentials for the canonical image packages. The current release policy assumes the canonical GitHub repository's workflow results are publicly readable. An unavailable GitHub check disables updates rather than bypassing verification. The existing API has no Docker socket and cannot supply an arbitrary command, image repository, file path or branch to the updater.

The host independently discovers a **forward** main commit with green CI, node-acceptance, and image-publication runs (and live-staging-contract whenever triggered). The operator approves the exact SHA pair. The durable PostgreSQL queue has a unique active job; an advisory-lock admission boundary prevents new builds/deployments/runtime actions/maintenance while switching. Existing operations must finish first. The worker revalidates the revision, requires free disk, verifies both published image revision labels, makes a local protected checkpoint (environment + verified PostgreSQL archive), and replaces only API and Web by pinned commit. It verifies both containers and public HTTPS before recording success. The updater survives API outages; the UI polls and reconnects. Application containers, PostgreSQL, the Agent and ingress are not restarted by the updater.

If a switch fails or the worker is interrupted during it, the independent worker restores the previous image pair and the previous tag. It never automatically restores a database dump over live state: schema compatibility is a release responsibility, and an unsuccessful image rollback leaves `RECOVERY_REQUIRED` rather than admitting new workloads. The local checkpoint is not an off-host DR substitute; continue to use encrypted backups described above. The worker keeps the three latest successful checkpoints and never automatically removes failed/rollback checkpoints. After a verified successful platform switch, it retains the active API/Web pair and two actual successful predecessors, and may remove only older, exact canonical platform image tags from the successful update chain whose OCI revision labels match and that have no running or stopped container reference. Unknown, pending, unlabeled and failed revisions, service images, volumes, databases and build caches remain protected. The operation uses non-forced exact-tag removal; incomplete evidence defers cleanup without rolling back a healthy platform.

Operator-only recovery retry after investigating the failure and confirming the rollback images and database are available:

```bash
/usr/local/lib/rundea-platform-updater/RUN_PLATFORM_UPDATER.sh /opt/rundea-staging/staging.env /opt/rundea-staging/docker-compose.staging.yml --retry-recovery
```

Review `systemctl status rundea-platform-updater.timer` and the journal for the oneshot service. If database recovery is needed, follow the canonical DR procedure rather than restoring a dump automatically. Updater worker code is intentionally installed separately; upgrades of the privileged worker itself require deliberate root installation from a reviewed release.
