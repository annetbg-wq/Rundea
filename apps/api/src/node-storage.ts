import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import * as z from "zod/v4";
import type { AgentEvent } from "@rundea/contracts";
import { runtimeArtifactRetentionLimit } from "./runtime-retention";
import { platformTagPattern, readPlatformPolicy, selectPlatformCandidates, buildContainerEvidence, matchFailedBuildContainers, type PlatformPolicy, type PlatformCandidate, type BuildCandidate } from "./node-storage-policy";

const capability = "nodeStorage";
const maxRows = 1024;
const maxCandidates = 64;
const expiryMs = 5 * 60_000;
const agentTimeoutMs = 85_000;
const uuid = z.string().uuid();
const imageId = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const tagPattern = /^rundea\/([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}):build$/;
const bounded = (max: number) => z.string().max(max).refine(value => !/[\r\n\u0000]/.test(value));
const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const disk = z.strictObject({ diskTotalBytes: counter, diskAvailableBytes: counter, at: z.string().max(64) });
const summary = z.strictObject({
  Type: bounded(40), TotalCount: bounded(20), Active: bounded(20), Size: bounded(40), Reclaimable: bounded(80),
});
const image = z.strictObject({ tag: bounded(300), imageId, size: bounded(40), platformRevision: z.string().regex(/^[0-9a-f]{40}$/).optional(), platformCreatedAt: bounded(64).optional() });
const container = z.strictObject({
  id: z.string().regex(/^[0-9a-f]{64}$/), imageId, name: bounded(128), running: z.boolean(),
  memoryLimitBytes: counter, memoryUsageBytes: counter.optional(), writableSize: bounded(128), managed: z.boolean(),
  platformRole: z.enum(["api","web"]).optional(),
  buildResidue: z.strictObject({ createdAt: bounded(64), finishedAt: bounded(64), exitCode: z.number().int().min(1).max(255) }).optional(),
});
export const snapshotSchema = z.strictObject({
  disk,
  memoryTotalBytes: counter, memoryAvailableBytes: counter, managedCommittedBytes: counter,
  systemReserveBytes: counter, buildHeadroomBytes: counter,
  summary: z.array(summary).max(16),
  images: z.array(image).max(maxRows),
  containers: z.array(container).max(maxRows),
  volumes: z.array(z.strictObject({ name: bounded(128), links: bounded(20), size: bounded(40) })).max(maxRows),
  retainedDeploymentIds: z.array(uuid).max(maxRows),
  cleanupInventoryComplete: z.boolean().optional(),
  inventoryWarnings: z.array(bounded(300)).max(8).optional(),
  extendedCleanupSupported: z.boolean().optional(),
  workdirKiB: z.strictObject({ deployments: counter.optional(), addons: counter.optional(), "runtime-router": counter.optional() }),
});
const applySchema = z.strictObject({
  removedTags: z.array(z.string().refine(tag => tagPattern.test(tag) || platformTagPattern.test(tag))).max(maxCandidates),
  removedContainers: z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(maxCandidates).optional(),
  failed: z.array(bounded(300)).max(maxCandidates + 1),
  cachePruned: z.boolean(), diskBefore: disk,
  diskAfter: disk.optional(), diskAfterUnavailable: z.boolean().optional(),
});
export type Snapshot = z.infer<typeof snapshotSchema>;
type Candidate = { tag: string; imageId: string; serviceName: string; size: string };
type EligibleArtifact = { id: string; image_id: string; service_name: string };
type Plan = {
  planId: string; nodeId: string; expiresAt: number; candidates: Candidate[];
  pruneBuildCache: boolean; cacheFingerprint: string;
  platformPolicy: PlatformPolicy | null; platformCandidates: PlatformCandidate[]; buildCandidates: BuildCandidate[];
};
type Socket = { send(payload: string): void };
type Pending = { nodeId: string; socket: Socket; resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };
type PreHandler = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

