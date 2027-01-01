import React, { useMemo, useState } from "react";
import "./node-management.css";
import { FleetOverview, StorageMaintenancePolicy } from "./FleetOverview";
import { HostMaintenancePanel } from "./HostMaintenancePanel";
import { InfrastructureAlertInbox } from "./InfrastructureAlertInbox";

type NodeChoice = { id:string; name:string; status:string; lifecycleStatus:string; agentCapabilities:string[] };
type Disk = { diskTotalBytes:number; diskAvailableBytes:number; at:string };
type Image = { tag:string; imageId:string; size:string; topLevel?:boolean };
type Owner = { deploymentId:string; imageId:string; status:string; serviceName:string; projectName:string };
type Storage = { disk:Disk; memoryTotalBytes:number; memoryAvailableBytes:number; summary:{Type:string;TotalCount:string;Active:string;Size:string;Reclaimable:string}[];
  images:Image[]; containers:{id:string;name:string;running:boolean;managed:boolean;writableSize:string;imageId:string;stateStatus?:string;exitCode?:number;mountCount?:number;createdAt?:string;finishedAt?:string}[];
  volumes:{name:string;size:string;links:string}[]; workdirKiB:Record<string,number>; inventoryWarnings?:string[];
  ownership?:Owner[]; ownershipComplete?:boolean; cleanupInventoryComplete?:boolean };
type Filesystem = { mount:string;fsType:string;totalBytes:number;usedBytes:number;availableBytes:number;reservedBytes:number;scannedBytes:number;
  unattributedBytes:number;overlappingBytes:number;complete:boolean;entries:number;buckets:{category:string;allocatedBytes:number}[] };
type Inventory = { at:string;cpuCount:number;memoryTotalBytes:number;memoryAvailableBytes:number;filesystems:Filesystem[];skippedMounts:number;
  imageInventory?:{topLevelUnique:number;allUnique:number;hiddenUnique:number;images:Image[]};
  ownership?:Owner[];ownershipComplete?:boolean;
  processes:{pid:number;name:string;rssBytes:number}[];services:{name:string;active:string;sub:string}[];
  listeners:{protocol:string;family:string;port:number;scope:string}[];warnings:string[] };
type ImageCandidate = { tag:string;imageId:string; serviceName:string;size:string;proof?:string };
type BuildCandidate = { id:string;name:string;writableSize:string };
type Plan = { planId:string;nodeId:string;expiresAt:string;keepLatest:number;candidates:ImageCandidate[];platformCandidates:ImageCandidate[];
  buildCandidates:BuildCandidate[];pruneBuildCache:boolean;protectedContainers:number;platformWarning?:string;notes:string[];buildCache?:{Reclaimable:string} };
type Result = { removedTags:string[];removedContainers?:string[];failed:string[];reclaimedBytes:number|null;cachePruned:boolean };
type Action = { planId:string;status:string;createdAt:string;finishedAt?:string;requestedTags:number;requestedContainers:number;requestedCache:boolean;removedTags:number|null;removedContainers:number|null;reclaimedBytes:number|null };

