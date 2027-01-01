import { spawn, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activateNodeCredential } from "./node-credential.mjs";

const api = process.env.RUNDEA_ACCEPTANCE_API_URL ?? "http://127.0.0.1:4000";
const controlToken = process.env.RUNDEA_CONTROL_TOKEN;
const agentBinary = process.env.RUNDEA_AGENT_BINARY;
const githubWebhookSecret = process.env.RUNDEA_GITHUB_WEBHOOK_SECRET;
const fixtureRepository = "https://github.com/render-examples/express-hello-world.git";
const fixtureRef = process.env.RUNDEA_ACCEPTANCE_FIXTURE_REF ?? "main";
const expectedFixtureSha = process.env.RUNDEA_ACCEPTANCE_FIXTURE_SHA ?? "039c34770852fb07cef7f9f0f8534c5de408b207";
const hostPort = Number(process.env.RUNDEA_ACCEPTANCE_HOST_PORT ?? "18081");
const terminal = new Set(["READY", "FAILED", "CANCELLED", "ROLLED_BACK"]);
const imageIdPattern = /^sha256:[0-9a-f]{64}$/;
const markerHeader = "x-rundea-deployment";

if (!controlToken) throw new Error("RUNDEA_CONTROL_TOKEN is required");
if (!agentBinary) throw new Error("RUNDEA_AGENT_BINARY is required");
if (!githubWebhookSecret) throw new Error("RUNDEA_GITHUB_WEBHOOK_SECRET is required");
if (!Number.isInteger(hostPort) || hostPort < 1024 || hostPort > 65535) throw new Error("invalid acceptance host port");

const headers = { authorization: `Bearer ${controlToken}` };
const jsonHeaders = { ...headers, "content-type": "application/json" };
const serviceName = `acceptance-${Date.now().toString(36)}`;
const containerBase = `rundea-${serviceName}`;
const workDir = await mkdtemp(join(tmpdir(), "rundea-acceptance-"));
let agent;
const deploymentIds = [];
const canonicalContainers = [];

class FatalPollError extends Error {}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function rawRequest(path, init = {}) {
  const response = await fetch(`${api}${path}`, init);
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { response, body, text };
}

async function request(path, init = {}) {
  const { response, body } = await rawRequest(path, init);
  if (!response.ok) throw new Error(`${init.method ?? "GET"} ${path} -> ${response.status}: ${typeof body === "string" ? body : JSON.stringify(body)}`);
  return body;
}

async function poll(label, fn, timeoutMs = 180_000, intervalMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value?.done) return value.value;
      last = value?.last ?? last;
    } catch (error) {
      if (error instanceof FatalPollError) throw error;
      last = error instanceof Error ? error.message : String(error);
    }
    await sleep(intervalMs);
  }
  throw new Error(`${label} timed out${last ? `; last=${typeof last === "string" ? last : JSON.stringify(last)}` : ""}`);
}

async function deployments() {
  return await request("/v0/deployments", { headers });
}

async function deployment(id) {
  return (await deployments()).find((item) => item.id === id);
}

async function deploymentEvents(id) {
  return await request(`/v0/deployments/${id}/events`, { headers });
}

function conciseEvents(events) {
  return events.slice(-12).map((event) => ({
    kind: event.kind,
    status: event.status,
    stream: event.stream,
    message: typeof event.message === "string" ? event.message.slice(0, 1200) : event.message,
  }));
}

async function waitDeployment(id, label) {
  return await poll(label, async () => {
    const row = await deployment(id);
    if (!row) return { last: "deployment not visible yet" };
    if (row.status === "READY") return { done: true, value: row };
    if (terminal.has(row.status)) {
      let diagnostics = [];
      try {
        diagnostics = conciseEvents(await deploymentEvents(id));
      } catch (error) {
        diagnostics = [{ kind: "DIAGNOSTIC", message: error instanceof Error ? error.message : String(error) }];
      }
      throw new FatalPollError(`${label} reached ${row.status}; events=${JSON.stringify(diagnostics)}`);
    }
    return { last: row.status };
  }, 240_000, 1500);
}