export function buildCacheFingerprint(snapshot: Snapshot): string {
  const cache = snapshot.summary.find(row => row.Type === "Build Cache");
  return cache ? [cache.TotalCount, cache.Active, cache.Size, cache.Reclaimable].join("|") : "";
}

// Image sizes include shared layers; never promise their sum as reclaimed bytes.
export function selectStorageCandidates(snapshot: Snapshot, eligible: EligibleArtifact[]): Candidate[] {
  if (snapshot.cleanupInventoryComplete === false) return [];
  const protectedIds = new Set(snapshot.retainedDeploymentIds);
  const referencedImages = new Set(snapshot.containers.map(c => c.imageId));
  const tags = new Map(snapshot.images.map(value => [value.tag, value]));
  const result: Candidate[] = [];
  const seen = new Set<string>();
  for (const row of eligible) {
    const tag = `rundea/${row.id}:build`;
    const present = tags.get(tag);
    if (!tagPattern.test(tag) || !imageId.safeParse(row.image_id).success || !present || present.imageId !== row.image_id ||
        protectedIds.has(row.id) || referencedImages.has(row.image_id) || seen.has(tag)) continue;
    seen.add(tag);
    result.push({ tag, imageId: row.image_id, serviceName: row.service_name, size: present.size });
    if (result.length === maxCandidates) break;
  }
  return result;
}

async function eligibleArtifacts(db: Pool | PoolClient, nodeId: string): Promise<EligibleArtifact[]> {
  const result = await db.query<EligibleArtifact>(
    `WITH ranked AS (
       SELECT id, row_number() OVER (PARTITION BY service_name ORDER BY created_at DESC,id DESC) AS rank
         FROM deployments
        WHERE node_id=$1 AND status IN ('READY','ROLLED_BACK')
     )
     SELECT d.id,d.image_id,d.service_name
       FROM deployments d LEFT JOIN ranked r ON r.id=d.id
      WHERE d.node_id=$1 AND d.status IN ('ROLLED_BACK','FAILED') AND d.image_id IS NOT NULL
        AND (r.rank IS NULL OR r.rank>$2)
        AND NOT EXISTS (SELECT 1 FROM deployments p WHERE p.rollback_target_id=d.id
                         AND p.status IN ('QUEUED','BUILDING','DEPLOYING','HEALTHCHECK'))
      ORDER BY d.created_at ASC,d.id ASC LIMIT 256`,
    [nodeId, runtimeArtifactRetentionLimit],
  );
  return result.rows;
}

export class NodeStorageService {
  private readonly pending = new Map<string, Pending>();
  private readonly plans = new Map<string, Plan>();
  private readonly busy = new Set<string>();

  constructor(private readonly pool: Pool, private readonly sockets: Map<string, Socket>) {}

  accept(nodeId: string, socket: Socket, event: Extract<AgentEvent, { type: "nodeStorage" }>): void {
    const pending = this.pending.get(event.requestId);
    if (!pending || pending.nodeId !== nodeId || pending.socket !== socket) return;
    clearTimeout(pending.timer);
    this.pending.delete(event.requestId);
    if (event.ok === true) pending.resolve(event.result);
    else pending.reject(new Error(typeof event.error === "string" && event.error.length <= 400
      ? event.error : "Agent storage operation failed"));
  }

  disconnect(nodeId: string, socket: Socket): void {
    for (const [id, p] of this.pending) {
      if (p.nodeId !== nodeId || p.socket !== socket) continue;
      clearTimeout(p.timer); this.pending.delete(id);
      p.reject(new Error("Agent disconnected during storage operation; inspect again before retry"));
    }
  }