function size(n:number|null|undefined){
  if(n == null || !Number.isFinite(n))return "Not measured";
  if(n<1000)return `${n} B`;
  if(n<1e6)return `${(n/1e3).toFixed(1)} KB`;
  if(n<1e9)return `${(n/1e6).toFixed(1)} MB`;
  return `${(n/1e9).toFixed(2)} GB`;
}
function pretty(value:string){return value.replace(/-/g," ").replace(/^./,c=>c.toUpperCase());}
async function request<T>(nodeId:string,path:string,body?:unknown):Promise<T>{
  const response=await fetch(`/api/v0/nodes/${encodeURIComponent(nodeId)}${path}`,{
    cache:"no-store",...(body===undefined?{}:{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)})
  });
  const payload=await response.json();
  if(!response.ok)throw new Error(typeof payload?.error==="string"?payload.error:`HTTP ${response.status}`);
  return payload as T;
}
function ImageTable({images,ownership}:{images:Image[];ownership?:Owner[]}){
  const owners=useMemo(()=>{
    const map=new Map<string,Set<string>>();
    for(const o of ownership??[]){const labels=map.get(o.imageId)??new Set();labels.add(`${o.projectName} / ${o.serviceName}`);map.set(o.imageId,labels);}
    return map;
  },[ownership]);
  return <div className="nmScroll"><table><thead><tr><th>Image tag</th><th>Owner</th><th>Reported size</th></tr></thead><tbody>
    {images.map((im,i)=><tr key={im.imageId+im.tag+i}><td><code>{im.tag}</code>{im.topLevel===false&&<small>Intermediate / hidden</small>}</td>
      <td>{owners.get(im.imageId)?[...owners.get(im.imageId)!].join(", "):im.tag.startsWith("ghcr.io/annetbg-wq/rundea-")?"Rundea platform":"Unattributed"}</td><td>{im.size}</td></tr>)}
  </tbody></table></div>;
}
function NodeManager({node}:{node:NodeChoice}){
  const [storage,setStorage]=useState<Storage>();
  const [host,setHost]=useState<Inventory>();
  const [history,setHistory]=useState<Action[]>();
  const [plan,setPlan]=useState<Plan>();
  const [approved,setApproved]=useState(false);
  const [result,setResult]=useState<Result>();
  const [busy,setBusy]=useState("");
  const [error,setError]=useState("");
  const [platform,setPlatform]=useState(false);
  const [legacy,setLegacy]=useState(false);
  const [failed,setFailed]=useState(false);
  const [cache,setCache]=useState(false);
  const ready=node.status==="ONLINE"&&node.lifecycleStatus==="ACTIVE";
  const storageReady=ready&&node.agentCapabilities.includes("nodeStorage");
  const hostReady=node.status==="ONLINE"&&node.agentCapabilities.includes("nodeHostInventory");
  function invalidate(){setPlan(undefined);setApproved(false);}
  async function run(label:string,execute:()=>Promise<void>){
    setBusy(label);setError("");
    try{await execute();}catch(e){setError(e instanceof Error?e.message:"Operation failed");}finally{setBusy("");}
  }
  const readStorage=()=>run("Reading storage",async()=>{invalidate();setStorage(await request<Storage>(node.id,"/storage"));});
  const readHost=()=>run("Scanning host",async()=>{setHost(await request<Inventory>(node.id,"/host-inventory"));});
  const readHistory=()=>run("Reading history",async()=>{setHistory((await request<{actions:Action[]}>(node.id,"/storage/history")).actions);});
  const preview=()=>run("Building plan",async()=>{
    invalidate();setResult(undefined);
    setPlan(await request<Plan>(node.id,"/storage/plan",{includePlatformImages:platform,verifyLegacyPlatformImages:platform&&legacy&&node.agentCapabilities.includes("legacyPlatformImageProof"),includeFailedBuildContainers:failed,pruneBuildCache:cache}));
  });
  const apply=()=>run("Applying confirmed plan",async()=>{
    if(!plan||!approved||plan.nodeId!==node.id||Date.parse(plan.expiresAt)<=Date.now())throw new Error("Review a fresh plan before applying.");
    const current=plan;invalidate();setHost(undefined);setStorage(undefined);
    setResult(await request<Result>(node.id,"/storage/apply",{planId:current.planId,confirmation:"DELETE_UNUSED_ARTIFACTS"}));
    setHistory((await request<{actions:Action[]}>(node.id,"/storage/history")).actions);
  });
  const imageCandidates=plan?[...plan.candidates,...plan.platformCandidates]:[];
  return <div className="nmPanel">
    <header><div><h3>{node.name}</h3><p>Inspect resources and maintain this server without a shell.</p></div><span className={ready?"nmOnline":"nmOffline"}>{node.status} · {node.lifecycleStatus}</span></header>
    <div className="nmButtons">
      <button disabled={!storageReady||!!busy} onClick={()=>void readStorage()}>Inspect Docker</button>
      <button disabled={!hostReady||!!busy} onClick={()=>void readHost()}>Full host audit</button>
      <button disabled={!!busy} onClick={()=>void readHistory()}>Cleanup history</button>
    </div>
    {!hostReady&&ready&&<p className="nmWarning">Full host audit requires an Agent with nodeHostInventory. Update Agent first.</p>}
    {busy&&<p role="status">{busy}…</p>}
    {error&&<p role="alert" className="nmWarning">{error}</p>}
    {storage&&<>
      <div className="nmStats">
        <div><small>Disk available / total</small><strong>{size(storage.disk.diskAvailableBytes)} / {size(storage.disk.diskTotalBytes)}</strong></div>
        <div><small>RAM available / total</small><strong>{size(storage.memoryAvailableBytes)} / {size(storage.memoryTotalBytes)}</strong></div>
      </div>
      <div className="nmScroll"><table><thead><tr><th>Docker</th><th>Total / active</th><th>Reported usage</th><th>Reclaimable estimate</th></tr></thead><tbody>
        {storage.summary.map(row=><tr key={row.Type}><td>{row.Type}</td><td>{row.TotalCount} / {row.Active}</td><td>{row.Size}</td><td>{row.Reclaimable}</td></tr>)}
      </tbody></table></div>
      {storage.inventoryWarnings?.map((w,i)=><p key={i} className="nmWarning">{w}</p>)}
      <details><summary>Docker images ({storage.images.length} tags)</summary><ImageTable images={storage.images} ownership={storage.ownership}/></details>
      <details><summary>Containers ({storage.containers.length})</summary><div className="nmScroll"><table><thead><tr><th>Name</th><th>State</th><th>Owner</th><th>Writable size</th></tr></thead><tbody>
        {storage.containers.map(c=><tr key={c.id}><td>{c.name}</td><td>{c.running?"Running":c.stateStatus??"Stopped"}{c.exitCode!==undefined&&<small>Exit {c.exitCode}</small>}{c.finishedAt&&<small>Finished {new Date(c.finishedAt).toLocaleString()}</small>}</td><td>{c.managed?"Managed":"Host / external"}{c.mountCount!==undefined&&<small>{c.mountCount} mounts</small>}</td><td>{c.writableSize}</td></tr>)}
      </tbody></table></div></details>
      <details><summary>Persistent volumes and Agent workdirs</summary><div className="nmScroll"><table><tbody>{storage.volumes.map(v=><tr key={v.name}><td>{v.name}</td><td>{v.size}</td><td>{v.links} links</td></tr>)}{Object.entries(storage.workdirKiB).map(([k,v])=><tr key={k}><td>Agent / {k}</td><td>{size(v*1024)}</td><td>Workdir</td></tr>)}</tbody></table></div></details>
    </>}
    {host&&<>
      <h4>Host resource inventory</h4>
      <div className="nmStats">
        <div><small>Logical CPUs</small><strong>{host.cpuCount}</strong></div>
        <div><small>RAM available / total</small><strong>{size(host.memoryAvailableBytes)} / {size(host.memoryTotalBytes)}</strong></div>
        <div><small>Local filesystems</small><strong>{host.filesystems.length}</strong></div>
      </div>
      {host.warnings.map((w,i)=><p key={i} className="nmWarning">{w}</p>)}
      <p>Allocated blocks are counted once for hard links. Filesystem metadata, snapshots, shared extents and deleted-open files can cause differences. {host.skippedMounts} mount entries (remote, pseudo, aliases or unsupported) were not deep-scanned.</p>
      {host.filesystems.map(f=><section className="nmFS" key={f.mount}>
        <header><strong>{f.mount} · {f.fsType}</strong><small>{f.complete?"Scan completed":"Partial scan"}</small></header>
        <div className="nmMeter" aria-label="Filesystem usage"><i style={{width:`${f.totalBytes?Math.min(100,100*f.usedBytes/f.totalBytes):0}%`}}/><b style={{width:`${f.totalBytes?Math.min(100,100*f.reservedBytes/f.totalBytes):0}%`}}/></div>
        <p>{size(f.usedBytes)} used · {size(f.availableBytes)} available · {size(f.reservedBytes)} reserved / {size(f.totalBytes)} total</p>
        <div className="nmScroll"><table><tbody>
          {f.buckets.map(b=><tr key={b.category}><td>{pretty(b.category)}</td><td>{size(b.allocatedBytes)}</td></tr>)}
          {f.unattributedBytes>0&&<tr className="nmWarning"><td>Not attributed by scan</td><td>{size(f.unattributedBytes)}</td></tr>}
          {f.overlappingBytes>0&&<tr className="nmWarning"><td>Allocated-count overlap</td><td>{size(f.overlappingBytes)}</td></tr>}
        </tbody></table></div>
      </section>)}
      {host.imageInventory&&<details><summary>All Docker images: {host.imageInventory.allUnique} IDs · {host.imageInventory.hiddenUnique} hidden</summary><ImageTable images={host.imageInventory.images} ownership={host.ownership}/></details>}
      {host.ownershipComplete===false&&<p className="nmWarning">Ownership listing is bounded; some tags may remain unattributed.</p>}
      <details><summary>Largest processes by RSS ({host.processes.length})</summary><div className="nmScroll"><table><thead><tr><th>PID</th><th>Process</th><th>RSS</th></tr></thead><tbody>{host.processes.map(p=><tr key={p.pid}><td>{p.pid}</td><td>{p.name}</td><td>{size(p.rssBytes)}</td></tr>)}</tbody></table></div></details>
      <details><summary>Systemd services ({host.services.length})</summary><div className="nmScroll"><table><thead><tr><th>Service</th><th>Active</th><th>State</th></tr></thead><tbody>{host.services.map(s=><tr key={s.name}><td>{s.name}</td><td>{s.active}</td><td>{s.sub}</td></tr>)}</tbody></table></div></details>
      <details><summary>Listening TCP / bound UDP ports ({host.listeners.length})</summary><div className="nmScroll"><table><thead><tr><th>Port</th><th>Protocol</th><th>Family</th><th>Scope</th></tr></thead><tbody>{host.listeners.map(p=><tr key={`${p.port}/${p.protocol}/${p.family}/${p.scope}`}><td>{p.port}</td><td>{p.protocol}</td><td>{p.family}</td><td>{p.scope}</td></tr>)}</tbody></table></div></details>
    </>}
    <section className="nmMaintenance">
      <h4>Safe storage cleanup</h4><p>Preview only. Running and paused containers, retained revisions and persistent data are protected.</p>
      <label><input type="checkbox" checked={platform} disabled={!!busy} onChange={e=>{invalidate();setPlatform(e.target.checked);}}/> Include verified old Rundea platform images</label>
      {platform&&<label><input type="checkbox" checked={legacy} disabled={!!busy||!node.agentCapabilities.includes("legacyPlatformImageProof")} onChange={e=>{invalidate();setLegacy(e.target.checked);}}/> Verify legacy unlabeled platform images against registry (exact config digest)</label>}
      <label><input type="checkbox" checked={failed} disabled={!!busy} onChange={e=>{invalidate();setFailed(e.target.checked);}}/> Include proven failed-build remnants</label>
      <label><input type="checkbox" checked={cache} disabled={!!busy} onChange={e=>{invalidate();setCache(e.target.checked);}}/> Include unused dangling build cache</label>
      <button type="button" disabled={!storageReady||!!busy} onClick={()=>void preview()}>Generate cleanup plan</button>
      {plan&&<div className="nmPlan">
        <strong>Plan for {node.name}</strong><p>{imageCandidates.length} image tags · {plan.buildCandidates.length} failed-build containers · {plan.protectedContainers} protected containers · retain {plan.keepLatest} revisions.</p>
        <p>Expires {new Date(plan.expiresAt).toLocaleTimeString()}. Sizes are not guaranteed reclaimed bytes.</p>
        {plan.platformWarning&&<p className="nmWarning">{plan.platformWarning}</p>}
        {!!imageCandidates.length&&<div className="nmScroll"><table><tbody>{imageCandidates.map(c=><tr key={c.tag}><td>{c.serviceName}{c.proof&&<small>{c.proof}</small>}</td><td><code>{c.tag}</code></td><td>{c.size}</td></tr>)}</tbody></table></div>}
        {!!plan.buildCandidates.length&&<div className="nmScroll"><table><tbody>{plan.buildCandidates.map(c=><tr key={c.id}><td>{c.name}</td><td>{c.writableSize}</td></tr>)}</tbody></table></div>}
        {plan.pruneBuildCache&&<p>Unused build cache estimate: {plan.buildCache?.Reclaimable??"unknown"}</p>}
        {(imageCandidates.length+plan.buildCandidates.length>0||plan.pruneBuildCache)&&<>
          <label><input type="checkbox" checked={approved} onChange={e=>setApproved(e.target.checked)}/> I reviewed this exact plan and approve removal.</label>
          <button type="button" className="danger" disabled={!approved||!!busy||!storageReady} onClick={()=>void apply()}>Apply confirmed plan</button>
        </>}
      </div>}
      {result&&<div className="nmPlan"><strong>Actual reclaimed: {size(result.reclaimedBytes)}</strong><p>{result.removedTags.length} image tags removed · {result.removedContainers?.length??0} containers removed · {result.failed.length} failures.</p>
        {result.failed.length>0&&<p className="nmWarning">Partial result; inspect again before any retry.</p>}</div>}
    </section>
    <StorageMaintenancePolicy nodeId={node.id}/>
    <HostMaintenancePanel nodeId={node.id} enabled={ready&&node.agentCapabilities.includes("nodeHostMaintenance")}/>
    {history&&<section><h4>Cleanup history</h4>{history.length? <div className="nmScroll"><table><thead><tr><th>Date</th><th>Outcome</th><th>Removed</th><th>Actual reclaimed</th></tr></thead><tbody>{history.map(h=><tr key={h.planId}><td>{new Date(h.createdAt).toLocaleString()}</td><td>{h.status}</td><td>{h.removedTags??"—"} tags / {h.removedContainers??"—"} containers</td><td>{size(h.reclaimedBytes)}</td></tr>)}</tbody></table></div>:<p>No recorded cleanup actions yet.</p>}</section>}
  </div>;
}
export function NodeManagementPanel({nodes}:{nodes:NodeChoice[]}){
  const [selected,setSelected]=useState("");
  const [fleetNode,setFleetNode]=useState<NodeChoice>();
  const node=nodes.find(n=>n.id===selected)??(fleetNode?.id===selected?fleetNode:undefined)??nodes.find(n=>n.status==="ONLINE"&&n.lifecycleStatus==="ACTIVE")??nodes[0];
  const choices=fleetNode&&!nodes.some(n=>n.id===fleetNode.id)?[...nodes,fleetNode]:nodes;
  return <section className="cPanel nmFleet"><div className="cPanelTitle"><div><h2>Infrastructure management</h2></div></div>
    <InfrastructureAlertInbox/>
    <FleetOverview onSelect={n=>{setFleetNode(n);setSelected(n.id);}}/>
    {node&&<><label>Server <select value={node.id} onChange={e=>setSelected(e.target.value)}>{choices.map(n=><option key={n.id} value={n.id}>{n.name} · {n.status}</option>)}</select></label>
    <NodeManager key={node.id} node={node}/></>}
  </section>;
}
