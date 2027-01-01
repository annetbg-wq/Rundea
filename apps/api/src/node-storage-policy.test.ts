import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { snapshotSchema } from "./node-storage";
import { platformRetentionPolicy, selectPlatformCandidates, buildContainerEvidence, matchFailedBuildContainers } from "./node-storage-policy";

const rev = (v:string) => v.repeat(40);
const hash = (v:number) => "sha256:"+v.toString(16).padStart(64,"0");
const revisions=["a","b","c","d","e","f"].map(rev);
const policy=platformRetentionPolicy(revisions[0],revisions[4],[
  {target_sha:revisions[0]!,previous_sha:revisions[1]!},
  {target_sha:revisions[1]!,previous_sha:revisions[2]!},
]);
const images=revisions.flatMap((revision,i)=>["api","web"].map((role,j)=>({
  tag:`ghcr.io/annetbg-wq/rundea-${role}:${revision}`,imageId:hash(i*2+j+1),size:"500MB",
  platformRevision:revision,platformCreatedAt:i===5?"2027-01-08T00:00:00Z":`2027-01-0${7-i}T00:00:00Z`,
})));
const disk={diskTotalBytes:100,diskAvailableBytes:10,at:"2027-01-01T00:00:00Z"};
const snapshot=snapshotSchema.parse({
  disk,memoryTotalBytes:100,memoryAvailableBytes:40,managedCommittedBytes:30,systemReserveBytes:20,buildHeadroomBytes:50,
  summary:[],images,volumes:[],retainedDeploymentIds:[],workdirKiB:{},cleanupInventoryComplete:true,extendedCleanupSupported:true,
  containers:[
    {id:"1".repeat(64),imageId:images[0]!.imageId,name:"api",running:true,managed:false,memoryLimitBytes:0,writableSize:"1MB",platformRole:"api"},
    {id:"2".repeat(64),imageId:images[1]!.imageId,name:"web",running:true,managed:false,memoryLimitBytes:0,writableSize:"1MB",platformRole:"web"},
    {id:"3".repeat(64),imageId:images[6]!.imageId,name:"paused",running:false,managed:true,memoryLimitBytes:0,writableSize:"1MB"},
    {id:"4".repeat(64),imageId:hash(99),name:"residue",running:false,managed:false,memoryLimitBytes:1024,writableSize:"900MB",buildResidue:{createdAt:"2027-01-01T10:00:00Z",finishedAt:"2027-01-01T10:05:00Z",exitCode:137}},
  ],
});
test("platform cleanup requires actual successful chain and both current/retained pairs",()=>{
  assert.equal(platformRetentionPolicy(revisions[0],null,[]),null);
  assert.deepEqual(policy?.retainedRevisions,revisions.slice(0,3));
  assert.deepEqual(selectPlatformCandidates(snapshot,policy).candidates.map(c=>c.tag),[images[7]!.tag]);
  assert.equal(selectPlatformCandidates({...snapshot,containers:snapshot.containers.slice(1)},policy).candidates.length,0);
  assert.equal(selectPlatformCandidates({...snapshot,images:images.filter((_,i)=>i!==4)},policy).candidates.length,0);
  assert.equal(selectPlatformCandidates({...snapshot,images:images.map((im,i)=>i===7?{...im,platformRevision:rev("b")}:im)},policy).candidates.length,0);
});
test("failed-build candidates require exact unique fingerprint and unambiguous database evidence",async()=>{
  const evidence=buildContainerEvidence(snapshot);
  assert.equal(evidence.length,1);
  const id=evidence[0]!.id;
  assert.equal(buildContainerEvidence({...snapshot,containers:[...snapshot.containers,{...snapshot.containers[3]!,id:id.slice(0,12)+"a".repeat(52)}]}).length,0);
  const deployment="741b0d47-bd5e-44dd-a0e9-8306e146462d";
  const db={query:async(sql:string,params:unknown[])=>{
    assert.match(sql,/d.status='FAILED' AND d.image_id IS NULL/);
    assert.match(sql,/Running in/);
    assert.match(sql,/e.stream='build'/);
    assert.equal((JSON.parse(params[1] as string)[0] as {id:string}).id,id);
    return {rows:[{container_id:id,deployment_id:deployment}]};
  }} as unknown as Pool;
  assert.equal((await matchFailedBuildContainers(db,"node",evidence)).get(id),deployment);
  const ambiguous={query:async()=>({rows:[{container_id:id,deployment_id:deployment},{container_id:id,deployment_id:"other"}]})} as unknown as Pool;
  assert.equal((await matchFailedBuildContainers(ambiguous,"node",evidence)).size,0);
});
