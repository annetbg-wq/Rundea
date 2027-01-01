import {randomUUID} from "node:crypto";
import type {FastifyInstance,FastifyReply,FastifyRequest} from "fastify";
import type {Pool,PoolClient} from "pg";
import * as z from "zod/v4";
import type {NodeStorageService} from "./node-storage";

const uuid=z.string().uuid();
const kind=z.enum(["START_SERVICE","STOP_SERVICE","RESTART_SERVICE","VACUUM_JOURNAL","CLEAN_APT_CACHE","REFRESH_APT_INDEX","UPDATE_OS","REBOOT","SYNC_PLATFORM_UPDATER"]);
export const hostSpecSchema=z.strictObject({kind,unit:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}\.service$/).optional(),days:z.union([z.literal(14),z.literal(30)]).optional()}).superRefine((value,ctx)=>{
  const service=value.kind.endsWith("_SERVICE");
  if(service!==!!value.unit||(value.kind==="VACUUM_JOURNAL")!==!!value.days)ctx.addIssue({code:"custom",message:"exact service unit or journal retention is required only for that action"});
});
type Spec=z.infer<typeof hostSpecSchema>;
const sha=z.string().regex(/^[0-9a-f]{64}$/);
const boot=z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
export const hostPreviewSchema=z.strictObject({
  kind,fingerprint:sha,summary:z.string().max(240),packages:z.array(z.strictObject({name:z.string().regex(/^[a-z0-9][a-z0-9+.-]{0,110}(:[a-z0-9-]{1,20})?$/),version:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.+:~_-]{0,180}$/)})).max(128),
  bootId:boot.optional(),runningContainers:z.number().int().min(0).max(1024),requiresDrained:z.boolean(),
});
const resultSchema=z.strictObject({status:z.enum(["SUCCEEDED","REBOOT_REQUESTED"]),bootId:boot.optional()});
type Control=(request:FastifyRequest,reply:FastifyReply)=>Promise<void>;
const exclusiveHostKinds=new Set(["UPDATE_OS","REBOOT"]);
async function releaseIfResolved(db:Pool|PoolClient,nodeId:string){
  await db.query(`UPDATE nodes n SET lifecycle_status='ACTIVE' WHERE n.id=$1 AND n.lifecycle_status='MAINTENANCE'
    AND NOT EXISTS(SELECT 1 FROM node_host_actions h WHERE h.node_id=n.id AND (h.status IN ('RUNNING','REBOOT_REQUESTED') OR (h.status='UNKNOWN' AND h.acknowledged_at IS NULL)))`,[nodeId]);
}
export async function recoverHostMaintenance(pool:Pool){
  await pool.query("UPDATE node_host_actions SET status='UNKNOWN',error='Control Plane interrupted operation; verify before acknowledging',completed_at=now() WHERE status='RUNNING'");
}

