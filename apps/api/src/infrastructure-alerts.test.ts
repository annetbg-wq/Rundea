import assert from "node:assert/strict";
import test from "node:test";
import {alertTransitions} from "./infrastructure-alerts";
type Node=Parameters<typeof alertTransitions>[0];
function node(overrides:Partial<Node>={}):Node{
 return {id:"123e4567-e89b-42d3-a456-426614174000",status:"ONLINE",alerts:[],disk:{fresh:true},memory:{fresh:true},...overrides} as Node;
}
test("active warnings become durable episodes and critical alerts are marked",()=>{
 const result=alertTransitions(node({alerts:["DISK_CRITICAL","MEMORY_LOW"]}));
 assert.deepEqual(result.desired.map(v=>[v.code,v.severity]),[["DISK_CRITICAL","CRITICAL"],["MEMORY_LOW","WARNING"]]);
 assert.ok(!result.resolved.codes.includes("DISK_CRITICAL"));
});
test("stale or offline readings never resolve prior disk or RAM pressure",()=>{
 const n=node({status:"OFFLINE",alerts:["OFFLINE"]});
 const result=alertTransitions(n);
 assert.ok(!result.resolved.codes.includes("DISK_CRITICAL"));assert.ok(!result.resolved.codes.includes("MEMORY_LOW"));
 const fresh=alertTransitions(node());
 assert.ok(fresh.resolved.codes.includes("DISK_CRITICAL"));assert.ok(fresh.resolved.codes.includes("MEMORY_LOW"));
});
