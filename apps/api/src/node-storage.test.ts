import assert from "node:assert/strict";
import test from "node:test";
import type { Pool } from "pg";
import { NodeStorageService, snapshotSchema, hostInventorySchema, selectStorageCandidates, buildCacheFingerprint } from "./node-storage";

const node = "1b833aeb-c50d-4b89-9b9c-9fd43af60b8e";
const otherNode = "15ed1e46-1d00-43a5-a7b6-9303babae08e";
const old = "741b0d47-bd5e-44dd-a0e9-8306e146462d";
const retained = "30ac58b2-120f-4b6b-96e0-64a5c5a11e9f";
const paused = "b5767b15-d5f9-4dcb-8efd-808f7e8354b2";
const id = (letter: string) => "sha256:" + letter.repeat(64);
const tag = (deployment: string) => `rundea/${deployment}:build`;
const disk = { diskTotalBytes: 100_000, diskAvailableBytes: 10_000, at: "2027-01-01T00:00:00Z" };
const snapshot = snapshotSchema.parse({
  disk, memoryTotalBytes: 4096, memoryAvailableBytes: 1024, managedCommittedBytes: 2048,
  systemReserveBytes: 768, buildHeadroomBytes: 1280,
  summary: [{ Type: "Build Cache", TotalCount: "5", Active: "0", Size: "2GB", Reclaimable: "2GB" }],
  images: [
    { tag: tag(old), imageId: id("a"), size: "500MB" },
    { tag: tag(retained), imageId: id("b"), size: "200MB" },
    { tag: tag(paused), imageId: id("c"), size: "500MB" },
    { tag: "postgres:17", imageId: id("d"), size: "300MB" },
  ],
  containers: [{ id: "c".repeat(64), imageId: id("c"), name: "paused", running: false, memoryLimitBytes: 768, writableSize: "1MB", managed: true }],
  volumes: [{ name: "database", links: "1", size: "12GB" }],
  retainedDeploymentIds: [retained], workdirKiB: { deployments: 123 },
});
const eligible = [
  { id: old, image_id: id("a"), service_name: "api" },
  { id: retained, image_id: id("b"), service_name: "api" },
  { id: paused, image_id: id("c"), service_name: "web" },
];

test("candidate selection intersects DB window with exact images; protects paused containers and local retention", () => {
  assert.deepEqual(selectStorageCandidates(snapshot, eligible).map(c => c.tag), [tag(old)]);
  assert.deepEqual(selectStorageCandidates(snapshot, [{ ...eligible[0]!, image_id: id("d") }]), []);
  assert.equal(buildCacheFingerprint(snapshot), "5|0|2GB|2GB");
});

test("plans are node-bound, one-shot, revalidated and only exact tags reach the Agent", async () => {
  let changed = false;
  let applied = 0;
  const query = async (sql: string) => {
    if (sql.includes("SELECT status,lifecycle_status")) return { rows: [{ status: "ONLINE", lifecycle_status: "ACTIVE", agent_capabilities: ["nodeStorage"] }] };
    if (sql.includes("WITH ranked")) return { rows: changed ? [] : eligible };
    if (sql.includes("AS busy")) return { rows: [{ busy: false }] };
    return { rows: [], rowCount: 1 };
  };
  const pool = { query, connect: async () => ({ query, release() {} }) } as unknown as Pool;
  const sockets = new Map();
  const service = new NodeStorageService(pool, sockets);
  const socket = {
    send(raw: string) {
      const command = JSON.parse(raw);
      if (command.action === "inspect") {
        service.accept(node, socket, { type: "nodeStorage", requestId: command.requestId, ok: true, result: snapshot });
      } else {
        applied++;
        assert.deepEqual(command.candidates, [{ tag: tag(old), imageId: id("a") }]);
        assert.equal(command.pruneBuildCache, true);
        assert.equal(command.cacheFingerprint, "5|0|2GB|2GB");
        service.accept(node, socket, { type: "nodeStorage", requestId: command.requestId, ok: true,
          result: { removedTags: [tag(old)], failed: [], cachePruned: true, diskBefore: disk, diskAfter: { ...disk, diskAvailableBytes: 20_000 } } });
      }
    },
  };
  sockets.set(node, socket);
  const plan = await service.plan(node, true);
  assert.equal(plan.keepLatest, 3);
  await assert.rejects(service.apply(otherNode, plan.planId), /bound to another node/);
  changed = true;
  await assert.rejects(service.apply(node, plan.planId), /history changed/);
  assert.equal(applied, 0);
  changed = false;
  const fresh = await service.plan(node, true);
  const outcome = await service.apply(node, fresh.planId);
  assert.equal(outcome.reclaimedBytes, 10_000);
  await assert.rejects(service.apply(node, fresh.planId), /unknown, expired/);
  assert.equal(applied, 1);
});

