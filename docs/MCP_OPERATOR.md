# Rundea operator MCP

Rundea exposes MCP at `/mcp`.

## Authentication modes

Two mutually exclusive modes exist:

- OAuth: diagnostic read-only MCP. OAuth identities remain constrained by resource grants.
- Static token: operator MCP. It uses a dedicated `RUNDEA_MCP_TOKEN` that must be different from `RUNDEA_CONTROL_TOKEN`.

The static token is intentionally the only mode that exposes infrastructure-changing tools. The MCP client never receives the Control Plane token. Write tools proxy canonical `/v0/*` operations over loopback, so existing validation, node placement, deployment, secret handling and ingress reconciliation stay authoritative.

Required live environment values:

```env
RUNDEA_MCP_TOKEN=<random 32-512 character secret distinct from RUNDEA_CONTROL_TOKEN>
RUNDEA_MCP_ALLOWED_HOSTS=rundea.bachopus.com
RUNDEA_MCP_ALLOWED_ORIGINS=rundea.bachopus.com
```

Restart the API after changing these values.

## Operator tool surface

Read:
- `rundea_workspaces_list`
- `rundea_projects_list`
- `rundea_services_list`
- `rundea_nodes_list`
- `rundea_workspace_nodes_list`
- `rundea_service_variables_read`
- `rundea_service_volumes_list`
- `rundea_service_deployments_list`
- `rundea_deployment_events_read`
- `rundea_service_domains_list`
- existing deployment metrics and node qualification diagnostics

Write:
- `rundea_workspace_create`
- `rundea_project_create`
- `rundea_service_create`
- `rundea_workspace_node_adopt` (only an empty legacy node; blocked if workloads/state exist)
- `rundea_service_variables_upsert`
- `rundea_service_volume_create`
- `rundea_service_deploy`
- `rundea_service_domain_attach`

The first operator surface deliberately omits delete/archive, node maintenance, restart and rollback. Those actions should be added only through the operation approval layer because they can disrupt or remove a working runtime.

## Sendina dogfood sequence

1. Create workspace.
2. Create Sendina project.
3. Create Sendina service.
4. If the live node is still in the internal legacy workspace, adopt that empty node into the new workspace; adoption is refused when workload/state blockers exist.
5. Create a persistent volume at `/app/data` when running Sendina without external PostgreSQL.
6. Set required non-platform variables and secrets. Leave `SENDING_ENABLED` disabled for dogfood.
7. Deploy the exact Sendina commit using brokered source delivery.
8. Follow deployment events until READY.
9. Attach a hostname only after READY and only when DNS already resolves to the selected node.

### Node storage and safe maintenance

The Agent advertises optional `nodeStorage` capability (Agent 0.1.26+).
The control plane remains compatible with older agents and rejects storage
requests until the target has this capability. Authenticated operator MCP
connections (static token or built-in OAuth operator) expose:

- `rundea_node_storage_read`: disk free/total, RAM available/total, committed
  managed memory, individual container limits/current usage when available,
  Docker images/volume sizes, aggregate storage usage and Agent workdir sizes.
  Docker image sizes share layers; they must not be summed to estimate savings.
  Agent 0.1.27+ lists top-level/tagged Docker images rather than intermediate
  build layers (covered by aggregate usage), supports up to 1,024 rows per
  detail section and preserves aggregate measurements if detail bounds are
  exceeded. An explicit `cleanupInventoryComplete: false` blocks cleanup
  planning; inspect `inventoryWarnings` rather than treating empty arrays as
  proof that inventory is empty.
- `rundea_node_storage_cleanup_plan`: returns a five-minute, node-bound
  plan of exact image tags and IDs that are known historical deployments
  outside the three-version rollback window. The local Agent retention list
  and every container (including stopped/paused containers) are additional
  protections. Optionally include dangling unused Docker build cache, with a
  fingerprint of the cache summary. No deletion occurs here.
- `rundea_node_storage_cleanup_apply`: only after the operator has reviewed
  and explicitly approved the specific plan; supply its ID and
  `confirmation: "DELETE_UNUSED_ARTIFACTS"`. The operation is one-shot,
  rejects queued/active deployment operations, rechecks history and Agent
  protection/actual image identities, and returns measured free disk before
  and after. A partial failure or timeout requires a fresh inventory and plan.

