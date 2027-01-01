import React,{useEffect,useState} from "react";

export type FleetNode={id:string;name:string;status:string;lifecycleStatus:string;agentCapabilities:string[];agentVersion:string|null;workspaceName:string|null;
  disk:{totalBytes:number|null;availableBytes:number|null;freePercent:number|null;sampledAt:string|null;fresh:boolean;growthBytes:number|null};
  memory:{totalBytes:number|null;availableBytes:number|null;freePercent:number|null;fresh:boolean};
  cpu:{count:number|null;loadOne:number|null;fresh:boolean};alerts:string[];
  policy:Policy};
type Policy={mode:"DISABLED"|"PREVIEW"|"AUTOMATIC";intervalHours:number;minFreePercent:number;pruneBuildCache:boolean;running:boolean;
  lastState:string|null;lastAttemptAt:string|null;lastCandidateCount:number|null;lastReclaimedBytes:number|null};
type FleetPage={nodes:FleetNode[];nextCursor:string|null};
function gb(n:number|null){return n==null?"—":(n/1e9).toFixed(2)+" GB";}
async function request<T>(path:string,body?:unknown){
  const r=await fetch("/api/v0"+path,{cache:"no-store",...(body===undefined?{}:{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)})});
  const data=await r.json();if(!r.ok)throw new Error(data?.error??"Request failed");return data as T;
}
export function FleetOverview({onSelect}:{onSelect:(node:FleetNode)=>void}){
  const [page,setPage]=useState<FleetPage>();const [cursor,setCursor]=useState<string|null>(null);
  const [trail,setTrail]=useState<(string|null)[]>([]);const [error,setError]=useState("");
  useEffect(()=>{
    let active=true,inFlight=false;
    async function read(){
      if(inFlight)return;inFlight=true;
      try{const value=await request<FleetPage>("/infrastructure/fleet"+(cursor?"?cursor="+encodeURIComponent(cursor):""));
        if(active){setPage(value);setError("");}}
      catch(e){if(active)setError(e instanceof Error?e.message:"Fleet unavailable");}
      finally{inFlight=false;}
    }
    setPage(undefined);void read();const timer=setInterval(()=>void read(),60_000);
    return()=>{active=false;clearInterval(timer);};
  },[cursor]);
  return <section className="nmPanel"><header><div><h3>All connected servers</h3><p>Lightweight Agent-filesystem and host resource telemetry, refreshed each minute. Full host audit shows all persistent filesystems. Missing or stale metrics are not treated as healthy.</p></div></header>
    {error&&<p role="alert" className="nmWarning">{error}</p>}
    {!page&&!error&&<p role="status">Loading fleet…</p>}
    {page&&<><div className="nmScroll"><table><thead><tr><th>Server / workspace</th><th>State</th><th>Agent disk free</th><th>RAM free</th><th>CPU / load</th><th>Alerts</th><th>Maintenance</th><th></th></tr></thead>
      <tbody>{page.nodes.map(n=><tr key={n.id}><td><strong>{n.name}</strong><small>{n.workspaceName??"Unassigned"} · Agent {n.agentVersion??"unknown"}</small></td>
        <td>{n.status} / {n.lifecycleStatus}</td><td>{gb(n.disk.availableBytes)} / {gb(n.disk.totalBytes)}{!n.disk.fresh&&<small>Stale / unavailable</small>}</td>
        <td>{n.memory.fresh?gb(n.memory.availableBytes)+" / "+gb(n.memory.totalBytes):"Unavailable"}</td>
        <td>{n.cpu.fresh?`${n.cpu.count??"—"} cores / ${n.cpu.loadOne?.toFixed(2)??"—"}`:"Unavailable"}</td>
        <td>{n.alerts.length?n.alerts.map(a=><small className="nmWarning" key={a}>{a.replace(/_/g," ")}</small>):"None"}</td>
        <td>{n.policy.mode}<small>{n.policy.lastState??"Not run"}</small></td><td><button onClick={()=>onSelect(n)}>Inspect</button></td></tr>)}</tbody></table></div>
      {!page.nodes.length&&<p>No connected servers.</p>}
      <div className="nmButtons"><button disabled={!trail.length} onClick={()=>{setCursor(trail[trail.length-1]??null);setTrail(t=>t.slice(0,-1));}}>Previous</button>
        <button disabled={!page.nextCursor} onClick={()=>{setTrail(t=>[...t,cursor]);setCursor(page.nextCursor);}}>Next</button></div></>}
  </section>;
}
export function StorageMaintenancePolicy({nodeId}:{nodeId:string}){
  const [policy,setPolicy]=useState<Policy>();const [error,setError]=useState("");const [busy,setBusy]=useState(false);
  const [confirmed,setConfirmed]=useState(false);const [mode,setMode]=useState<Policy["mode"]>("DISABLED");
  const [hours,setHours]=useState(24);const [threshold,setThreshold]=useState(20);const [cache,setCache]=useState(false);
  function assign(p:Policy){setPolicy(p);setMode(p.mode);setHours(p.intervalHours);setThreshold(p.minFreePercent);setCache(p.pruneBuildCache);setConfirmed(false);}
  async function read(){setBusy(true);setError("");try{assign(await request<Policy>(`/nodes/${nodeId}/storage/policy`));}catch(e){setError(e instanceof Error?e.message:"Policy unavailable");}finally{setBusy(false);}}
  async function save(){setBusy(true);setError("");try{assign(await request<Policy>(`/nodes/${nodeId}/storage/policy`,{mode,intervalHours:hours,minFreePercent:threshold,pruneBuildCache:cache,...(mode==="AUTOMATIC"&&confirmed?{confirmation:"ENABLE_AUTOMATIC_STORAGE_MAINTENANCE"}:{})}));}catch(e){setError(e instanceof Error?e.message:"Policy failed");}finally{setBusy(false);}}
  return <section><h4>Scheduled storage maintenance</h4><p>Default: disabled. Preview discovers candidates only. Automatic uses verified, bounded cleanup with rollback protection and stops after a partial or uncertain outcome.</p>
    <button disabled={busy} onClick={()=>void read()}>{policy?"Refresh policy":"Read policy"}</button>
    {error&&<p className="nmWarning" role="alert">{error}</p>}
    {policy&&<div className="nmPlan">
      <p>Last result: {policy.lastState??"Not run"} · {policy.lastAttemptAt?new Date(policy.lastAttemptAt).toLocaleString():"—"} · {policy.lastCandidateCount??"—"} candidates · {gb(policy.lastReclaimedBytes)} reclaimed.</p>
      {policy.running&&<p className="nmWarning">An operation is running. Refresh when finished.</p>}
      <label>Mode <select value={mode} onChange={e=>{setMode(e.target.value as Policy["mode"]);setConfirmed(false);}}><option value="DISABLED">Disabled</option><option value="PREVIEW">Preview only</option><option value="AUTOMATIC">Automatic cleanup</option></select></label>
      <div className="nmButtons"><label>Interval (hours) <input type="number" min="1" max="168" value={hours} onChange={e=>setHours(Number(e.target.value))}/></label>
      <label>Low disk trigger (% free) <input type="number" min="5" max="50" value={threshold} onChange={e=>setThreshold(Number(e.target.value))}/></label></div>
      <label><input type="checkbox" checked={cache} onChange={e=>{setCache(e.target.checked);setConfirmed(false);}}/> Include unused build cache</label>
      {mode==="AUTOMATIC"&&<label><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/> Authorize recurring safe deletions on this server</label>}
      <button disabled={busy||policy.running||!Number.isInteger(hours)||hours<1||hours>168||!Number.isInteger(threshold)||threshold<5||threshold>50||(mode==="AUTOMATIC"&&!confirmed)} onClick={()=>void save()}>Save maintenance policy</button>
    </div>}
  </section>;
}
