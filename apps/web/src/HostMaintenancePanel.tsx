import React,{useState} from "react";
type Kind="START_SERVICE"|"STOP_SERVICE"|"RESTART_SERVICE"|"VACUUM_JOURNAL"|"CLEAN_APT_CACHE"|"REFRESH_APT_INDEX"|"UPDATE_OS"|"REBOOT"|"SYNC_PLATFORM_UPDATER";
const actions:{kind:Kind;label:string}[]=[
 {kind:"VACUUM_JOURNAL",label:"Remove old archived journal logs"},{kind:"CLEAN_APT_CACHE",label:"Clean unused APT download cache"},
 {kind:"REFRESH_APT_INDEX",label:"Refresh APT package index"},{kind:"UPDATE_OS",label:"Upgrade installed OS packages (drained node only)"},
 {kind:"REBOOT",label:"Reboot (drained node only)"},{kind:"SYNC_PLATFORM_UPDATER",label:"Sync verified Platform Updater"},
 {kind:"START_SERVICE",label:"Start authorized system service"},{kind:"STOP_SERVICE",label:"Stop authorized system service"},{kind:"RESTART_SERVICE",label:"Restart authorized system service"},
];
type Preview={id:string;nodeId:string;expiresAt:string;preview:{summary:string;packages:{name:string;version:string}[];requiresDrained:boolean;runningContainers:number}};
type History={id:string;kind:string;status:string;summary:string;createdAt:string;error?:string;acknowledgedAt?:string};
export function HostMaintenancePanel({nodeId,enabled}:{nodeId:string;enabled:boolean}){
 const [kind,setKind]=useState<Kind>("VACUUM_JOURNAL");const [unit,setUnit]=useState("");const [days,setDays]=useState(30);
 const [plan,setPlan]=useState<Preview>();const [confirmed,setConfirmed]=useState(false);const [busy,setBusy]=useState(false);const [error,setError]=useState("");
 const [history,setHistory]=useState<History[]>();const [ack,setAck]=useState("");
 function invalidate(){setPlan(undefined);setConfirmed(false);}
 async function request<T>(path:string,body?:unknown){
  const r=await fetch(`/api/v0/nodes/${nodeId}/host-maintenance/${path}`,{cache:"no-store",...(body===undefined?{}:{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)})});
  const payload=await r.json();if(!r.ok)throw new Error(payload?.error??"Host action failed");return payload as T;
 }
 async function run(work:()=>Promise<void>){setBusy(true);setError("");try{await work();}catch(e){setError(e instanceof Error?e.message:"Host action failed");}finally{setBusy(false);}}
 async function readHistory(){setHistory((await request<{actions:History[]}>("history")).actions);}
 return <section><h4>Host maintenance</h4><p>Manage only verified actions. OS upgrades and reboot require drained workloads. External system services must be explicitly allowed in the Agent's root-owned environment.</p>
  <div className="nmButtons"><label>Operation <select value={kind} onChange={e=>{setKind(e.target.value as Kind);invalidate();}}>{actions.map(a=><option key={a.kind} value={a.kind}>{a.label}</option>)}</select></label></div>
  {kind.endsWith("_SERVICE")&&<label>Exact systemd unit <input value={unit} placeholder="example.service" onChange={e=>{setUnit(e.target.value);invalidate();}}/></label>}
  {kind==="VACUUM_JOURNAL"&&<label>Keep logs for <select value={days} onChange={e=>{setDays(Number(e.target.value));invalidate();}}><option value={14}>14 days</option><option value={30}>30 days</option></select></label>}
  {!enabled&&<p className="nmWarning">Preview requires an active Agent with nodeHostMaintenance.</p>}
  <div className="nmButtons"><button disabled={!enabled||busy||(kind.endsWith("_SERVICE")&&!unit)} onClick={()=>void run(async()=>{invalidate();setPlan(await request<Preview>("plan",{kind,...(kind.endsWith("_SERVICE")?{unit}:{}),...(kind==="VACUUM_JOURNAL"?{days}:{})}));})}>Preview host action</button>
   <button disabled={busy} onClick={()=>void run(readHistory)}>Read host action history</button></div>
  {error&&<p role="alert" className="nmWarning">{error}</p>}
  {plan&&<div className="nmPlan"><strong>{plan.preview.summary}</strong><p>Expires {new Date(plan.expiresAt).toLocaleTimeString()}. This is a single node-bound plan.</p>
   {plan.preview.packages.length>0&&<div className="nmScroll"><table><thead><tr><th>Package</th><th>Exact version</th></tr></thead><tbody>{plan.preview.packages.map(p=><tr key={p.name}><td>{p.name}</td><td>{p.version}</td></tr>)}</tbody></table></div>}
   <label><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/> I authorize this exact host operation and understand it may interrupt services.</label>
   <button disabled={busy||!enabled||!confirmed||Date.parse(plan.expiresAt)<=Date.now()} onClick={()=>void run(async()=>{const id=plan.id;invalidate();await request("apply",{id,confirmation:"APPLY_HOST_MAINTENANCE"});await readHistory();})}>Apply confirmed host action</button></div>}
  {history&&<div className="nmScroll"><table><thead><tr><th>Operation</th><th>Outcome</th><th>Date</th><th>Action</th></tr></thead><tbody>{history.map(h=><tr key={h.id}><td>{h.summary}</td><td>{h.status}{h.acknowledgedAt&&" (acknowledged)"}{h.error&&<small>{h.error}</small>}</td><td>{new Date(h.createdAt).toLocaleString()}</td>
    <td>{h.status==="UNKNOWN"&&!h.acknowledgedAt&&<><label><input type="checkbox" checked={ack===h.id} onChange={e=>setAck(e.target.checked?h.id:"")}/> Verified host is safe</label><button disabled={busy||ack!==h.id} onClick={()=>void run(async()=>{await request("acknowledge",{id:h.id,confirmation:"ACKNOWLEDGE_UNKNOWN_HOST_ACTION"});setAck("");await readHistory();})}>Release maintenance hold</button></>}</td></tr>)}</tbody></table></div>}
 </section>;
}