The authenticated control-plane endpoints use the same control-token
boundary as other operator actions. External read-only OAuth connections do
not gain access to node-wide inventories or cleanup by this change. The
confirmation text is a deliberate confirmation, **not** an independent
proof of human identity; MCP clients must request operator consent. Do not
invoke the destructive tool without that consent.

No arbitrary commands, Docker socket exposure, volume/database deletion,
arbitrary runtime container removal, global system prune, or forced image removal. Build-cache cleanup
is optional and only removes dangling unused cache; later builds may take
longer. The actual freed disk can differ from nominal image sizes. The
automatic retention window is now current + two previous deployment
revisions (three total); old Agent retention metadata may conservatively
protect four until another successful deployment rotates it.

Agent 0.1.28 adds two explicitly opt-in plan flags:
- `includePlatformImages`: exact canonical registry tags only. Protect the
  running healthy Compose API/Web pair, two successful predecessor pairs from
  the host update history, the advertised next revision, all referenced images,
  unknown revision labels, and images built at or after the oldest retained
  pair. Missing evidence disables platform cleanup. Apply takes a session
  shared advisory lock used by the host updater and rejects pending updates.
- `includeFailedBuildContainers`: only a uniquely correlated failed deployment
  builder ID in the recorded build stream at the container creation time,
  combined with an exact unchanged exited/nonzero, unlabelled, mount-free,
  non-restarting Docker fingerprint (no published ports or privileged mode).
  Unknown/ambiguous containers, paused services and all volumes remain
  protected. Removal uses the full ID, without force or volume removal.
  Future Docker builds use `--force-rm` to remove intermediate containers even
  when a build fails; abrupt daemon/client interruptions may still leave residue.
Both sections are displayed separately in the plan and require the existing
explicit approval. No automatic destructive action is performed on upgrade.


### Host infrastructure inventory (Agent 0.1.29+)

- `rundea_node_host_inventory_read(nodeId)`: full bounded read-only audit for
  the explicitly selected ACTIVE/ONLINE node. The optional `nodeHostInventory`
  capability allows a new Control Plane to coexist with older Agents. The
  operation does not hold the runtime mutation lock.
- Reports used, available and reserved bytes for local persistent filesystems,
  allocated blocks in disjoint categories (including Docker layers, Docker logs,
  containerd, Agent state, platform checkpoints, OS logs/cache and other data),
  and unattributed or overlapping bytes. It excludes pseudo/remote mounts and
  duplicate device aliases, never follows symlinks, and bounds scan time, entry
  count, mounts and output. Partial scans are explicitly marked, not estimates
  of what is removable.
- Docker image inventory lists both top-level and hidden/intermediate image
  identities; exact deployment ownership is projected from canonical database
  metadata with a bounded limit. Nominal image sizes are not additive physical
  reclaimable bytes.
- CPU/RAM, top RSS process names/IDs, systemd unit states and listening TCP/bound
  UDP port metadata are included when supported. No command lines, environment,
  arbitrary file reads, host paths supplied by clients, log contents or generic
  shell endpoint.
- `rundea_node_storage_history_read(nodeId)`: bounded recent cleanup counts and
  measured reclaimed bytes from the durable journal. An interrupted Agent
  response is UNKNOWN, never success. No automatic retry of a one-shot plan.
- The workspace Nodes screen provides the same read-only inventory and
  node-bound cleanup preview/confirmation workflow. Unknown external images,
  unlabeled legacy platform images without proof, ordinary stopped containers,
  persistent volumes and databases remain protected. Legacy verification may be explicitly enabled with both `includePlatformImages` and `verifyLegacyPlatformImages` on Agents advertising `legacyPlatformImageProof`: the Agent checks the exact canonical registry tag manifest's config digest against the local image ID, rechecks it at apply, and protects all unverifiable tags. System
  service mutations and host updater maintenance require separately designed
  semantic operations and verified ownership; the audit never deletes data.

### Fleet and recurring maintenance

