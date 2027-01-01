import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import * as z from "zod/v4";
import type { NodeStorageService } from "./node-storage";

const uuid=z.string().uuid();
const policySchema=z.strictObject({
  mode:z.enum(["DISABLED","PREVIEW","AUTOMATIC"]),
  intervalHours:z.number().int().min(1).max(168).default(24),
  minFreePercent:z.number().int().min(5).max(50).default(20),
  pruneBuildCache:z.boolean().default(false),
  confirmation:z.literal("ENABLE_AUTOMATIC_STORAGE_MAINTENANCE").optional(),
});
export type PolicyInput=z.infer<typeof policySchema>;
type Control=(request:FastifyRequest,reply:FastifyReply)=>Promise<void>;
type FleetRow=Record<string,unknown>;
const numberOrNull=(v:unknown):number|null=>v==null?null:Number(v);

export function fleetSignals(row:FleetRow,now=Date.now()){
  const diskTotal=numberOrNull(row.disk_total_bytes),diskFree=numberOrNull(row.disk_available_bytes);
  const memTotal=numberOrNull(row.host_memory_total_bytes),memFree=numberOrNull(row.host_memory_available_bytes);
  const fresh=(at:unknown)=>{const ms=at==null?NaN:new Date(String(at)).getTime();return Number.isFinite(ms)&&ms<=now+60_000&&now-ms<=180_000;};
  const diskFresh=fresh(row.disk_sampled_at);
  const hostFresh=fresh(row.host_resource_sampled_at);
  const percent=diskTotal&&diskFree!==null?100*diskFree/diskTotal:null;
  const memoryPercent=memTotal&&memFree!==null?100*memFree/memTotal:null;
  const threshold=Number(row.min_free_percent??20);
  const alerts:string[]=[];
  if(row.status!=="ONLINE")alerts.push("OFFLINE");
  else {if(!fresh(row.last_seen_at))alerts.push("HEARTBEAT_STALE");if(!diskFresh)alerts.push("DISK_TELEMETRY_STALE");}
  if(diskFresh&&percent!==null&&(percent<=Math.min(10,threshold)||(diskFree!==null&&diskFree<2*1024**3)))alerts.push("DISK_CRITICAL");
  else if(diskFresh&&percent!==null&&percent<=threshold)alerts.push("DISK_LOW");
  if(hostFresh&&memoryPercent!==null&&memoryPercent<=10)alerts.push("MEMORY_LOW");
  if(hostFresh&&Number(row.host_cpu_count)>0&&Number(row.host_load_one)>=1.5*Number(row.host_cpu_count))alerts.push("CPU_PRESSURE");
  const baseline=numberOrNull(row.disk_baseline_available_bytes);
  const growth=diskFresh&&diskFree!==null&&baseline!==null?Math.max(0,baseline-diskFree):null;
  if(growth!==null&&diskTotal&&growth>=Math.max(2*1024**3,0.1*diskTotal))alerts.push("DISK_FAST_GROWTH");
  if(row.last_state==="UNKNOWN")alerts.push("CLEANUP_OUTCOME_UNKNOWN");
  if(row.host_unknown===true)alerts.push("HOST_MAINTENANCE_UNKNOWN");
  if(row.last_state==="PARTIAL"||row.last_state==="FAILED")alerts.push("MAINTENANCE_ATTENTION");
  return {disk:{totalBytes:diskTotal,availableBytes:diskFree,freePercent:percent,sampledAt:row.disk_sampled_at??null,fresh:diskFresh,
    growthBytes:growth,baselineAt:row.disk_baseline_at??null},
    memory:{totalBytes:memTotal,availableBytes:memFree,freePercent:memoryPercent,fresh:hostFresh,sampledAt:row.host_resource_sampled_at??null},
    cpu:{count:numberOrNull(row.host_cpu_count),loadOne:numberOrNull(row.host_load_one),fresh:hostFresh},
    alerts};
}
function policyView(row:FleetRow|undefined){
  return {mode:row?.mode??"DISABLED",intervalHours:row?.interval_hours??24,minFreePercent:row?.min_free_percent??20,
    pruneBuildCache:row?.prune_build_cache??false,lastAttemptAt:row?.last_attempt_at??null,lastState:row?.last_state??null,
    lastCandidateCount:row?.last_candidate_count??null,lastReclaimedBytes:numberOrNull(row?.last_reclaimed_bytes),
    running:row?.run_token!=null};
}
export async function readFleet(pool:Pool,cursor?:string,workspaceId?:string){
  const rows=(await pool.query(`SELECT n.id,n.name,n.status,n.lifecycle_status,n.workspace_id,n.last_seen_at,n.agent_version,n.agent_capabilities,
      left(w.name,120) AS workspace_name,n.disk_total_bytes,n.disk_available_bytes,n.disk_sampled_at,
      n.host_memory_total_bytes,n.host_memory_available_bytes,n.host_cpu_count,n.host_load_one,n.host_resource_sampled_at,
      n.disk_baseline_available_bytes,n.disk_baseline_at,
      p.mode,p.interval_hours,p.min_free_percent,p.prune_build_cache,p.last_attempt_at,p.last_state,p.last_candidate_count,p.last_reclaimed_bytes,p.run_token,
      EXISTS(SELECT 1 FROM node_host_actions h WHERE h.node_id=n.id AND h.status='UNKNOWN' AND h.acknowledged_at IS NULL) AS host_unknown
      FROM nodes n LEFT JOIN workspaces w ON w.id=n.workspace_id LEFT JOIN node_storage_policies p ON p.node_id=n.id
      WHERE n.lifecycle_status<>'ARCHIVED' AND ($1::uuid IS NULL OR n.id>$1) AND ($2::uuid IS NULL OR n.workspace_id=$2)
      ORDER BY n.id LIMIT 101`,[cursor??null,workspaceId??null])).rows;
  return {nodes:rows.slice(0,100).map(row=>({id:row.id,name:row.name,status:row.status,lifecycleStatus:row.lifecycle_status,
    workspaceId:row.workspace_id,workspaceName:row.workspace_name,lastSeenAt:row.last_seen_at,agentVersion:row.agent_version,
    agentCapabilities:row.agent_capabilities??[],...fleetSignals(row),policy:policyView(row)})),
    nextCursor:rows.length>100?rows[99].id:null};
}
export class FleetMaintenance {
  private running=false;
  private timer:ReturnType<typeof setInterval>|undefined;
  private current:Promise<void>|undefined;
  constructor(private pool:Pool,private storage:NodeStorageService,private log:(error:unknown)=>void){}
  start(){if(this.timer)return;this.timer=setInterval(()=>{if(this.running)return;this.running=true;this.current=this.tick().catch(this.log).finally(()=>{this.running=false;});},60_000);this.timer.unref();}
  async stop(){if(this.timer)clearInterval(this.timer);this.timer=undefined;await this.current;}
  async read(nodeId:string){
    const result=await this.pool.query("SELECT p.* FROM nodes n LEFT JOIN node_storage_policies p ON p.node_id=n.id WHERE n.id=$1",[nodeId]);
    if(!result.rowCount)throw new Error("node not found");
    return policyView(result.rows[0]);
  }
  async configure(nodeId:string,input:PolicyInput){
    if(input.mode==="AUTOMATIC"&&input.confirmation!=="ENABLE_AUTOMATIC_STORAGE_MAINTENANCE")throw new Error("explicit automatic maintenance confirmation required");
    const result=await this.pool.query(`INSERT INTO node_storage_policies(node_id,mode,interval_hours,min_free_percent,prune_build_cache)
       SELECT id,$2,$3,$4,$5 FROM nodes WHERE id=$1 AND lifecycle_status<>'ARCHIVED'
       ON CONFLICT(node_id) DO UPDATE SET mode=EXCLUDED.mode,interval_hours=EXCLUDED.interval_hours,
        min_free_percent=EXCLUDED.min_free_percent,prune_build_cache=EXCLUDED.prune_build_cache,updated_at=now(),
        last_attempt_at=NULL,last_state=NULL,last_candidate_count=NULL,last_reclaimed_bytes=NULL
       WHERE node_storage_policies.run_token IS NULL RETURNING *`,[nodeId,input.mode,input.intervalHours,input.minFreePercent,input.pruneBuildCache]);
    if(!result.rowCount)throw new Error("node unavailable or policy run in progress; retry when finished");
    return policyView(result.rows[0]);
  }
  async tick(){
    // A crashed coordinator may have dispatched a destructive action. Do not
    // replay a lease, even if its previous outcome is unknown.
    await this.pool.query(`UPDATE node_storage_policies SET mode='DISABLED',last_state='UNKNOWN',run_token=NULL,lease_until=NULL
       WHERE run_token IS NOT NULL AND lease_until<now()`);
    const token=randomUUID();
    const claim=(await this.pool.query(`WITH due AS (
      SELECT p.node_id FROM node_storage_policies p JOIN nodes n ON n.id=p.node_id
      WHERE p.mode<>'DISABLED' AND p.run_token IS NULL AND n.status='ONLINE' AND n.lifecycle_status='ACTIVE'
       AND n.last_seen_at>now()-interval '3 minutes'
       AND n.disk_sampled_at BETWEEN now()-interval '3 minutes' AND now()+interval '1 minute'
       AND n.disk_total_bytes>0 AND n.agent_capabilities @> '["nodeStorage","nodeHostInventory"]'::jsonb
       AND (p.last_attempt_at IS NULL OR p.last_attempt_at<=now()-make_interval(hours=>p.interval_hours)
        OR (p.last_attempt_at<=now()-interval '1 hour' AND n.disk_available_bytes::numeric*100<=n.disk_total_bytes::numeric*p.min_free_percent))
       ORDER BY p.last_attempt_at ASC NULLS FIRST,p.node_id LIMIT 1 FOR UPDATE OF p SKIP LOCKED)
      UPDATE node_storage_policies p SET run_token=$1,lease_until=now()+interval '10 minutes',last_attempt_at=now(),
       last_state='RUNNING',last_candidate_count=NULL,last_reclaimed_bytes=NULL
      FROM due WHERE p.node_id=due.node_id RETURNING p.*`,[token])).rows[0];
    if(!claim)return;
    const id=String(claim.node_id);let planId:string|undefined;let state="FAILED";let count:number|null=null;let reclaimed:number|null=null;let applying=false;
    try{
      const plan=await this.storage.plan(id,claim.prune_build_cache===true,true,true,false,"AUTOMATIC");
      planId=plan.planId;count=plan.candidates.length+plan.platformCandidates.length+plan.buildCandidates.length;
      // Preview never consumes a destructive plan. A complete fresh inventory
      // is required for both modes; no volumes or arbitrary host files.
      if(claim.mode==="PREVIEW")state="PREVIEW";
      else if(count===0&&!plan.pruneBuildCache)state="NOOP";
      else{
        const valid=await this.pool.query("SELECT 1 FROM node_storage_policies WHERE node_id=$1 AND run_token=$2 AND mode='AUTOMATIC' AND lease_until>now()",[id,token]);
        if(valid.rowCount!==1)throw new Error("automatic maintenance lease unavailable");
        applying=true;
        const result=await this.storage.apply(id,plan.planId,"AUTOMATIC");
        reclaimed=result.reclaimedBytes;
        state=result.failed.length?"PARTIAL":"SUCCEEDED";
      }
    }catch(error){state=applying?"UNKNOWN":"FAILED";this.log(error);}
    finally{
      if(planId)this.storage.discardAutomaticPlan(id,planId);
      await this.pool.query(`UPDATE node_storage_policies SET last_state=$3,last_candidate_count=$4,last_reclaimed_bytes=$5,
        mode=CASE WHEN $3 IN ('UNKNOWN','PARTIAL') THEN 'DISABLED' ELSE mode END,run_token=NULL,lease_until=NULL
        WHERE node_id=$1 AND run_token=$2`,[id,token,state,count,reclaimed]);
    }
  }
}
export function registerFleetRoutes(app:FastifyInstance,pool:Pool,maintenance:FleetMaintenance,requireControl:Control){
  const query=z.strictObject({cursor:uuid.optional(),workspaceId:uuid.optional()});
  const params=z.strictObject({nodeId:uuid});
  const opts={preHandler:requireControl};
  app.get("/v0/infrastructure/fleet",opts,async(request,reply)=>{
    try{const q=query.parse(request.query);return await readFleet(pool,q.cursor,q.workspaceId);}
    catch(e){return reply.code(400).send({error:e instanceof Error?e.message.slice(0,300):"fleet unavailable"});}
  });
  app.get("/v0/nodes/:nodeId/storage/policy",opts,async(request,reply)=>{
    try{return await maintenance.read(params.parse(request.params).nodeId);}
    catch(e){return reply.code(404).send({error:e instanceof Error?e.message.slice(0,300):"policy unavailable"});}
  });
  app.post("/v0/nodes/:nodeId/storage/policy",opts,async(request,reply)=>{
    try{return await maintenance.configure(params.parse(request.params).nodeId,policySchema.parse(request.body));}
    catch(e){return reply.code(409).send({error:e instanceof Error?e.message.slice(0,300):"policy unavailable"});}
  });
}