test("large inventories remain readable and incomplete inventory cannot produce a cleanup plan", async () => {
  const large = snapshotSchema.parse({
    ...snapshot, images: Array.from({ length: 350 }, (_, i) => ({
      tag: `example/image:${i}`, imageId: id("a"), size: "100MB",
    })), cleanupInventoryComplete: true, inventoryWarnings: [],
  });
  assert.equal(large.images.length, 350);
  const partial = snapshotSchema.parse({
    ...snapshot, cleanupInventoryComplete: false, inventoryWarnings: ["images: storage listing exceeds safe row limit"],
  });
  assert.deepEqual(selectStorageCandidates(partial, eligible), []);
  const pool = { query: async () => ({ rows: [{ status: "ONLINE", lifecycle_status: "ACTIVE", agent_capabilities: ["nodeStorage"] }] }) } as unknown as Pool;
  const sockets = new Map();
  const service = new NodeStorageService(pool, sockets);
  const socket = { send(raw: string) {
    service.accept(node, socket, { type: "nodeStorage", requestId: JSON.parse(raw).requestId, ok: true, result: partial });
  } };
  sockets.set(node, socket);
  assert.equal((await service.inspect(node)).disk.diskAvailableBytes, disk.diskAvailableBytes);
  await assert.rejects(service.plan(node, false), /cleanup inventory incomplete/);
  await assert.rejects(service.plan(node, true), /cleanup inventory incomplete/);
});


test("host inventory is separately capability-gated, read-only, bounded and node-bound", async () => {
  const inventory = hostInventorySchema.parse({
    at: "2027-01-01T00:00:00Z", cpuCount: 2, memoryTotalBytes: 4096, memoryAvailableBytes: 1024,
    filesystems: [{ mount:"/", fsType:"ext4", totalBytes:1000, usedBytes:700, availableBytes:250, reservedBytes:50,
      scannedBytes:600,unattributedBytes:100,overlappingBytes:0,entries:4,complete:false,buckets:[{category:"docker-layers",allocatedBytes:600}] }],
    skippedMounts: 7, imageInventory: { topLevelUnique:1, allUnique:2, hiddenUnique:1, images:[] },
    processes: [{pid:1,name:"systemd",rssBytes:100}], services: [{name:"docker.service",active:"active",sub:"running"}],
    listeners: [{protocol:"tcp",family:"ipv4",port:443,scope:"any"}], warnings:["partial scan"],
  });
  assert.equal(hostInventorySchema.safeParse({...inventory, arbitraryPath:"/secret"}).success,false);
  assert.equal(hostInventorySchema.safeParse({...inventory, processes:[{pid:1,name:"bad",rssBytes:100,environment:{}}]}).success,false);
  let supports = false;
  const pool = { query: async () => ({ rows: [{ status:"ONLINE",lifecycle_status:"ACTIVE",agent_capabilities:supports?["nodeStorage","nodeHostInventory"]:["nodeStorage"] }] }) } as unknown as Pool;
  const sockets = new Map();
  const service = new NodeStorageService(pool,sockets);
  let requests = 0;
  const socket = { send(raw:string) {
    const cmd=JSON.parse(raw);requests++;
    assert.equal(cmd.action,"hostInventory");
    assert.deepEqual(Object.keys(cmd).sort(),["action","requestId","type"]);
    service.accept(otherNode,socket,{type:"nodeStorage",requestId:cmd.requestId,ok:true,result:{}});
    service.accept(node,socket,{type:"nodeStorage",requestId:cmd.requestId,ok:true,result:inventory});
  }};
  sockets.set(node,socket);
  await assert.rejects(service.hostInventory(node),/update the Agent/);
  assert.equal(requests,0);
  supports=true;
  assert.deepEqual(await service.hostInventory(node),inventory);
  assert.equal(requests,1);
});

test("cleanup journal is written before dispatch and unknown outcome is not reported as success", async () => {
  const calls:string[]=[];
  const query=async(sql:string)=>{
    calls.push(sql);
    if(sql.includes("SELECT status,lifecycle_status"))return {rows:[{status:"ONLINE",lifecycle_status:"ACTIVE",agent_capabilities:["nodeStorage"]}]};
    if(sql.includes("WITH ranked"))return {rows:eligible};
    if(sql.includes("AS busy"))return {rows:[{busy:false}]};
    return {rows:[],rowCount:1};
  };
  const pool={query,connect:async()=>({query,release(){}})} as unknown as Pool;
  const sockets=new Map();
  const service=new NodeStorageService(pool,sockets);
  const socket={send(raw:string){
    const command=JSON.parse(raw);
    if(command.action==="inspect"){
      service.accept(node,socket,{type:"nodeStorage",requestId:command.requestId,ok:true,result:snapshot});
    }else{
      assert.ok(calls.some(sql=>sql.includes("INSERT INTO node_storage_actions")));
      service.accept(node,socket,{type:"nodeStorage",requestId:command.requestId,ok:false,error:"connection interrupted"});
    }
  }};
  sockets.set(node,socket);
  const plan=await service.plan(node,false);
  await assert.rejects(service.apply(node,plan.planId),/connection interrupted/);
  assert.ok(calls.some(sql=>sql.includes("status='UNKNOWN'")));
  await assert.rejects(service.apply(node,plan.planId),/unknown, expired/);
});
