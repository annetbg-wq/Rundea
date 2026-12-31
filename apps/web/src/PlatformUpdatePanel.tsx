import React, { useEffect, useState } from "react";

type PlatformStatus = {
  host: {
    currentSha: string | null;
    availableSha: string | null;
    checkedAt: string | null;
    lastSeenAt: string | null;
    workerOnline: boolean;
    fresh: boolean;
    checkError: string | null;
  };
  latest: null | {
    id: string;
    previousSha: string;
    targetSha: string;
    status: string;
    phase: string;
    error: string | null;
  };
};

const phases: Record<string, string> = {
  QUEUED: "Waiting for the platform to be idle",
  PREPARING: "Verifying release, pulling images and backing up data",
  SWITCHING: "Updating API and Web",
  VERIFYING: "Checking readiness and public HTTPS",
  ROLLBACK: "Restoring the previous platform revision",
  DONE: "Completed",
};

async function queryPlatform(init?: RequestInit): Promise<PlatformStatus> {
  const response = await fetch("/api/v0/platform/update", { cache: "no-store", ...init });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body?.error || `HTTP ${response.status}`);
  }
  return response.json();
}

export function PlatformUpdatePanel() {
  const [data, setData] = useState<PlatformStatus | null>(null);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [connectionLost, setConnectionLost] = useState(false);
  const [accepted, setAccepted] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const status = await queryPlatform();
        if (!cancelled) {
          setData(status);
          setConnectionLost(false);
          if (status.latest?.id) setAccepted(old => old === status.latest?.id ? null : old);
        }
      } catch {
        if (!cancelled) setConnectionLost(true);
      } finally {
        if (!cancelled) timer = setTimeout(poll, 5000);
      }
    }
    void poll();
    return () => { cancelled = true; clearTimeout(timer); };
  }, []);

  const host = data?.host;
  const job = data?.latest;
  const active = job?.status === "QUEUED" || job?.status === "RUNNING" || job?.status === "RECOVERY_REQUIRED";
  const ready = host?.workerOnline && host.fresh && !host.checkError && host.currentSha && host.availableSha &&
    host.currentSha !== host.availableSha && !active && !accepted && !connectionLost;
  async function update() {
    if (!ready || !host?.currentSha || !host.availableSha) return;
    if (!window.confirm(`Update Rundea API and Web to ${host.availableSha.slice(0, 12)}? The control plane may briefly be unavailable. Running service containers are not restarted.`)) return;
    setSubmitting(true);
    setError("");
    try {
      const response = await fetch("/api/v0/platform/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ currentSha: host.currentSha, targetSha: host.availableSha }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
      setAccepted(result.id);
      setData(old => old ? { ...old, latest: {
        id: result.id, previousSha: host.currentSha!, targetSha: host.availableSha!,
        status: "QUEUED", phase: "QUEUED", error: null,
      } } : old);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setSubmitting(false); }
  }

  return <section className="cPanel cPlatformUpdate">
    <div className="cPanelTitle">
      <div><h2>Platform updates</h2><p>Update Rundea API and Web independently of project deployments.</p></div>
      <button type="button" disabled={!ready || submitting} onClick={() => void update()}>Update Platform</button>
    </div>
    {connectionLost && <p role="status">{active || accepted ? "Control Plane is reconnecting. The host updater continues independently." : "Platform status is temporarily unavailable. Retrying…"}</p>}
    {!host && !connectionLost && <p role="status">Checking platform…</p>}
    {host && <div className="cMetricGrid">
      <div><small>Installed revision</small><strong title={host.currentSha ?? undefined}>{host.currentSha?.slice(0, 12) ?? "—"}</strong></div>
      <div><small>Available verified revision</small><strong title={host.availableSha ?? undefined}>{host.availableSha?.slice(0, 12) ?? "—"}</strong></div>
      <div><small>Host updater</small><strong>{host.workerOnline ? "Online" : "Not connected"}</strong></div>
      <div><small>Last release check</small><strong style={{ fontSize: 14 }}>{host.checkedAt ? new Date(host.checkedAt).toLocaleString() : "—"}</strong></div>
    </div>}
    {host && !host.workerOnline && !active && <p>Install the self-hosted platform updater once on the Control Plane host using the documented installer. Updates are disabled until its heartbeat is received.</p>}
    {host?.checkError && <p role="alert">{host.checkError}</p>}
    {host?.workerOnline && host.fresh && !host.checkError && !host.availableSha && !active && <p>No newer verified forward release is available.</p>}
    {job && <div className="cPlatformJob" aria-live="polite">
      <strong>{job.status.replaceAll("_", " ")}</strong>
      <p>{phases[job.phase] ?? job.phase} · {job.previousSha.slice(0, 12)} → {job.targetSha.slice(0, 12)}</p>
      {job.error && <p role="alert">{job.error}</p>}
      {job.status === "SUCCEEDED" && <button type="button" className="ghost" onClick={() => location.reload()}>Reload Rundea</button>}
    </div>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
