import React,{useEffect,useState} from "react";
type Alert={id:string;nodeId:string;nodeName:string;workspaceName:string|null;code:string;severity:string;openedAt:string;lastSeenAt:string;acknowledgedAt:string|null;resolvedAt:string|null};
type Feed={alerts:Alert[];unread:number;nextCursor:string|null};
const title=(code:string)=>code.toLowerCase().replace(/_/g," ").replace(/^./,v=>v.toUpperCase());
async function call<T>(path:string,body?:unknown){
 const r=await fetch("/api/v0/infrastructure/alerts"+path,{cache:"no-store",...(body===undefined?{}:{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)})});
 const data=await r.json();if(!r.ok)throw new Error(data?.error??"Alert feed unavailable");return data as T;
}
export function InfrastructureAlertInbox(){
 const [feed,setFeed]=useState<Feed>();const [activeOnly,setActiveOnly]=useState(true);const [cursor,setCursor]=useState<string|null>(null);
 const [trail,setTrail]=useState<(string|null)[]>([]);const [error,setError]=useState("");const [refresh,setRefresh]=useState(0);const [busy,setBusy]=useState("");
 useEffect(()=>{
  let active=true,loading=false;
  async function read(){if(loading)return;loading=true;try{
   const query=new URLSearchParams({activeOnly:String(activeOnly)});if(cursor)query.set("cursor",cursor);
   const f=await call<Feed>("?"+query.toString());if(active){setFeed(f);setError("");}
  }catch(e){if(active)setError(e instanceof Error?e.message:"Alert feed unavailable");}finally{loading=false;}}
  void read();const t=setInterval(()=>void read(),60_000);return()=>{active=false;clearInterval(t);};
 },[activeOnly,cursor,refresh]);
 async function ack(id:string){setBusy(id);setError("");try{await call("/"+encodeURIComponent(id)+"/acknowledge",{});setRefresh(v=>v+1);}catch(e){setError(e instanceof Error?e.message:"Could not acknowledge alert");}finally{setBusy("");}}
 return <section className="nmPanel"><header><div><h3>Infrastructure notifications {feed&&feed.unread>0&&<span className="nmWarning">({feed.unread} unread)</span>}</h3><p>Persistent warnings and critical issues. Acknowledging a notification does not resolve the issue.</p></div></header>
  <label><input type="checkbox" checked={activeOnly} onChange={e=>{setActiveOnly(e.target.checked);setCursor(null);setTrail([]);}}/> Active issues only</label>
  {error&&<p role="alert" className="nmWarning">{error}</p>}
  {!feed&&!error&&<p role="status">Loading notifications…</p>}
  {feed&&<>{feed.alerts.length?<div className="nmScroll"><table><thead><tr><th>Issue</th><th>Server</th><th>Opened</th><th>Status</th><th></th></tr></thead>
   <tbody>{feed.alerts.map(a=><tr key={a.id}><td><strong className={a.severity==="CRITICAL"?"nmWarning":undefined}>{title(a.code)}</strong><small>{a.severity}</small></td>
    <td>{a.nodeName}<small>{a.workspaceName??"Unassigned"}</small></td><td>{new Date(a.openedAt).toLocaleString()}</td>
    <td>{a.resolvedAt?"Resolved":"Active"}{a.acknowledgedAt&&" · Read"}</td><td>{!a.acknowledgedAt&&<button disabled={!!busy} onClick={()=>void ack(a.id)}>Mark read</button>}</td></tr>)}</tbody></table></div>:<p>No notifications in this view.</p>}
   <div className="nmButtons"><button disabled={!trail.length} onClick={()=>{setCursor(trail[trail.length-1]??null);setTrail(t=>t.slice(0,-1));}}>Previous</button>
   <button disabled={!feed.nextCursor} onClick={()=>{setTrail(t=>[...t,cursor]);setCursor(feed.nextCursor);}}>Next</button></div></>}
 </section>;
}