- `rundea_fleet_read` returns at most 100 server records per page; use `nextCursor` until null. Includes fresh filesystem capacity, optional Agent 0.1.30 RAM and one-minute load, pressure/growth alerts, and current policy. Stale readings are explicitly marked. Growth is net reduction of available space over a rolling six-hour baseline, not an exact write-volume counter.
- `rundea_node_storage_policy_read` and `rundea_node_storage_policy_set` configure one node. Defaults: DISABLED, 24 hours, 20% free; PREVIEW never deletes. AUTOMATIC requires confirmation `ENABLE_AUTOMATIC_STORAGE_MAINTENANCE` after operator approval; it uses exact validated old images and correlated failed build residues, excludes legacy unlabeled tags, unknown resources and volumes, and only prunes cache if separately selected. Runs when due or low disk (at most hourly for pressure), requires fresh connected telemetry, and skips pending manual previews. A partial or unknown apply disables automatic mode. Policies remain disabled on newly connected nodes.
- `rundea_platform_update_read` and `rundea_platform_update_start` expose the existing independent platform worker's verified release queue. Start requires exact current and available commit SHAs plus `UPDATE_RUNDEA_PLATFORM`. Update can temporarily interrupt the Control Plane; status may be read again after it reconnects.

### Bounded host maintenance

Agent 0.1.31 adds strict `rundea_host_maintenance_plan`, `rundea_host_maintenance_apply`, `rundea_host_maintenance_history` and `rundea_host_maintenance_acknowledge`. Every operation requires a fresh exact plan and explicit operator confirmation `APPLY_HOST_MAINTENANCE`. No arbitrary shell or host path is accepted. The API commits the journal and reserves the node before dispatching. Unknown outcomes retain the maintenance hold; release only after inspection and explicit acknowledgment on an idle connected Agent.

- `VACUUM_JOURNAL`: archived journal entries older than 14 or 30 days, no active log truncation.
- `CLEAN_APT_CACHE`, `REFRESH_APT_INDEX`: apt hosts only; package cache/index only.
- `UPDATE_OS`: simulation plus exact installed package versions, no package additions or removals; drained node only, including no running external containers, active Rundea applications, Redis or domains. Refresh index separately. No generic distro upgrade.
- `REBOOT`: drained node only; success is verified by a changed boot identity after reconnect.
- `START_SERVICE`, `STOP_SERVICE`, `RESTART_SERVICE`: exact noncritical systemd unit explicitly opted in by the host owner in root-owned Agent environment `RUNDEA_HOST_MANAGED_UNITS=example.service,another.service`. Core infrastructure, network, databases, container runtime and Rundea services remain protected. Application runtime control continues through deployment tools.
- `SYNC_PLATFORM_UPDATER`: existing root-owned timer only, canonical healthy API image and exact registry config digest required. Extract only the two fixed updater files from an isolated, never-started image container. Preserve previous worker and use stable wrapper rollback on first-run failure. After bootstrap, successful future platform switches stage the verified immutable worker script automatically. Do not use this to install an updater on a new host or bypass a failed verification.

Storage inventory negotiates version 2 explicitly: older strict Control Planes receive legacy-compatible snapshot fields during rolling Agent upgrades.

### Infrastructure notifications

The fleet notification inbox persists one active alert episode per node and signal, with a new episode after resolution and recurrence. Every minute the coordinator evaluates up to 100 nodes, opens warning/critical events, and marks conditions resolved only when the relevant measurement is fresh. Read `rundea_infrastructure_alerts_read` (with pagination and optional recent resolved history); `rundea_infrastructure_alert_acknowledge` marks an episode read without changing the server or resolving the issue. Includes offline/stale telemetry, critical/low disk, net disk growth, RAM and CPU load, and uncertain maintenance. Resolved episodes retain 30 days. Notifications are in-app and MCP, not an external email/push channel.

Fleet disk telemetry reports the Agent filesystem (the admission filesystem). Use the full host inventory for all persistent mountpoints; scheduled interval maintenance still runs on separately mounted Docker hosts. The threshold trigger follows the Agent-filesystem sample.

A reboot is automatically reconciled every 30 seconds after reconnect: the maintenance hold is released only after a changed boot ID is verified. Unknown or unverified reboot outcomes remain held until verification or explicit idle acknowledgment.
