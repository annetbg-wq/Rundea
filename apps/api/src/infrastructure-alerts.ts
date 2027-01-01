import {randomUUID} from "node:crypto";
import type {FastifyInstance,FastifyReply,FastifyRequest} from "fastify";
import type {Pool} from "pg";
import * as z from "zod/v4";
import {readFleet} from "./node-fleet";
type FleetNode=Awaited<ReturnType<typeof readFleet>>["nodes"][number];
type Control=(request:FastifyRequest,reply:FastifyReply)=>Promise<void>;
const uuid=z.string().uuid();
const codes=["OFFLINE","HEARTBEAT_STALE","DISK_TELEMETRY_STALE","DISK_CRITICAL","DISK_LOW","DISK_FAST_GROWTH","MEMORY_LOW","CPU_PRESSURE","CLEANUP_OUTCOME_UNKNOWN","MAINTENANCE_ATTENTION","HOST_MAINTENANCE_UNKNOWN"] as const;
type Code=(typeof codes)[number];
const critical=new Set<Code>(["OFFLINE","DISK_CRITICAL","CLEANUP_OUTCOME_UNKNOWN","HOST_MAINTENANCE_UNKNOWN"]);
const diskSignals=new Set<Code>(["DISK_CRITICAL","DISK_LOW","DISK_FAST_GROWTH"]);
const hostSignals=new Set<Code>(["MEMORY_LOW","CPU_PRESSURE"]);
export function alertTransitions(node:FleetNode){
 const desired=new Set(node.alerts.filter((v):v is Code=>codes.includes(v as Code)));
 // A missing/stale reading never resolves a previously observed resource
 // problem. It opens a separate telemetry alert until fresh data returns.
 const resolved=codes.filter(code=>!desired.has(code)&&(!diskSignals.has(code)||(node.status==="ONLINE"&&node.disk.fresh))&&(!hostSignals.has(code)||(node.status==="ONLINE"&&node.memory.fresh)));
 return {desired:[...desired].map(code=>({id:randomUUID(),node_id:node.id,code,severity:critical.has(code)?"CRITICAL":"WARNING"})),resolved:{node_id:node.id,codes:resolved}};
}
export class InfrastructureAlerts{
 private cursor:string|undefined;
 private timer:ReturnType<typeof setInterval>|undefined;
 private current:Promise<void>|undefined;
 constructor(private pool:Pool,private log:(error:unknown)=>void){}
 start(){if(this.timer)return;const run=()=>{if(this.current)return;this.current=this.tick().catch(this.log).finally(()=>{this.current=undefined;});};/* Give Agents a reconnect window after Control Plane startup. */this.timer=setInterval(run,60_000);this.timer.unref();}
 async stop(){if(this.timer)clearInterval(this.timer);this.timer=undefined;await this.current;}
 async tick(){
  const page=await readFleet(this.pool,this.cursor);
  const transitions=page.nodes.map(alertTransitions);
  const desired=transitions.flatMap(v=>v.desired),resolved=transitions.map(v=>v.resolved);
  // Two bounded bulk writes rather than one query per server or alert; no
  // event payloads, logs or repeated full historical scans.
  if(desired.length)await this.pool.query(`INSERT INTO infrastructure_alerts(id,node_id,code,severity)
    SELECT id,node_id,code,severity FROM jsonb_to_recordset($1::jsonb) AS d(id uuid,node_id uuid,code text,severity text)
    ON CONFLICT(node_id,code) WHERE resolved_at IS NULL DO UPDATE SET last_seen_at=now()
    WHERE infrastructure_alerts.last_seen_at<now()-interval '5 minutes'`,[JSON.stringify(desired)]);
  if(resolved.length)await this.pool.query(`UPDATE infrastructure_alerts a SET resolved_at=now()
    FROM jsonb_to_recordset($1::jsonb) AS d(node_id uuid,codes jsonb)
    WHERE a.node_id=d.node_id AND a.resolved_at IS NULL AND d.codes ? a.code`,[JSON.stringify(resolved)]);
  this.cursor=page.nextCursor??undefined;
  // Resolving archived nodes and pruning at most 500 closed old episodes
  // keeps the inbox bounded without sweeping unrelated operational tables.
  await this.pool.query(`UPDATE infrastructure_alerts a SET resolved_at=now() FROM nodes n
    WHERE a.node_id=n.id AND n.lifecycle_status='ARCHIVED' AND a.resolved_at IS NULL`);
  await this.pool.query(`DELETE FROM infrastructure_alerts WHERE id IN
    (SELECT id FROM infrastructure_alerts WHERE resolved_at<now()-interval '30 days' ORDER BY resolved_at LIMIT 500)`);
 }
 async read(cursor?:string,activeOnly=true){
  const rows=(await this.pool.query(`SELECT a.id,a.node_id AS "nodeId",n.name AS "nodeName",left(w.name,120) AS "workspaceName",a.code,a.severity,
     a.opened_at AS "openedAt",a.last_seen_at AS "lastSeenAt",a.acknowledged_at AS "acknowledgedAt",a.resolved_at AS "resolvedAt"
    FROM infrastructure_alerts a JOIN nodes n ON n.id=a.node_id LEFT JOIN workspaces w ON w.id=n.workspace_id
    WHERE (NOT $2::boolean OR a.resolved_at IS NULL)
      AND ($1::uuid IS NULL OR (a.opened_at,a.id)<(SELECT opened_at,id FROM infrastructure_alerts WHERE id=$1))
    ORDER BY a.opened_at DESC,a.id DESC LIMIT 101`,[cursor??null,activeOnly])).rows;
  const unread=(await this.pool.query("SELECT count(*)::integer AS count FROM infrastructure_alerts WHERE resolved_at IS NULL AND acknowledged_at IS NULL")).rows[0]?.count??0;
  return {alerts:rows.slice(0,100),unread,nextCursor:rows.length>100?rows[99].id:null};
 }
 async acknowledge(id:string){
  const result=await this.pool.query(`UPDATE infrastructure_alerts SET acknowledged_at=coalesce(acknowledged_at,now())
    WHERE id=$1 RETURNING id,acknowledged_at AS "acknowledgedAt"`,[id]);
  if(!result.rowCount)throw new Error("alert not found");return result.rows[0];
 }
}
export function registerInfrastructureAlertRoutes(app:FastifyInstance,service:InfrastructureAlerts,requireControl:Control){
 const opts={preHandler:requireControl};
 app.get("/v0/infrastructure/alerts",opts,async(request,reply)=>{
  try{const q=z.strictObject({cursor:uuid.optional(),activeOnly:z.enum(["true","false"]).optional()}).parse(request.query);
   return await service.read(q.cursor,q.activeOnly!=="false");}
  catch(e){return reply.code(400).send({error:e instanceof Error?e.message.slice(0,300):"alert feed unavailable"});}
 });
 app.post("/v0/infrastructure/alerts/:id/acknowledge",opts,async(request,reply)=>{
  try{z.strictObject({}).parse(request.body??{});return await service.acknowledge(z.strictObject({id:uuid}).parse(request.params).id);}
  catch(e){return reply.code(400).send({error:e instanceof Error?e.message.slice(0,300):"alert acknowledgment failed"});}
 });
}