async function createBrokeredDeployment() {
  const body = await request("/v0/deployments", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      serviceName,
      nodeId,
      sourceRepository: fixtureRepository,
      sourceRef: expectedFixtureSha,
      sourceDelivery: "BROKER",
      containerPort: 3001,
      hostPort,
      healthcheckPath: "/",
    }),
  });
  if (body.sourceDelivery !== "BROKER") throw new Error(`brokered deployment was not accepted as BROKER: ${JSON.stringify(body)}`);
  deploymentIds.push(body.id);
  return body.id;
}

async function configureAutodeploy() {
  const body = await request(`/v0/services/${serviceName}/autodeploy`, {
    method: "PUT",
    headers: jsonHeaders,
    body: JSON.stringify({
      nodeId,
      repository: fixtureRepository,
      branch: "main",
      containerPort: 3001,
      hostPort,
      healthcheckPath: "/",
      enabled: true,
    }),
  });
  if (body.autodeploy?.repository_full_name !== "render-examples/express-hello-world" || body.autodeploy?.source_branch !== "main") {
    throw new Error(`unexpected autodeploy configuration: ${JSON.stringify(body)}`);
  }
}

async function signedPush(deliveryId) {
  const rawBody = JSON.stringify({
    ref: "refs/heads/main",
    after: expectedFixtureSha,
    deleted: false,
    repository: { full_name: "render-examples/express-hello-world" },
  });
  const signature = `sha256=${createHmac("sha256", githubWebhookSecret).update(rawBody).digest("hex")}`;
  const response = await fetch(`${api}/v0/github/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "push",
      "x-github-delivery": deliveryId,
      "x-hub-signature-256": signature,
    },
    body: rawBody,
  });
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!response.ok) throw new Error(`GitHub webhook -> ${response.status}: ${typeof body === "string" ? body : JSON.stringify(body)}`);
  return body;
}

async function createDeploymentFromPush() {
  await configureAutodeploy();
  const deliveryId = `acceptance-${Date.now().toString(36)}-${process.pid}`;
  const first = await signedPush(deliveryId);
  if (first.status !== "TRIGGERED" || first.deployments?.length !== 1 || first.deployments[0]?.serviceName !== serviceName) {
    throw new Error(`signed push did not trigger exactly one service deployment: ${JSON.stringify(first)}`);
  }
  const deploymentId = first.deployments[0].deploymentId;
  deploymentIds.push(deploymentId);

  const duplicate = await signedPush(deliveryId);
  if (duplicate.duplicate !== true || duplicate.status !== "TRIGGERED" || duplicate.deploymentCount !== 1) {
    throw new Error(`duplicate GitHub delivery was not idempotent: ${JSON.stringify(duplicate)}`);
  }

  const replayDeliveryId = `${deliveryId}-replay`;
  const replay = await signedPush(replayDeliveryId);
  if (replay.duplicate !== true || replay.status !== "TRIGGERED" || replay.deploymentCount !== 1 || replay.originalDeliveryId !== deliveryId) {
    throw new Error(`replayed signed GitHub body created a new event: ${JSON.stringify(replay)}`);
  }

  const deliveries = await request("/v0/github/deliveries", { headers });
  const recorded = deliveries.deliveries?.find((item) => item.delivery_id === deliveryId);
  if (!recorded || recorded.status !== "TRIGGERED" || Number(recorded.deployment_count) !== 1) {
    throw new Error(`GitHub delivery observability mismatch: ${JSON.stringify(recorded)}`);
  }
  if (!recorded.deployments?.some((item) => item.serviceName === serviceName && item.deploymentId === deploymentId)) {
    throw new Error(`GitHub delivery is not linked to triggered deployment: ${JSON.stringify(recorded)}`);
  }
  if (deliveries.deliveries?.some((item) => item.delivery_id === replayDeliveryId)) {
    throw new Error("replayed signed GitHub body should not create a second delivery record");
  }
  return deploymentId;
}

function assertArtifact(row, label) {
  if (row.source_commit_sha !== expectedFixtureSha) throw new Error(`${label} resolved unexpected source SHA ${row.source_commit_sha}; expected ${expectedFixtureSha}`);
  if (!imageIdPattern.test(row.image_id ?? "")) throw new Error(`${label} has invalid image identity ${row.image_id}`);
  if (!row.environment_snapshot_at) throw new Error(`${label} has no immutable environment snapshot`);
  if (row.healthcheck_path !== "/") throw new Error(`${label} resolved unexpected healthcheck ${row.healthcheck_path}`);
}

async function readService(port) {
  const response = await fetch(`http://127.0.0.1:${port}/`);
  const body = await response.text();
  return { status: response.status, ok: response.ok, body, marker: response.headers.get(markerHeader) };
}

async function readStableService() {
  return readService(hostPort);
}

async function assertService(label, expectedDeploymentId) {
  const result = await readStableService();
  if (!result.ok || !result.body.includes("Hello from Render!") || (expectedDeploymentId && result.marker !== expectedDeploymentId)) {
    throw new Error(`${label} service check failed: status=${result.status} marker=${result.marker} body=${result.body.slice(0, 160)}`);
  }
}

function startTrafficProbe() {
  let running = true;
  const failures = [];
  const markers = new Set();
  let requests = 0;
  const promise = (async () => {
    while (running) {
      try {
        const result = await readStableService();
        requests += 1;
        if (!result.ok || !result.body.includes("Hello from Render!") || !result.marker) {
          failures.push({ status: result.status, marker: result.marker, body: result.body.slice(0, 100) });
        } else {
          markers.add(result.marker);
        }
      } catch (error) {
        failures.push({ error: error instanceof Error ? error.message : String(error) });
      }
      await sleep(40);
    }
  })();
  return {
    async stop() {
      running = false;
      await promise;
      return { requests, failures, markers };
    },
  };
}

function assertTrafficProbe(label, result, expectedMarkers) {
  if (result.requests < 10) throw new Error(`${label} did not issue enough continuous requests: ${result.requests}`);
  if (result.failures.length > 0) throw new Error(`${label} observed request failures: ${JSON.stringify(result.failures.slice(0, 10))}`);
  for (const marker of expectedMarkers) {
    if (!result.markers.has(marker)) throw new Error(`${label} never observed deployment marker ${marker}; saw ${JSON.stringify([...result.markers])}`);
  }
}

async function assertBrokeredSource(id) {
  const row = await deployment(id);
  if (row?.source_delivery !== "BROKER") throw new Error(`deployment ${id} did not persist BROKER source delivery`);
  const events = await deploymentEvents(id);
  if (!events.some((event) => event.kind === "LOG" && event.stream === "system" && event.message?.includes("source delivered through Rundea broker"))) {
    throw new Error("brokered deployment did not prove Agent bundle delivery path");
  }
}

async function restart(deploymentId) {
  const action = await request(`/v0/deployments/${deploymentId}/restart`, { method: "POST", headers });
  return await poll("restart action", async () => {
    const body = await request("/v0/runtime-actions", { headers });
    const row = body.actions.find((item) => item.id === action.id);
    if (!row) return { last: "action not visible yet" };
    if (row.status === "SUCCEEDED") return { done: true, value: row };
    if (row.status === "FAILED") throw new FatalPollError(`restart failed: ${row.error ?? "unknown error"}`);
    return { last: row.status };
  }, 120_000, 1000);
}

async function rollback(targetId, label) {
  const created = await request(`/v0/deployments/${targetId}/rollback`, { method: "POST", headers });
  deploymentIds.push(created.id);
  return await waitDeployment(created.id, label);
}

function revisionName(deploymentId) {
  return `${containerBase}-rev-${deploymentId.replaceAll("-", "").toLowerCase().slice(0, 12)}`;
}

function canonicalRevisionName(serviceId, deploymentId) {
  const suffix = serviceId.replaceAll("-", "").toLowerCase().slice(0, 10);
  return `rundea-api-${suffix}-rev-${deploymentId.replaceAll("-", "").toLowerCase().slice(0, 12)}`;
}

async function createCanonicalFixture(workspaceId) {
  const suffix = Date.now().toString(36);
  const project = await request(`/v0/workspaces/${workspaceId}/projects`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ slug: `runtime-${suffix}`, name: "Runtime acceptance" }),
  });
  const service = await request(`/v0/projects/${project.id}/services`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ slug: "api", name: "api" }),
  });
  return { project, service };
}

