import assert from "node:assert/strict";
import test from "node:test";
import type {Pool} from "pg";
import type {NodeStorageService} from "./node-storage";
import {FleetMaintenance,fleetSignals} from "./node-fleet";
const node="123e4567-e89b-42d3-a456-426614174000";
test("fleet alerts distinguish stale metrics, pressure, growth and uncertain maintenance",()=>{
  const now=Date.now(),at=new Date(now).toISOString(),g=1024**3;
  const row={status:"ONLINE",last_seen_at:at,disk_total_bytes:40*g,disk_available_bytes:3*g,disk_sampled_at:at,
    disk_baseline_available_bytes:10*g,host_memory_total_bytes:4*g,host_memory_available_bytes:g/4,host_resource_sampled_at:at,last_state:"UNKNOWN"};
  const result=fleetSignals(row,now);
  assert.deepEqual(result.alerts,["DISK_CRITICAL","MEMORY_LOW","DISK_FAST_GROWTH","CLEANUP_OUTCOME_UNKNOWN"]);
  const stale=fleetSignals({...row,disk_sampled_at:new Date(now-400_000).toISOString(),host_resource_sampled_at:null},now);
  assert.ok(stale.alerts.includes("DISK_TELEMETRY_STALE"));
  assert.ok(!stale.alerts.includes("DISK_CRITICAL"));
  assert.equal(stale.disk.growthBytes,null);
});
function fixture(mode:string,fail=false){
  const calls:string[]=[];const args:unknown[][]=[];
  const pool={query:async(sql:string,values:unknown[]=[])=>{
    calls.push(sql);args.push(values);
    if(sql.includes("WITH due AS"))return {rows:[{node_id:node,mode,prune_build_cache:false}]};
    if(sql.includes("SELECT 1 FROM node_storage_policies"))return {rowCount:1,rows:[{}]};
    return {rowCount:1,rows:[]};
  }} as unknown as Pool;
  let applied=0,discarded=0;
  const storage={
    plan:async(...a:unknown[])=>{assert.equal(a[5],"AUTOMATIC");return {planId:"plan",candidates:[{}],platformCandidates:[],buildCandidates:[],pruneBuildCache:false};},
    apply:async(...a:unknown[])=>{applied++;assert.equal(a[2],"AUTOMATIC");if(fail)throw new Error("disconnected");return {failed:[],reclaimedBytes:123};},
    discardAutomaticPlan:()=>{discarded++;},
  } as unknown as NodeStorageService;
  const service=new FleetMaintenance(pool,storage,()=>{});
  return {service,calls,args,counts:()=>({applied,discarded})};
}
test("scheduled PREVIEW never applies a plan",async()=>{
  const f=fixture("PREVIEW");await f.service.tick();assert.deepEqual(f.counts(),{applied:0,discarded:1});assert.equal(f.args.at(-1)?.[2],"PREVIEW");
});
test("automatic execution is leased and records measured result",async()=>{
  const f=fixture("AUTOMATIC");await f.service.tick();assert.deepEqual(f.counts(),{applied:1,discarded:1});assert.equal(f.args.at(-1)?.[2],"SUCCEEDED");assert.equal(f.args.at(-1)?.[4],123);
});
test("uncertain apply disables recurring maintenance and never retries the plan",async()=>{
  const f=fixture("AUTOMATIC",true);await f.service.tick();assert.deepEqual(f.counts(),{applied:1,discarded:1});assert.equal(f.args.at(-1)?.[2],"UNKNOWN");assert.match(f.calls.at(-1)??"",/UNKNOWN','PARTIAL.*DISABLED/);
});
test("enabling automatic maintenance requires explicit authorization",async()=>{
  const f=fixture("DISABLED");
  await assert.rejects(f.service.configure(node,{mode:"AUTOMATIC",intervalHours:24,minFreePercent:20,pruneBuildCache:false}),/confirmation/);
  assert.equal(f.calls.length,0);
});
