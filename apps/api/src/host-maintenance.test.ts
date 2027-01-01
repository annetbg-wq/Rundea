import assert from "node:assert/strict";
import test from "node:test";
import type {Pool} from "pg";
import type {NodeStorageService} from "./node-storage";
import {HostMaintenance,hostSpecSchema,hostPreviewSchema} from "./host-maintenance";
const node="123e4567-e89b-42d3-a456-426614174000",id="123e4567-e89b-42d3-a456-426614174001";
const oldBoot="123e4567-e89b-42d3-a456-426614174002",newBoot="123e4567-e89b-42d3-a456-426614174003";
const spec={kind:"CLEAN_APT_CACHE" as const};
const preview={kind:spec.kind,fingerprint:"a".repeat(64),summary:"APT cache only",packages:[],runningContainers:0,requiresDrained:false};
test("strict host operation schema refuses shell, arbitrary paths and mismatched options",()=>{
 assert.equal(hostSpecSchema.safeParse({kind:"CLEAN_APT_CACHE",shell:"rm -rf /"}).success,false);
 assert.equal(hostSpecSchema.safeParse({kind:"VACUUM_JOURNAL",days:1}).success,false);
 assert.equal(hostSpecSchema.safeParse({kind:"RESTART_SERVICE",unit:"--help"}).success,false);
 assert.equal(hostSpecSchema.safeParse({kind:"UPDATE_OS",unit:"example.service"}).success,false);
 assert.equal(hostSpecSchema.safeParse({kind:"RESTART_SERVICE",unit:"example.service"}).success,true);
 assert.equal(hostPreviewSchema.safeParse({...preview,extra:"path"}).success,false);
});
test("host operation persists RUNNING before dispatch; interrupted response remains UNKNOWN",async()=>{
 const calls:string[]=[];
 const query=async(sql:string)=>{
  calls.push(sql);
  if(sql.includes("pg_try_advisory"))return {rows:[{locked:true}]};
  if(sql.includes("SELECT * FROM node_host_actions"))return {rows:[{spec,preview}]};
  if(sql.includes("SELECT status,lifecycle_status"))return {rows:[{status:"ONLINE",lifecycle_status:"ACTIVE",agent_capabilities:["nodeHostMaintenance"]}]};
  if(sql.includes("AS workloads"))return {rows:[{busy:false,platform_busy:false,workloads:false}]};
  return {rows:[],rowCount:1};
 };
 const pool={query,connect:async()=>({query,release(){}})} as unknown as Pool;
 let resolve!:()=>void;const done=new Promise<void>(r=>{resolve=r;});
 const storage={hostMaintenanceRequest:async()=>{
   assert.ok(calls.includes("COMMIT"));
   assert.ok(calls.some(q=>q.includes("status='RUNNING',started_at")));
   throw new Error("disconnected");
 }} as unknown as NodeStorageService;
 const service=new HostMaintenance(pool,storage,()=>resolve());
 assert.equal((await service.apply(node,id)).status,"RUNNING");
 await done;await new Promise(r=>setImmediate(r));
 assert.ok(calls.some(q=>q.includes("status='UNKNOWN'")));
 assert.ok(!calls.some(q=>q.includes("SET lifecycle_status='ACTIVE'")));
});
test("reboot succeeds only after changed boot identity",async()=>{
 let boot=oldBoot;const calls:string[]=[];
 const pool={query:async(sql:string)=>{
  calls.push(sql);if(sql.includes("SELECT id,result_boot_id"))return {rows:[{id,result_boot_id:oldBoot,started_at:new Date()}]};
  return {rows:[],rowCount:1};
 }} as unknown as Pool;
 const storage={hostMaintenanceRequest:async()=>({bootId:boot})} as unknown as NodeStorageService;
 const service=new HostMaintenance(pool,storage,()=>{});
 await service.history(node);assert.ok(!calls.some(q=>q.includes("SET status='SUCCEEDED'")));
 boot=newBoot;await service.history(node);assert.ok(calls.some(q=>q.includes("SET status='SUCCEEDED'")));
});
test("unknown outcome cannot be acknowledged while host is busy",async()=>{
 const pool={query:async()=>{throw new Error("must not update database");}} as unknown as Pool;
 const storage={hostMaintenanceRequest:async()=>({idle:false})} as unknown as NodeStorageService;
 await assert.rejects(new HostMaintenance(pool,storage,()=>{}).acknowledge(node,id),/still busy/);
});

test("reboot recovery runs without UI history request",async()=>{
 const calls:string[]=[];
 const pool={query:async(sql:string)=>{
  calls.push(sql);
  if(sql.includes("SELECT DISTINCT h.node_id"))return {rows:[{node_id:node}]};
  if(sql.includes("SELECT id,result_boot_id"))return {rows:[{id,result_boot_id:oldBoot,started_at:new Date()}]};
  return {rows:[],rowCount:1};
 }} as unknown as Pool;
 const storage={hostMaintenanceRequest:async()=>({bootId:newBoot})} as unknown as NodeStorageService;
 await new HostMaintenance(pool,storage,()=>{}).reconcilePendingReboots();
 assert.ok(calls.some(q=>q.includes("SET status='SUCCEEDED'")));
});