  private async request(nodeId: string, payload: Record<string, unknown>): Promise<unknown> {
    const socket = this.sockets.get(nodeId);
    if (!socket) throw new Error("node Agent is not connected");
    if ([...this.pending.values()].some(p => p.nodeId === nodeId)) throw new Error("storage request already running");
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error("Agent storage request timed out; inspect again before retry"));
      }, agentTimeoutMs);
      this.pending.set(requestId, { nodeId, socket, timer, resolve, reject });
      try { socket.send(JSON.stringify({ type: "nodeStorage", requestId, ...payload })); }
      catch { clearTimeout(timer); this.pending.delete(requestId); reject(new Error("could not send storage command")); }
    });
  }

  private async available(nodeId: string, db: Pool | PoolClient = this.pool, lock = false): Promise<void> {
    const result = await db.query(
      "SELECT status,lifecycle_status,agent_capabilities FROM nodes WHERE id=$1" + (lock ? " FOR UPDATE" : ""), [nodeId],
    );
    const node = result.rows[0];
    if (!node || node.status !== "ONLINE" || node.lifecycle_status !== "ACTIVE" || !this.sockets.has(nodeId)) {
      throw new Error("node must be ACTIVE, ONLINE and connected");
    }
    if (!Array.isArray(node.agent_capabilities) || !node.agent_capabilities.includes(capability)) {
      throw new Error("Agent does not support storage diagnostics; update the Agent first");
    }
  }

  async inspect(nodeId: string): Promise<Snapshot> {
    await this.available(nodeId);
    return snapshotSchema.parse(await this.request(nodeId, { action: "inspect" }));
  }

  async plan(nodeId: string, pruneBuildCache: boolean, includePlatformImages = false, includeFailedBuildContainers = false) {
    if (this.busy.has(nodeId)) throw new Error("storage cleanup is running");
    const snapshot = await this.inspect(nodeId);
    if (snapshot.cleanupInventoryComplete === false) throw new Error("cleanup inventory incomplete; inspect the warnings and retry; nothing was deleted");
    if ((includePlatformImages || includeFailedBuildContainers) && snapshot.extendedCleanupSupported !== true) {
      throw new Error("extended storage cleanup requires Agent 0.1.28 or later and complete extended container evidence; inspect warnings");
    }
    const candidates = selectStorageCandidates(snapshot, await eligibleArtifacts(this.pool, nodeId));
    const platformPolicy = includePlatformImages ? await readPlatformPolicy(this.pool) : null;
    const platform = includePlatformImages ? selectPlatformCandidates(snapshot, platformPolicy) : { candidates: [], warning: undefined };
    const platformCandidates = platform.candidates.slice(0, maxCandidates-candidates.length);
    const evidence = includeFailedBuildContainers ? buildContainerEvidence(snapshot) : [];
    const matches = await matchFailedBuildContainers(this.pool, nodeId, evidence);
    const buildCandidates: BuildCandidate[] = [];
    for (const item of evidence) {
      const deploymentId = matches.get(item.id);
      const container = snapshot.containers.find(c=>c.id===item.id);
      if (deploymentId && uuid.safeParse(deploymentId).success && container && buildCandidates.length+candidates.length+platformCandidates.length<maxCandidates) {
        buildCandidates.push({...item,deploymentId,name:container.name,writableSize:container.writableSize});
      }
    }
    const cacheFingerprint = buildCacheFingerprint(snapshot);
    if (pruneBuildCache && !cacheFingerprint) throw new Error("build cache inventory unavailable; refuse cleanup");
    const plan: Plan = { nodeId, planId: randomUUID(), expiresAt: Date.now() + expiryMs, candidates, pruneBuildCache, cacheFingerprint, platformPolicy, platformCandidates, buildCandidates };
    for (const [key, p] of this.plans) {
      if (p.expiresAt <= Date.now() || p.nodeId === nodeId) this.plans.delete(key);
    }
    if (this.plans.size >= 64) throw new Error("too many outstanding storage plans");
    this.plans.set(plan.planId, plan);
    return {
      planId: plan.planId, nodeId, expiresAt: new Date(plan.expiresAt).toISOString(),
      keepLatest: runtimeArtifactRetentionLimit, candidates, pruneBuildCache,
      platformCandidates, buildCandidates, platformRetainedRevisions: platformPolicy?.retainedRevisions ?? [],
      ...(platform.warning ? { platformWarning: platform.warning } : {}),
      buildCache: snapshot.summary.find(row => row.Type === "Build Cache"),
      disk: snapshot.disk, protectedContainers: snapshot.containers.length-buildCandidates.length,
      notes: [
        "Only exact old Rundea tags with no running or stopped container reference.",
        "No volumes, databases, ordinary runtime containers, external images, or host files are deleted.",
        ...(includePlatformImages ? ["Only verified older platform image tags; current and two successful predecessors are protected, as are referenced and newer tags."] : []),
        ...(includeFailedBuildContainers ? ["Only individually correlated failed-build containers with an unchanged mount-free exited fingerprint; unknown and ambiguous containers are protected."] : []),
        "Image sizes include shared layers; actual reclaimed bytes are measured after execution.",
        ...(pruneBuildCache ? ["Unused dangling Docker build cache on this node may be removed; rebuilds may take longer."] : []),
        "Existing Agent-retained artifacts are additionally protected even if the local retention list is longer.",
      ],
    };
  }

  async apply(nodeId: string, planId: string) {
    const plan = this.plans.get(planId);
    if (!plan || plan.nodeId !== nodeId || plan.expiresAt <= Date.now()) throw new Error("cleanup plan is unknown, expired or bound to another node");
    if (this.busy.has(nodeId)) throw new Error("storage cleanup is already running");
    this.busy.add(nodeId);
    let reserved = false;
    let inTransaction = false;
    let sharedLock = false;
    const client = await this.pool.connect().catch(error => { this.busy.delete(nodeId); throw error; });
    try {
      await client.query("BEGIN");
      inTransaction = true;
      await client.query("SET LOCAL lock_timeout='10s'");
      // Session lock survives COMMIT until the Agent returns. The host platform
      // updater already takes the corresponding exclusive transaction lock.
      await client.query("SELECT pg_advisory_lock_shared(72616370125::bigint)");
      sharedLock = true;
      const platformBusy = await client.query("SELECT EXISTS(SELECT 1 FROM platform_update_jobs WHERE status IN ('QUEUED','RUNNING','RECOVERY_REQUIRED')) AS platform_busy");
      if (platformBusy.rows[0]?.platform_busy) throw new Error("platform update pending or active; retry later");
      await this.available(nodeId, client, true);
      if (plan.expiresAt <= Date.now()) throw new Error("cleanup plan expired; generate a new plan");
      const work = await client.query(
        `SELECT EXISTS(SELECT 1 FROM deployments WHERE node_id=$1 AND status IN ('QUEUED','BUILDING','DEPLOYING','HEALTHCHECK'))
             OR EXISTS(SELECT 1 FROM runtime_actions WHERE node_id=$1 AND status='RUNNING')
             OR EXISTS(SELECT 1 FROM node_maintenance_actions WHERE node_id=$1 AND status='RUNNING') AS busy`, [nodeId],
      );
      if (work.rows[0]?.busy) throw new Error("node has a queued deployment or active operation; retry later");
      const current = new Map((await eligibleArtifacts(client, nodeId)).map(row => [`rundea/${row.id}:build`, row.image_id]));
      if (plan.candidates.some(c => current.get(c.tag) !== c.imageId)) throw new Error("deployment history changed; generate a new plan");
      if (plan.platformCandidates.length && JSON.stringify(await readPlatformPolicy(client)) !== JSON.stringify(plan.platformPolicy)) {
        throw new Error("platform update history changed; generate a new plan");
      }
      const matchedBuilds=await matchFailedBuildContainers(client,nodeId,plan.buildCandidates);
      if (plan.buildCandidates.some(c=>matchedBuilds.get(c.id)!==c.deploymentId)) {
        throw new Error("failed-build provenance changed; generate a new plan");
      }
      await client.query("UPDATE nodes SET lifecycle_status='MAINTENANCE' WHERE id=$1 AND lifecycle_status='ACTIVE'", [nodeId]);
      await client.query("COMMIT");
      inTransaction=false;
      reserved=true;
      // One-shot plan. Never replay after a timeout or partial success.
      this.plans.delete(planId);
      const result = applySchema.parse(await this.request(nodeId, {
        action: "apply", candidates: plan.candidates.map(({ tag, imageId }) => ({ tag, imageId })),
        ...(plan.platformCandidates.length ? { platformPolicy:plan.platformPolicy, platformCandidates:plan.platformCandidates.map(({tag,imageId})=>({tag,imageId})) } : {}),
        ...(plan.buildCandidates.length ? { buildCandidates:plan.buildCandidates.map(({id,imageId,deploymentId,createdAt,finishedAt,exitCode})=>({id,imageId,deploymentId,createdAt,finishedAt,exitCode})) } : {}),
        pruneBuildCache: plan.pruneBuildCache, cacheFingerprint: plan.cacheFingerprint,
      }));
      return { planId, nodeId, ...result, reclaimedBytes: result.diskAfter
        ? Math.max(0, result.diskAfter.diskAvailableBytes - result.diskBefore.diskAvailableBytes) : null };
    } finally {
      let destroyConnection=false;
      try {
        if (inTransaction) await client.query("ROLLBACK");
        if (reserved) await client.query("UPDATE nodes SET lifecycle_status='ACTIVE' WHERE id=$1 AND lifecycle_status='MAINTENANCE'", [nodeId]);
        if (sharedLock) await client.query("SELECT pg_advisory_unlock_shared(72616370125::bigint)");
      } catch (error) {
        destroyConnection=true;
        throw error;
      } finally {
        client.release(destroyConnection);
        this.busy.delete(nodeId);
      }
    }
  }
}

