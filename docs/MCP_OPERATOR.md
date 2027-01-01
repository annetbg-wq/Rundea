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