export class HostMaintenance{
  private active=new Set<string>();
  private reconciling=new Set<string>();
  private timer:ReturnType<typeof setInterval>|undefined;
  private tickPromise:Promise<void>|undefined;
  private rebootCursor:string|null=null;
  constructor(private pool:Pool,private storage:NodeStorageService,private logger:(error:unknown)=>void){}
  start(){
    if(this.timer)return;
    this.timer=setInterval(()=>{if(this.tickPromise)return;this.tickPromise=this.reconcilePendingReboots().catch(this.logger).finally(()=>{this.tickPromise=undefined;});},30_000);
    this.timer.unref();
  }
  async stop(){if(this.timer)clearInterval(this.timer);this.timer=undefined;await this.tickPromise;}
  async reconcilePendingReboots(){
    await this.pool.query("UPDATE node_host_actions SET status='UNKNOWN',completed_at=now(),error='Reboot not verified after ten minutes' WHERE status='REBOOT_REQUESTED' AND started_at<now()-interval '10 minutes'");
    const rows=(await this.pool.query(`SELECT DISTINCT h.node_id FROM node_host_actions h JOIN nodes n ON n.id=h.node_id
      WHERE h.kind='REBOOT' AND h.result_boot_id IS NOT NULL AND n.status='ONLINE'
        AND (h.status='REBOOT_REQUESTED' OR (h.status='UNKNOWN' AND h.acknowledged_at IS NULL))
        AND ($1::uuid IS NULL OR h.node_id>$1)
      ORDER BY h.node_id LIMIT 8`,[this.rebootCursor])).rows;
    this.rebootCursor=rows.length===8?String(rows[7].node_id):null;
    // Independent verification on reconnection, not dependent on a UI visit.
    await Promise.all(rows.map(row=>this.reconcileReboot(String(row.node_id))));
  }
  async plan(nodeId:string,spec:Spec){
    const preview=hostPreviewSchema.parse(await this.storage.hostMaintenanceRequest(nodeId,"hostMaintenancePlan",spec));
    if(preview.kind!==spec.kind||preview.requiresDrained!==exclusiveHostKinds.has(spec.kind)||(spec.kind==="REBOOT"&&!preview.bootId))throw new Error("Agent host preview does not match request");
    const id=randomUUID();
    await this.pool.query("DELETE FROM node_host_actions WHERE node_id=$1 AND status='PLANNED' AND expires_at<now()",[nodeId]);
    const row=await this.pool.query(`INSERT INTO node_host_actions(id,node_id,kind,status,spec,preview,expires_at)
      SELECT $1,$2,$3,'PLANNED',$4::jsonb,$5::jsonb,now()+interval '5 minutes'
      WHERE (SELECT count(*) FROM node_host_actions WHERE node_id=$2 AND status='PLANNED' AND expires_at>now())<5
      RETURNING expires_at`,[id,nodeId,spec.kind,JSON.stringify(spec),JSON.stringify(preview)]);
    if(!row.rowCount)throw new Error("too many outstanding host maintenance plans");
    return {id,nodeId,spec,preview,expiresAt:row.rows[0].expires_at};
  }
  async apply(nodeId:string,id:string){
    if(this.active.size>=2||this.active.has(nodeId))throw new Error("host maintenance concurrency limit reached");
    this.active.add(nodeId);
    const client=await this.pool.connect().catch(error=>{this.active.delete(nodeId);throw error;});
    let locked=false,committed=false;
    try{
      await client.query("BEGIN");
      await client.query("SET LOCAL lock_timeout='10s'");
      // Synchronize with the independent platform switch and storage cleanup.
      const lock=await client.query("SELECT pg_try_advisory_lock_shared(72616370125::bigint) AS locked");
      locked=lock.rows[0]?.locked===true;if(!locked)throw new Error("platform update in progress");
      const job=(await client.query("SELECT * FROM node_host_actions WHERE id=$1 AND node_id=$2 AND status='PLANNED' AND expires_at>now() FOR UPDATE",[id,nodeId])).rows[0];
      if(!job)throw new Error("unknown, expired or already used host plan");
      const spec=hostSpecSchema.parse(job.spec),preview=hostPreviewSchema.parse(job.preview);
      const node=(await client.query("SELECT status,lifecycle_status,agent_capabilities FROM nodes WHERE id=$1 FOR UPDATE",[nodeId])).rows[0];
      if(!node||node.status!=="ONLINE"||node.lifecycle_status!=="ACTIVE"||!Array.isArray(node.agent_capabilities)||!node.agent_capabilities.includes("nodeHostMaintenance"))throw new Error("node must be active, online and support host maintenance");
      const busy=(await client.query(`SELECT
        EXISTS(SELECT 1 FROM platform_update_jobs WHERE status IN ('QUEUED','RUNNING','RECOVERY_REQUIRED')) AS platform_busy,
        EXISTS(SELECT 1 FROM deployments WHERE node_id=$1 AND status IN ('QUEUED','BUILDING','DEPLOYING','HEALTHCHECK'))
        OR EXISTS(SELECT 1 FROM runtime_actions WHERE node_id=$1 AND status='RUNNING')
        OR EXISTS(SELECT 1 FROM node_maintenance_actions WHERE node_id=$1 AND status='RUNNING')
        OR EXISTS(SELECT 1 FROM node_storage_actions WHERE node_id=$1 AND status='RUNNING')
        OR EXISTS(SELECT 1 FROM node_storage_policies WHERE node_id=$1 AND run_token IS NOT NULL)
        OR EXISTS(SELECT 1 FROM node_host_actions WHERE node_id=$1 AND status='UNKNOWN' AND acknowledged_at IS NULL) AS busy,
        EXISTS(SELECT 1 FROM deployments WHERE node_id=$1 AND status='READY' AND NOT runtime_paused)
        OR EXISTS(SELECT 1 FROM project_redis_addons WHERE node_id=$1)
        OR EXISTS(SELECT 1 FROM service_domains WHERE node_id=$1 AND status<>'DELETING') AS workloads`,[nodeId])).rows[0];
      if(busy?.platform_busy||busy?.busy)throw new Error("node or platform has active operations");
      if(preview.requiresDrained&&busy?.workloads)throw new Error("drain deployments, Redis and domains before OS maintenance");
      await client.query("UPDATE nodes SET lifecycle_status='MAINTENANCE' WHERE id=$1 AND lifecycle_status='ACTIVE'",[nodeId]);
      await client.query("UPDATE node_host_actions SET status='RUNNING',started_at=now(),result_boot_id=$2 WHERE id=$1",[id,preview.bootId??null]);
      await client.query("COMMIT");committed=true;
      // Return 202 immediately. The durable row is the source of truth; never
      // replay after an interrupted socket or Control Plane.
      void this.execute(client,nodeId,id,spec,preview).catch(this.logger);
      return {id,nodeId,status:"RUNNING"};
    }finally{
      if(!committed){
        let destroy=false;try{await client.query("ROLLBACK");if(locked)await client.query("SELECT pg_advisory_unlock_shared(72616370125::bigint)");}
        catch{destroy=true;}finally{client.release(destroy);this.active.delete(nodeId);}
      }
    }
  }
  private async execute(client:PoolClient,nodeId:string,id:string,spec:Spec,preview:z.infer<typeof hostPreviewSchema>){
    let destroy=false;
    try{
      const result=resultSchema.parse(await this.storage.hostMaintenanceRequest(nodeId,"hostMaintenanceApply",spec,preview.fingerprint));
      if((spec.kind==="REBOOT")!==(result.status==="REBOOT_REQUESTED")||(spec.kind==="REBOOT"&&result.bootId!==preview.bootId))throw new Error("host maintenance result did not match plan");
      await client.query("UPDATE node_host_actions SET status=$2,completed_at=CASE WHEN $2='SUCCEEDED' THEN now() ELSE NULL END WHERE id=$1 AND status='RUNNING'",[id,result.status]);
      if(result.status==="SUCCEEDED")await releaseIfResolved(client,nodeId);
    }catch(error){
      this.logger(error);
      // A command may have started before connection loss. Keep the node in
      // maintenance and require a read/acknowledgment before new workloads.
      await client.query("UPDATE node_host_actions SET status='UNKNOWN',completed_at=now(),error='Host action interrupted or rejected; verify before acknowledgment' WHERE id=$1 AND status='RUNNING'",[id]);
    }finally{
      try{await client.query("SELECT pg_advisory_unlock_shared(72616370125::bigint)");}catch{destroy=true;}
      client.release(destroy);this.active.delete(nodeId);
    }
  }
  private async reconcileReboot(nodeId:string){
    if(this.reconciling.has(nodeId))return;
    this.reconciling.add(nodeId);
    try{
    const pending=(await this.pool.query(`SELECT id,result_boot_id,started_at FROM node_host_actions WHERE node_id=$1 AND kind='REBOOT' AND result_boot_id IS NOT NULL
      AND (status='REBOOT_REQUESTED' OR (status='UNKNOWN' AND acknowledged_at IS NULL)) ORDER BY created_at DESC LIMIT 1`,[nodeId])).rows[0];
    if(pending){
      try{
        const actual=z.strictObject({bootId:boot}).parse(await this.storage.hostMaintenanceRequest(nodeId,"hostBootIdentity"));
        if(actual.bootId!==pending.result_boot_id){
          await this.pool.query("UPDATE node_host_actions SET status='SUCCEEDED',completed_at=now(),error=NULL WHERE id=$1 AND status IN ('REBOOT_REQUESTED','UNKNOWN') AND acknowledged_at IS NULL",[pending.id]);
          await releaseIfResolved(this.pool,nodeId);
        }
      }catch{/* offline or still rebooting; not a verified success */}
      if(Date.now()-new Date(pending.started_at).getTime()>10*60_000)await this.pool.query("UPDATE node_host_actions SET status='UNKNOWN',completed_at=now(),error='Reboot not verified after ten minutes' WHERE id=$1 AND status='REBOOT_REQUESTED'",[pending.id]);
    }
    }finally{this.reconciling.delete(nodeId);}
  }
  async history(nodeId:string){
    await this.reconcileReboot(nodeId);
    const rows=await this.pool.query(`SELECT id,kind,status,created_at AS "createdAt",started_at AS "startedAt",completed_at AS "completedAt",acknowledged_at AS "acknowledgedAt",
      preview->>'summary' AS summary,error FROM node_host_actions WHERE node_id=$1 AND status<>'PLANNED' ORDER BY created_at DESC LIMIT 25`,[nodeId]);
    return {actions:rows.rows};
  }
  async acknowledge(nodeId:string,id:string){
    const idle=z.strictObject({idle:z.boolean()}).parse(await this.storage.hostMaintenanceRequest(nodeId,"hostMaintenanceIdle"));
    if(!idle.idle)throw new Error("Agent or host maintenance unit still busy; cannot acknowledge");
    const r=await this.pool.query("UPDATE node_host_actions SET acknowledged_at=now() WHERE id=$1 AND node_id=$2 AND status='UNKNOWN' AND acknowledged_at IS NULL RETURNING id",[id,nodeId]);
    if(!r.rowCount)throw new Error("no unresolved unknown action");
    await releaseIfResolved(this.pool,nodeId);
    return {id,status:"UNKNOWN",acknowledged:true};
  }
}
export function registerHostMaintenanceRoutes(app:FastifyInstance,service:HostMaintenance,requireControl:Control){
  const options={preHandler:requireControl};const params=z.strictObject({nodeId:uuid});
  app.post("/v0/nodes/:nodeId/host-maintenance/plan",options,async(request,reply)=>{try{return await service.plan(params.parse(request.params).nodeId,hostSpecSchema.parse(request.body));}catch(e){return reply.code(409).send({error:e instanceof Error?e.message.slice(0,400):"host plan unavailable"});}});
  app.post("/v0/nodes/:nodeId/host-maintenance/apply",options,async(request,reply)=>{try{
    const body=z.strictObject({id:uuid,confirmation:z.literal("APPLY_HOST_MAINTENANCE")}).parse(request.body);
    return reply.code(202).send(await service.apply(params.parse(request.params).nodeId,body.id));
  }catch(e){return reply.code(409).send({error:e instanceof Error?e.message.slice(0,400):"host apply unavailable"});}});
  app.get("/v0/nodes/:nodeId/host-maintenance/history",options,async(request,reply)=>{try{return await service.history(params.parse(request.params).nodeId);}catch(e){return reply.code(409).send({error:e instanceof Error?e.message.slice(0,400):"host history unavailable"});}});
  app.post("/v0/nodes/:nodeId/host-maintenance/acknowledge",options,async(request,reply)=>{try{
    const body=z.strictObject({id:uuid,confirmation:z.literal("ACKNOWLEDGE_UNKNOWN_HOST_ACTION")}).parse(request.body);
    return await service.acknowledge(params.parse(request.params).nodeId,body.id);
  }catch(e){return reply.code(409).send({error:e instanceof Error?e.message.slice(0,400):"acknowledgment unavailable"});}});
}