export function registerNodeStorageRoutes(app: FastifyInstance, storage: NodeStorageService, requireControl: PreHandler) {
  const params = z.strictObject({ nodeId: uuid });
  const planInput = z.strictObject({ pruneBuildCache: z.boolean().default(false), includePlatformImages: z.boolean().default(false), includeFailedBuildContainers: z.boolean().default(false) });
  const applyInput = z.strictObject({ planId: uuid, confirmation: z.literal("DELETE_UNUSED_ARTIFACTS") });
  const options = { preHandler: requireControl };
  app.get("/v0/nodes/:nodeId/storage", options, async (request, reply) => {
    try { return await storage.inspect(params.parse(request.params).nodeId); }
    catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message.slice(0, 500) : "storage inventory failed" }); }
  });
  app.post("/v0/nodes/:nodeId/storage/plan", options, async (request, reply) => {
    try {
      const { nodeId } = params.parse(request.params);
      const input = planInput.parse(request.body);
      return await storage.plan(nodeId, input.pruneBuildCache, input.includePlatformImages, input.includeFailedBuildContainers);
    } catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message.slice(0, 500) : "storage plan failed" }); }
  });
  app.post("/v0/nodes/:nodeId/storage/apply", options, async (request, reply) => {
    try {
      const { nodeId } = params.parse(request.params);
      const { planId } = applyInput.parse(request.body);
      request.log.info({ nodeId, planId }, "operator confirmed storage cleanup plan");
      const result = await storage.apply(nodeId, planId);
      request.log.info({ nodeId, planId, removedTags: result.removedTags, removedContainers:result.removedContainers, failed: result.failed, reclaimedBytes: result.reclaimedBytes }, "storage cleanup result");
      return result;
    } catch (error) {
      request.log.warn({ err: error instanceof Error ? error.message.slice(0, 500) : "storage cleanup failed" }, "storage cleanup rejected or failed");
      return reply.code(409).send({ error: error instanceof Error ? error.message.slice(0, 500) : "storage cleanup failed" });
    }
  });
}