async function proveCanonicalManagedDeployment(workspaceId, service, ownedNodeId) {
  const foreignWorkspace = await request("/v0/workspaces", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ slug: `foreign-${Date.now().toString(36)}`, name: "Foreign acceptance" }),
  });
  const foreignNode = await request(`/v0/workspaces/${foreignWorkspace.id}/nodes`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ name: "foreign-node" }),
  });
  const wrongNode = await rawRequest(`/v0/services/${service.id}/deployments`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      nodeId: foreignNode.id,
      sourceRepository: fixtureRepository,
      sourceRef: expectedFixtureSha,
      sourceDelivery: "BROKER",
      containerPort: 3001,
      healthcheckPath: "/",
    }),
  });
  if (wrongNode.response.ok || wrongNode.response.status !== 400) {
    throw new Error(`foreign workspace node was not rejected: ${wrongNode.response.status} ${wrongNode.text}`);
  }

  const created = await request(`/v0/services/${service.id}/deployments`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      sourceRepository: fixtureRepository,
      sourceRef: expectedFixtureSha,
      sourceDelivery: "BROKER",
      containerPort: 3001,
      healthcheckPath: "/",
    }),
  });
  if (created.nodeId !== ownedNodeId) throw new Error(`Rundea selected node ${created.nodeId}; expected workspace node ${ownedNodeId}`);
  if (Object.hasOwn(created, "hostPort") || Object.hasOwn(created, "host_port")) throw new Error("canonical deployment response leaked infrastructure host port");

  const ready = await waitDeployment(created.id, "canonical managed-port deployment");
  assertArtifact(ready, "canonical managed-port deployment");
  if (!Number.isInteger(ready.host_port) || ready.host_port < 18000 || ready.host_port > 29999) {
    throw new Error(`Rundea did not allocate a managed host port: ${ready.host_port}`);
  }
  if (ready.host_port === hostPort) throw new Error("managed host port collided with legacy acceptance port");
  const live = await readService(ready.host_port);
  if (!live.ok || !live.body.includes("Hello from Render!") || live.marker !== created.id) {
    throw new Error(`canonical managed port is not serving deployment: ${JSON.stringify(live)}`);
  }
  canonicalContainers.push(canonicalRevisionName(service.id, created.id));
  return { deploymentId: created.id, hostPort: ready.host_port, foreignNodeId: foreignNode.id };
}

