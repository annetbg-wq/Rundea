import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

const maxToolResponseBytes = 512 * 1024;
const uuid = z.string().uuid();
const slug = z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/);
const safeName = z.string().min(1).max(120).refine((value) => !/[\r\n\u0000]/.test(value), "unsafe name");
const variableKey = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);

export type McpControlHttpDependencies = Readonly<{
  controlToken: string;
  port?: number;
  fetchImpl?: typeof fetch;
}>;

function boundedResult(value: unknown, isError = false) {
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    text = JSON.stringify({ error: "control plane result could not be serialized" });
    isError = true;
  }
  if (Buffer.byteLength(text, "utf8") > maxToolResponseBytes) {
    text = JSON.stringify({ error: "control plane result exceeded MCP response limit" });
    isError = true;
  }
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text" as const, text }],
    structuredContent: JSON.parse(text),
  };
}

async function request(
  dependencies: McpControlHttpDependencies,
  method: "GET" | "POST" | "PUT",
  path: string,
  body?: unknown,
) {
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const port = dependencies.port ?? Number(process.env.PORT ?? "4000");
  const response = await fetchImpl(`http://127.0.0.1:${port}${path}`, {
    method,
    redirect: "error",
    headers: {
      Authorization: `Bearer ${dependencies.controlToken}`,
      Accept: "application/json",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { error: "control plane returned a non-JSON response" };
    }
  }
  return boundedResult(
    response.ok ? payload : { ok: false, status: response.status, ...(payload && typeof payload === "object" ? payload as Record<string, unknown> : { error: "control plane request failed" }) },
    !response.ok,
  );
}

export function registerStaticControlMcpTools(server: McpServer, dependencies: McpControlHttpDependencies): void {
  server.registerTool(
    "rundea_workspaces_list",
    {
      title: "List Rundea workspaces",
      description: "List canonical Rundea workspaces available to the operator.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => request(dependencies, "GET", "/v0/workspaces"),
  );

  server.registerTool(
    "rundea_workspace_create",
    {
      title: "Create Rundea workspace",
      description: "Create a canonical Rundea workspace.",
      inputSchema: z.strictObject({ slug, name: safeName }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input) => request(dependencies, "POST", "/v0/workspaces", input),
  );

  server.registerTool(
    "rundea_projects_list",
    {
      title: "List Rundea projects",
      description: "List active projects in one Rundea workspace.",
      inputSchema: z.strictObject({ workspaceId: uuid }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ workspaceId }) => request(dependencies, "GET", `/v0/workspaces/${encodeURIComponent(workspaceId)}/projects`),
  );

  server.registerTool(
    "rundea_project_create",
    {
      title: "Create Rundea project",
      description: "Create a canonical project in one Rundea workspace.",
      inputSchema: z.strictObject({ workspaceId: uuid, slug, name: safeName }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ workspaceId, slug, name }) => request(
      dependencies,
      "POST",
      `/v0/workspaces/${encodeURIComponent(workspaceId)}/projects`,
      { slug, name },
    ),
  );

  server.registerTool(
    "rundea_services_list",
    {
      title: "List Rundea services",
      description: "List active services in one canonical Rundea project.",
      inputSchema: z.strictObject({ projectId: uuid }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectId }) => request(dependencies, "GET", `/v0/projects/${encodeURIComponent(projectId)}/services`),
  );

  server.registerTool(
    "rundea_service_create",
    {
      title: "Create Rundea service",
      description: "Create a canonical service in one active Rundea project.",
      inputSchema: z.strictObject({ projectId: uuid, slug, name: safeName.max(80) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ projectId, slug, name }) => request(
      dependencies,
      "POST",
      `/v0/projects/${encodeURIComponent(projectId)}/services`,
      { slug, name },
    ),
  );

  server.registerTool(
    "rundea_nodes_list",
    {
      title: "List Rundea nodes",
      description: "List Rundea nodes and their live Agent compatibility state.",
      inputSchema: z.strictObject({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => request(dependencies, "GET", "/v0/nodes"),
  );

  server.registerTool("rundea_infrastructure_alerts_read",{
    title:"Read durable infrastructure alerts",
    description:"Read active warnings and critical notifications across all servers, with unread count. Set activeOnly false to include recent resolved alerts; use nextCursor to page. Stale samples do not silently resolve resource pressure.",
    inputSchema:z.strictObject({cursor:uuid.optional(),activeOnly:z.boolean().default(true)}),
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },async({cursor,activeOnly})=>{const q=new URLSearchParams({activeOnly:String(activeOnly)});if(cursor)q.set("cursor",cursor);return request(dependencies,"GET","/v0/infrastructure/alerts?"+q.toString());});
  server.registerTool("rundea_infrastructure_alert_acknowledge",{
    title:"Acknowledge one infrastructure notification",
    description:"Mark a notification read. Does not resolve the underlying issue or alter any server.",
    inputSchema:z.strictObject({id:uuid}),
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },async({id})=>request(dependencies,"POST",`/v0/infrastructure/alerts/${encodeURIComponent(id)}/acknowledge`,{}));
  server.registerTool("rundea_fleet_read",{
    title:"Read fleet health and maintenance",
    description:"Read up to 100 connected servers, freshness, disk/RAM, CPU count and one-minute load, pressure/growth alerts and policy state. Follow nextCursor for the rest. Optional workspace filter. No deep scan or mutation.",
    inputSchema:z.strictObject({cursor:uuid.optional(),workspaceId:uuid.optional()}),
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },async({cursor,workspaceId})=>{
    const q=new URLSearchParams();if(cursor)q.set("cursor",cursor);if(workspaceId)q.set("workspaceId",workspaceId);
    return request(dependencies,"GET","/v0/infrastructure/fleet"+(q.size?"?"+q.toString():""));
  });
  server.registerTool("rundea_node_storage_policy_read",{
    title:"Read scheduled storage maintenance policy",
    description:"Read the policy, last measured result and whether maintenance is running for a node.",
    inputSchema:z.strictObject({nodeId:uuid}),
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },async({nodeId})=>request(dependencies,"GET",`/v0/nodes/${encodeURIComponent(nodeId)}/storage/policy`));
  server.registerTool("rundea_node_storage_policy_set",{
    title:"Configure scheduled storage maintenance",
    description:"DISABLED stops new scheduled runs; PREVIEW never deletes; AUTOMATIC generates and applies narrowly verified plans on interval or low disk, preserves active/stopped references and rollback revisions, excludes volumes and unknown files. AUTOMATIC requires explicit operator authorization for ongoing deletion. A partial or uncertain apply disables future maintenance. No active policy by default.",
    inputSchema:z.strictObject({nodeId:uuid,mode:z.enum(["DISABLED","PREVIEW","AUTOMATIC"]),intervalHours:z.number().int().min(1).max(168).default(24),
      minFreePercent:z.number().int().min(5).max(50).default(20),pruneBuildCache:z.boolean().default(false),confirmation:z.literal("ENABLE_AUTOMATIC_STORAGE_MAINTENANCE").optional()}),
    annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:false,openWorldHint:false},
  },async({nodeId,...policy})=>request(dependencies,"POST",`/v0/nodes/${encodeURIComponent(nodeId)}/storage/policy`,policy));
  server.registerTool("rundea_host_maintenance_plan",{
    title:"Preview a bounded host maintenance action",
    description:"Preview a single exact host operation. System services must be locally allowlisted and noncritical; APT cache and archived journals have fixed scope; OS update and reboot require a drained node with no running containers or managed workloads. Updater sync requires the exact healthy verified canonical API image. No shell or arbitrary paths.",
    inputSchema:z.strictObject({nodeId:uuid,kind:z.enum(["START_SERVICE","STOP_SERVICE","RESTART_SERVICE","VACUUM_JOURNAL","CLEAN_APT_CACHE","REFRESH_APT_INDEX","UPDATE_OS","REBOOT","SYNC_PLATFORM_UPDATER"]),unit:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}\.service$/).optional(),days:z.union([z.literal(14),z.literal(30)]).optional()}),
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:false,openWorldHint:false},
  },async({nodeId,...spec})=>request(dependencies,"POST",`/v0/nodes/${encodeURIComponent(nodeId)}/host-maintenance/plan`,spec));
  server.registerTool("rundea_host_maintenance_apply",{
    title:"Apply confirmed host maintenance plan",
    description:"Apply once only a fresh exact node-bound plan after showing it and obtaining operator authorization. Returns RUNNING; read history for actual outcome. A disconnected/uncertain operation holds the node in maintenance until verified/acknowledged.",
    inputSchema:z.strictObject({nodeId:uuid,id:uuid,confirmation:z.literal("APPLY_HOST_MAINTENANCE")}),
    annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:false,openWorldHint:false},
  },async({nodeId,...body})=>request(dependencies,"POST",`/v0/nodes/${encodeURIComponent(nodeId)}/host-maintenance/apply`,body));
  server.registerTool("rundea_host_maintenance_history",{
    title:"Read host maintenance results",
    description:"Read bounded host operations and actual status. Reboot success requires verifying a changed boot identity after reconnect. Never treats a queued reboot as completed.",
    inputSchema:z.strictObject({nodeId:uuid}),
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },async({nodeId})=>request(dependencies,"GET",`/v0/nodes/${encodeURIComponent(nodeId)}/host-maintenance/history`));
  server.registerTool("rundea_host_maintenance_acknowledge",{
    title:"Acknowledge verified unknown host outcome",
    description:"After independent inspection and explicit operator approval, release a maintenance hold only for an UNKNOWN action on a connected idle host. Does not change the unknown outcome to success.",
    inputSchema:z.strictObject({nodeId:uuid,id:uuid,confirmation:z.literal("ACKNOWLEDGE_UNKNOWN_HOST_ACTION")}),
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false,openWorldHint:false},
  },async({nodeId,...body})=>request(dependencies,"POST",`/v0/nodes/${encodeURIComponent(nodeId)}/host-maintenance/acknowledge`,body));
  server.registerTool("rundea_platform_update_read",{
    title:"Read verified platform update status",
    description:"Read the current platform commit, verified available release, independent worker freshness and latest update outcome.",
    inputSchema:z.strictObject({}),
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },async()=>request(dependencies,"GET","/v0/platform/update"));
  server.registerTool("rundea_platform_update_start",{
    title:"Queue verified Rundea platform update",
    description:"Queue only the fresh verified candidate from the platform update status. The independent host worker snapshots, switches and verifies platform containers or rolls back. May briefly interrupt the control plane. No arbitrary images or commands.",
    inputSchema:z.strictObject({currentSha:z.string().regex(/^[0-9a-f]{40}$/),targetSha:z.string().regex(/^[0-9a-f]{40}$/),confirmation:z.literal("UPDATE_RUNDEA_PLATFORM")}),
    annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:false,openWorldHint:false},
  },async({currentSha,targetSha})=>request(dependencies,"POST","/v0/platform/update",{currentSha,targetSha}));
  server.registerTool(
    "rundea_node_storage_read",
    {
      title: "Read node storage inventory and memory",
      description: "Inspect physical disk headroom, real RAM, committed memory, Docker images, containers, volumes, build cache and Agent workdirs. Operator-only, read-only.",
      inputSchema: z.strictObject({ nodeId: uuid }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ nodeId }) => request(dependencies, "GET", `/v0/nodes/${encodeURIComponent(nodeId)}/storage`),
  );

  server.registerTool(
    "rundea_node_host_inventory_read",
    {
      title: "Read complete node host resource inventory",
      description: "Read-only bounded host audit: local persistent filesystem usage by category, mount reservations and unattributed bytes, all Docker image IDs including intermediate images, CPU/RAM, top RSS processes, systemd services and listener ports. No arbitrary paths, commands, file contents, secrets or deletion. Partial scans are explicitly identified; requires nodeHostInventory capability.",
      inputSchema: z.strictObject({ nodeId: uuid }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ nodeId }) => request(dependencies, "GET", `/v0/nodes/${encodeURIComponent(nodeId)}/host-inventory`),
  );

  server.registerTool(
    "rundea_node_storage_history_read",
    {
      title: "Read durable node cleanup history",
      description: "Recent 25 node-bound cleanup actions with requested/removed item counts, outcome and measured reclaimed bytes. UNKNOWN means an interrupted or unverifiable action, never success.",
      inputSchema: z.strictObject({ nodeId: uuid }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ nodeId }) => request(dependencies, "GET", `/v0/nodes/${encodeURIComponent(nodeId)}/storage/history`),
  );

  server.registerTool(
    "rundea_node_storage_cleanup_plan",
    {
      title: "Prepare a safe node storage cleanup plan",
      description: "Preview old unreferenced Rundea deployment images. Explicitly opt into old platform images, confirmed failed-build container residues, or unused dangling build cache. Explicit legacy verification checks exact canonical registry config digests for unlabeled platform images; unavailable proof stays protected. Nothing is deleted. Show the plan and ask the human operator before applying it.",
      inputSchema: z.strictObject({ nodeId: uuid, pruneBuildCache: z.boolean().default(false), includePlatformImages: z.boolean().default(false), includeFailedBuildContainers: z.boolean().default(false), verifyLegacyPlatformImages:z.boolean().default(false) }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ nodeId, pruneBuildCache, includePlatformImages, includeFailedBuildContainers, verifyLegacyPlatformImages }) => request(dependencies, "POST", `/v0/nodes/${encodeURIComponent(nodeId)}/storage/plan`, { pruneBuildCache, includePlatformImages, includeFailedBuildContainers, verifyLegacyPlatformImages }),
  );

  server.registerTool(
    "rundea_node_storage_cleanup_apply",
    {
      title: "Apply confirmed node storage cleanup",
      description: "Apply only a fresh, previously displayed plan after explicit operator confirmation. The plan is bound to the node, one-shot, and revalidated; running and ordinary stopped containers, retained rollback artifacts, volumes and databases are protected; only expressly approved, verified failed-build remnants can be removed. Never call without human agreement to the specific plan.",
      inputSchema: z.strictObject({ nodeId: uuid, planId: uuid, confirmation: z.literal("DELETE_UNUSED_ARTIFACTS") }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ nodeId, planId, confirmation }) => request(dependencies, "POST", `/v0/nodes/${encodeURIComponent(nodeId)}/storage/apply`, { planId, confirmation }),
  );

  server.registerTool(
    "rundea_workspace_nodes_list",
    {
      title: "List workspace nodes",
      description: "List active nodes assigned to one Rundea workspace.",
      inputSchema: z.strictObject({ workspaceId: uuid }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ workspaceId }) => request(
      dependencies,
      "GET",
      `/v0/workspaces/${encodeURIComponent(workspaceId)}/nodes`,
    ),
  );

  server.registerTool(
    "rundea_workspace_node_adopt",
    {
      title: "Adopt legacy node into workspace",
      description: "Move one empty unscoped legacy Rundea node into a canonical workspace without rotating its Agent credential. The Control Plane refuses adoption when workloads or stateful resources exist.",
      inputSchema: z.strictObject({ workspaceId: uuid, nodeId: uuid }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ workspaceId, nodeId }) => request(
      dependencies,
      "POST",
      `/v0/workspaces/${encodeURIComponent(workspaceId)}/nodes/${encodeURIComponent(nodeId)}/adopt`,
      {},
    ),
  );

  server.registerTool(
    "rundea_service_variables_read",
    {
      title: "Read service variables",
      description: "List variable names and non-secret values for one canonical service. Secret values are never returned.",
      inputSchema: z.strictObject({ serviceId: uuid }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ serviceId }) => request(
      dependencies,
      "GET",
      `/v0/services/${encodeURIComponent(serviceId)}/config/variables`,
    ),
  );

  server.registerTool(
    "rundea_service_variables_upsert",
    {
      title: "Set service variables",
      description: "Create or replace environment variables for one canonical service. Secret values are accepted but never returned.",
      inputSchema: z.strictObject({
        serviceId: uuid,
        variables: z.array(z.strictObject({
          key: variableKey,
          value: z.string().max(65536),
          secret: z.boolean().optional(),
        })).max(256),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ serviceId, variables }) => request(
      dependencies,
      "PUT",
      `/v0/services/${encodeURIComponent(serviceId)}/config/variables`,
      { variables },
    ),
  );

  server.registerTool(
    "rundea_service_volumes_list",
    {
      title: "List service volumes",
      description: "List persistent volumes configured for one canonical service.",
      inputSchema: z.strictObject({ serviceId: uuid }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ serviceId }) => request(
      dependencies,
      "GET",
      `/v0/services/${encodeURIComponent(serviceId)}/volumes`,
    ),
  );

  server.registerTool(
    "rundea_service_volume_create",
    {
      title: "Create persistent service volume",
      description: "Create a persistent Docker volume mount for one canonical service. The volume becomes node-bound when the service is deployed.",
      inputSchema: z.strictObject({
        serviceId: uuid,
        name: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
        mountPath: z.string().min(2).max(512),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ serviceId, name, mountPath }) => request(
      dependencies,
      "POST",
      `/v0/services/${encodeURIComponent(serviceId)}/volumes`,
      { name, mountPath },
    ),
  );

  server.registerTool(
    "rundea_service_deployments_list",
    {
      title: "List service deployments",
      description: "List recent deployments for one canonical service.",
      inputSchema: z.strictObject({ serviceId: uuid }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ serviceId }) => request(
      dependencies,
      "GET",
      `/v0/services/${encodeURIComponent(serviceId)}/deployments`,
    ),
  );

  server.registerTool(
    "rundea_service_deploy",
    {
      title: "Deploy service",
      description: "Create a deployment for one canonical service on an ONLINE node. Rundea allocates the host port.",
      inputSchema: z.strictObject({
        serviceId: uuid,
        nodeId: uuid.optional(),
        sourceRepository: z.string().url().max(500),
        sourceRef: z.string().min(1).max(160),
        sourceDelivery: z.enum(["DIRECT", "BROKER"]).optional(),
        dockerfile: z.string().min(1).max(300).optional(),
        buildArgs: z.record(z.string(), z.string()).optional(),
        containerPort: z.number().int().min(1).max(65535),
        healthcheckPath: z.string().max(512).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ serviceId, ...body }) => request(
      dependencies,
      "POST",
      `/v0/services/${encodeURIComponent(serviceId)}/deployments`,
      body,
    ),
  );

  server.registerTool(
    "rundea_deployment_events_read",
    {
      title: "Read deployment events",
      description: "Read bounded status and log events for one Rundea deployment.",
      inputSchema: z.strictObject({ deploymentId: uuid }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ deploymentId }) => request(
      dependencies,
      "GET",
      `/v0/deployments/${encodeURIComponent(deploymentId)}/events`,
    ),
  );

  server.registerTool(
    "rundea_node_maintenance_list",
    {
      title: "List node maintenance actions",
      description: "Read recent product-level maintenance actions for one Rundea node, including Agent update result state.",
      inputSchema: z.strictObject({ nodeId: uuid }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ nodeId }) => request(
      dependencies,
      "GET",
      `/v0/nodes/${encodeURIComponent(nodeId)}/maintenance`,
    ),
  );

  server.registerTool(
    "rundea_node_agent_update",
    {
      title: "Update Rundea Agent",
      description: "Start the canonical product-level Agent update on one ACTIVE and ONLINE Rundea node. The node validates and applies the Control Plane-pinned Agent release.",
      inputSchema: z.strictObject({ nodeId: uuid }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ nodeId }) => request(
      dependencies,
      "POST",
      `/v0/nodes/${encodeURIComponent(nodeId)}/maintenance/update`,
      {},
    ),
  );

  server.registerTool(
    "rundea_deployment_restart",
    {
      title: "Restart deployment",
      description: "Restart the current runtime for one READY Rundea deployment using the canonical runtime action path.",
      inputSchema: z.strictObject({ deploymentId: uuid }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ deploymentId }) => request(
      dependencies,
      "POST",
      `/v0/deployments/${encodeURIComponent(deploymentId)}/restart`,
      {},
    ),
  );

  for (const action of ["pause", "resume"] as const) {
    server.registerTool(`rundea_deployment_${action}`, {
      title: `${action === "pause" ? "Pause" : "Resume"} deployment`,
      description: action === "pause" ? "Stop the current READY runtime without deleting its retained revision, volumes or domain. This interrupts service availability." : "Resume the exact retained paused runtime after memory admission and health checks.",
      inputSchema: z.strictObject({ deploymentId: uuid }),
      annotations: { readOnlyHint: false, destructiveHint: action === "pause", idempotentHint: false, openWorldHint: false },
    }, async ({ deploymentId }) => request(dependencies, "POST", `/v0/deployments/${encodeURIComponent(deploymentId)}/${action}`, {}));
  }

  server.registerTool(
    "rundea_deployment_rollback",
    {
      title: "Rollback deployment",
      description: "Create a canonical rollback from one eligible prior Rundea deployment.",
      inputSchema: z.strictObject({ deploymentId: uuid }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ deploymentId }) => request(
      dependencies,
      "POST",
      `/v0/deployments/${encodeURIComponent(deploymentId)}/rollback`,
      {},
    ),
  );

  server.registerTool(
    "rundea_service_domains_list",
    {
      title: "List service domains",
      description: "List public domains attached to one canonical service.",
      inputSchema: z.strictObject({ serviceId: uuid }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ serviceId }) => request(
      dependencies,
      "GET",
      `/v0/services/${encodeURIComponent(serviceId)}/domains`,
    ),
  );

  server.registerTool(
    "rundea_service_domain_attach",
    {
      title: "Attach service domain",
      description: "Attach a public hostname to a service that already has a READY deployment.",
      inputSchema: z.strictObject({
        serviceId: uuid,
        hostname: z.string().min(3).max(253),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ serviceId, hostname }) => request(
      dependencies,
      "POST",
      `/v0/services/${encodeURIComponent(serviceId)}/domains`,
      { hostname },
    ),
  );

  server.registerTool(
    "rundea_service_domain_reconcile",
    {
      title: "Reconcile service domain",
      description: "Retry managed ingress, DNS/TLS and public HTTPS reconciliation for one domain attached to a canonical service.",
      inputSchema: z.strictObject({ serviceId: uuid, domainId: uuid }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ serviceId, domainId }) => request(
      dependencies,
      "POST",
      `/v0/services/${encodeURIComponent(serviceId)}/domains/${encodeURIComponent(domainId)}/reconcile`,
      {},
    ),
  );
}