let nodeId;
try {
  const health = await fetch(`${api}/health`);
  if (!health.ok) throw new Error(`control plane health returned ${health.status}`);

  const suffix = Date.now().toString(36);
  const workspace = await request("/v0/workspaces", {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ slug: `runtime-${suffix}`, name: "Runtime node workspace" }),
  });
  const canonical = await createCanonicalFixture(workspace.id);
  const node = await request(`/v0/workspaces/${workspace.id}/nodes`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({ name: `acceptance-${process.pid}` }),
  });
  nodeId = node.id;
  const nodeToken = await activateNodeCredential(api, node.id, node.token);

  agent = spawn(agentBinary, [], {
    stdio: ["ignore", "inherit", "inherit"],
    env: {
      ...process.env,
      RUNDEA_CONTROL_PLANE_URL: api,
      RUNDEA_NODE_ID: node.id,
      RUNDEA_NODE_TOKEN: nodeToken,
      RUNDEA_WORK_DIR: workDir,
    },
  });

  await poll("workspace Agent online", async () => {
    if (agent.exitCode !== null) throw new FatalPollError(`Agent exited before becoming ONLINE with code ${agent.exitCode}`);
    const body = await request(`/v0/workspaces/${workspace.id}/nodes`, { headers });
    const row = body.nodes.find((item) => item.id === node.id);
    return row?.status === "ONLINE" ? { done: true, value: row } : { last: row?.status ?? "missing" };
  }, 45_000, 500);

  const managed = await proveCanonicalManagedDeployment(workspace.id, canonical.service, nodeId);

  const firstId = await createDeploymentFromPush();
  const first = await waitDeployment(firstId, "GitHub push deployment");
  assertArtifact(first, "GitHub push deployment");
  await assertService("GitHub push deployment", firstId);

  await restart(firstId);
  await assertService("restart", firstId);

  const deployTraffic = startTrafficProbe();
  await sleep(400);
  const secondId = await createBrokeredDeployment();
  const second = await waitDeployment(secondId, "brokered source deployment");
  await sleep(500);
  const deployTrafficResult = await deployTraffic.stop();
  assertTrafficProbe("zero-downtime deployment switch", deployTrafficResult, [firstId, secondId]);
  assertArtifact(second, "brokered source deployment");
  await assertBrokeredSource(secondId);
  await assertService("brokered source deployment", secondId);

  const rollbackTraffic = startTrafficProbe();
  await sleep(400);
  const rollbackOne = await rollback(firstId, "rollback to first revision");
  await sleep(500);
  const rollbackTrafficResult = await rollbackTraffic.stop();
  assertTrafficProbe("zero-downtime rollback switch", rollbackTrafficResult, [secondId, rollbackOne.id]);
  assertArtifact(rollbackOne, "rollback to first revision");
  await assertService("rollback to first revision", rollbackOne.id);

  const secondAfterRollback = await deployment(secondId);
  if (secondAfterRollback?.status !== "ROLLED_BACK") throw new Error(`second deployment should be ROLLED_BACK, got ${secondAfterRollback?.status}`);

  const rollbackTwo = await rollback(secondId, "rollback chain to second revision");
  assertArtifact(rollbackTwo, "rollback chain to second revision");
  await assertService("rollback chain", rollbackTwo.id);

  // Create a fifth successful promotion so Agent retention must evict the
  // oldest artifact. Then prove the evicted target is rejected while a retained
  // rollback remains usable after asynchronous GC has actually run.
  const rollbackThree = await rollback(rollbackOne.id, "fifth promotion for retention GC");
  assertArtifact(rollbackThree, "fifth promotion for retention GC");
  await assertService("fifth promotion", rollbackThree.id);

  const retentionPath = join(workDir, "artifact-retention.json");
  const retention = JSON.parse(await readFile(retentionPath, "utf8"));
  const retainedIds = retention.services?.[serviceName] ?? [];
  if (retainedIds.length !== 3) throw new Error(`expected exactly 3 retained artifacts, got ${JSON.stringify(retainedIds)}`);
  if (retainedIds.includes(firstId)) throw new Error(`oldest artifact ${firstId} was not evicted from retention state`);
  if (!retainedIds.includes(rollbackOne.id)) throw new Error(`expected rollback target ${rollbackOne.id} to remain retained`);

  const oldRollback = await rawRequest(`/v0/deployments/${firstId}/rollback`, { method: "POST", headers });
  if (oldRollback.response.status !== 409) {
    throw new Error(`evicted rollback target was not rejected with 409: ${oldRollback.response.status} ${oldRollback.text}`);
  }

  await sleep(70_000);
  const evictedWorkDir = join(workDir, "deployments", firstId.toLowerCase());
  try {
    await access(evictedWorkDir);
    throw new Error(`evicted deployment workdir still exists after GC: ${evictedWorkDir}`);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const evictedImage = spawnSync("docker", ["image", "inspect", `rundea/${firstId.toLowerCase()}:build`], { stdio: "ignore" });
  if (evictedImage.status === 0) throw new Error(`evicted deployment image still exists after GC: ${firstId}`);

  const inventory = await request(`/v0/nodes/${nodeId}/storage`, { headers });
  if (!(inventory.disk?.diskTotalBytes > 0) || !Array.isArray(inventory.images) || !Array.isArray(inventory.containers) ||
      inventory.cleanupInventoryComplete !== true || inventory.extendedCleanupSupported !== true) {
    throw new Error(`node storage inventory is incomplete; warnings=${JSON.stringify(inventory.inventoryWarnings)}`);
  }
  const host = await request(`/v0/nodes/${nodeId}/host-inventory`, { headers });
  if (!Array.isArray(host.filesystems) || !host.filesystems.some(fs=>fs.mount==="/"&&fs.totalBytes>0) ||
      !Number.isInteger(host.cpuCount) || host.cpuCount<1 || !Array.isArray(host.warnings)) {
    throw new Error("host audit did not return root filesystem and resource totals");
  }
  for (const fs of host.filesystems) {
    if (fs.usedBytes+fs.availableBytes+fs.reservedBytes!==fs.totalBytes ||
        fs.buckets.reduce((sum,b)=>sum+b.allocatedBytes,0)!==fs.scannedBytes ||
        fs.unattributedBytes!==Math.max(0,fs.usedBytes-fs.scannedBytes) ||
        fs.overlappingBytes!==Math.max(0,fs.scannedBytes-fs.usedBytes) ||
        typeof fs.complete!=="boolean") throw new Error("host filesystem reconciliation is invalid");
  }
  if (!host.imageInventory || host.imageInventory.allUnique<host.imageInventory.topLevelUnique ||
      host.imageInventory.hiddenUnique!==host.imageInventory.allUnique-host.imageInventory.topLevelUnique) {
    throw new Error("complete Docker image identities not reconciled in host audit");
  }
  await poll("fleet disk and host telemetry",async()=>{
    const fleet=await request("/v0/infrastructure/fleet",{headers});
    const node=fleet.nodes.find(n=>n.id===nodeId);
    return {done:!!(node?.disk.fresh&&node?.disk.totalBytes>0&&node?.memory.fresh&&node?.memory.totalBytes>0&&node?.cpu.count>0),last:node};
  },90_000,1500);
  const unsafeHostPlan=await rawRequest(`/v0/nodes/${nodeId}/host-maintenance/plan`,{method:"POST",headers:jsonHeaders,body:JSON.stringify({kind:"REBOOT"})});
  if(unsafeHostPlan.response.ok)throw new Error("reboot plan admitted on active fixture node");
  const journalPlan=await request(`/v0/nodes/${nodeId}/host-maintenance/plan`,{method:"POST",headers:jsonHeaders,body:JSON.stringify({kind:"VACUUM_JOURNAL",days:30})});
  if(journalPlan.preview.kind!=="VACUUM_JOURNAL"||journalPlan.preview.requiresDrained)throw new Error("bounded journal preview failed");
  const deniedHostApply=await rawRequest(`/v0/nodes/${nodeId}/host-maintenance/apply`,{method:"POST",headers:jsonHeaders,body:JSON.stringify({id:journalPlan.id,confirmation:""})});
  if(deniedHostApply.response.ok)throw new Error("unconfirmed host action accepted");
  const offline=await request("/v0/nodes",{method:"POST",headers:jsonHeaders,body:JSON.stringify({name:"acceptance-offline-notification"})});
  const alert=await poll("durable offline notification",async()=>{
    const feed=await request("/v0/infrastructure/alerts",{headers});
    const value=feed.alerts.find(a=>a.nodeId===offline.id&&a.code==="OFFLINE");
    return {done:!!value,value,last:feed.alerts.length};
  },150_000,1500);
  await request(`/v0/infrastructure/alerts/${alert.id}/acknowledge`,{method:"POST",headers:jsonHeaders,body:"{}"});
  const acknowledged=(await request("/v0/infrastructure/alerts",{headers})).alerts.find(a=>a.id===alert.id);
  if(!acknowledged?.acknowledgedAt||acknowledged.resolvedAt)throw new Error("notification acknowledgment must preserve active issue");
  const defaultPolicy=await request(`/v0/nodes/${nodeId}/storage/policy`,{headers});
  if(defaultPolicy.mode!=="DISABLED")throw new Error("scheduled deletion must be disabled by default");
  const deniedPolicy=await rawRequest(`/v0/nodes/${nodeId}/storage/policy`,{method:"POST",headers:jsonHeaders,body:JSON.stringify({mode:"AUTOMATIC"})});
  if(deniedPolicy.response.ok)throw new Error("automatic policy without confirmation was accepted");
  await request(`/v0/nodes/${nodeId}/storage/policy`,{method:"POST",headers:jsonHeaders,body:JSON.stringify({mode:"PREVIEW"})});
  await poll("scheduled non-destructive storage preview",async()=>{
    const policy=await request(`/v0/nodes/${nodeId}/storage/policy`,{headers});
    return {done:policy.lastState==="PREVIEW"&&!policy.running,last:policy};
  },180_000,1500);
  await request(`/v0/nodes/${nodeId}/storage/policy`,{method:"POST",headers:jsonHeaders,body:JSON.stringify({mode:"DISABLED"})});
  const cleanupPlan = await request(`/v0/nodes/${nodeId}/storage/plan`, {
    method: "POST", headers: jsonHeaders, body: JSON.stringify({ pruneBuildCache: false }),
  });
  if (cleanupPlan.keepLatest !== 3 || !cleanupPlan.planId || !Array.isArray(cleanupPlan.candidates)) {
    throw new Error("storage cleanup dry-run did not return a bounded plan");
  }
  if (cleanupPlan.candidates.some(candidate => retainedIds.some(id => candidate.tag === `rundea/${id}:build`))) {
    throw new Error("storage cleanup plan includes a retained revision");
  }
  // This isolated acceptance node owns only its test artifacts. Applying
  // the preview uses the same finite, node-bound safety gates as production.
  const cleanup = await request(`/v0/nodes/${nodeId}/storage/apply`, {
    method:"POST", headers:jsonHeaders, body:JSON.stringify({planId:cleanupPlan.planId,confirmation:"DELETE_UNUSED_ARTIFACTS"}),
  });
  const history=await request(`/v0/nodes/${nodeId}/storage/history`,{headers});
  const action=history.actions.find(x=>x.planId===cleanup.planId);
  if(!action||!["SUCCEEDED","PARTIAL"].includes(action.status)||action.reclaimedBytes!==cleanup.reclaimedBytes){
    throw new Error("node cleanup durable journal does not match actual result");
  }
  const rollbackFour = await rollback(rollbackOne.id, "retained rollback after GC");
  assertArtifact(rollbackFour, "retained rollback after GC");
  await assertService("retained rollback after GC", rollbackFour.id);

  console.log(JSON.stringify({
    ok: true,
    nodeId,
    workspaceId: workspace.id,
    canonicalServiceId: canonical.service.id,
    managedHostPort: managed.hostPort,
    serviceName,
    fixtureSha: expectedFixtureSha,
    deployments: deploymentIds,
    zeroDowntime: {
      deploymentRequests: deployTrafficResult.requests,
      rollbackRequests: rollbackTrafficResult.requests,
      deploymentMarkers: [...deployTrafficResult.markers],
      rollbackMarkers: [...rollbackTrafficResult.markers],
    },
    verified: [
      "workspace-owned-node",
      "foreign-workspace-node-rejected",
      "automatic-online-node-selection",
      "atomic-managed-host-port",
      "canonical-deploy-without-host-port",
      "canonical-managed-port-live-http",
      "bootstrap-to-permanent-node-credential",
      "agent-online",
      "signed-github-push",
      "github-delivery-idempotency",
      "github-body-replay-protection",
      "github-delivery-observability",
      "exact-source-commit",
      "brokered-source-ticket",
      "brokered-source-extraction",
      "node-auto-build",
      "artifact-identity",
      "stable-runtime-router",
      "zero-downtime-deploy-http-traffic",
      "restart",
      "zero-downtime-rollback-http-traffic",
      "exact-rollback",
      "rollback-chain",
      "current-plus-two-rollback-retention",
      "evicted-rollback-rejected",
      "retired-artifact-gc",
      "retained-rollback-usable-after-gc",
    ],
  }, null, 2));
} finally {
  try {
    const cleanup = await rawRequest(`/v0/services/${serviceName}/autodeploy`, { method: "DELETE", headers });
    if (!cleanup.response.ok && cleanup.response.status !== 404) {
      console.warn(`legacy autodeploy cleanup returned ${cleanup.response.status}: ${cleanup.text}`);
    }
  } catch (error) {
    console.warn(`legacy autodeploy cleanup deferred: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (agent && agent.exitCode === null) {
    agent.kill("SIGTERM");
    await Promise.race([new Promise((resolve) => agent.once("exit", resolve)), sleep(3000)]);
    if (agent.exitCode === null) agent.kill("SIGKILL");
  }
  for (const id of deploymentIds) {
    spawnSync("docker", ["rm", "-f", revisionName(id)], { stdio: "ignore" });
  }
  for (const container of canonicalContainers) {
    spawnSync("docker", ["rm", "-f", container], { stdio: "ignore" });
  }
  spawnSync("docker", ["rm", "-f", "rundea-runtime-router"], { stdio: "ignore" });
  try {
    await rm(workDir, { recursive: true, force: true });
  } catch (error) {
    console.warn(`acceptance workdir cleanup deferred: ${error instanceof Error ? error.message : String(error)}`);
  }
}
