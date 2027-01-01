import type { Pool, PoolClient } from "pg";
import type { Snapshot } from "./node-storage";

const sha = /^[0-9a-f]{40}$/;
export const platformTagPattern = /^ghcr\.io\/annetbg-wq\/rundea-(api|web):([0-9a-f]{40})$/;
export type PlatformPolicy = { retainedRevisions: string[]; availableRevision?: string };
export type PlatformCandidate = { tag: string; imageId: string; serviceName: string; size: string; proof?: "oci-label" | "registry-config-digest" };
export type BuildEvidence = { id: string; imageId: string; createdAt: string; finishedAt: string; exitCode: number };
export type BuildCandidate = BuildEvidence & { deploymentId: string; name: string; writableSize: string };
type DB = Pool | PoolClient;

export function platformRetentionPolicy(current: unknown, available: unknown, history: Array<{ previous_sha: string; target_sha: string }>): PlatformPolicy | null {
  if (typeof current !== "string" || !sha.test(current)) return null;
  if (available != null && (typeof available !== "string" || !sha.test(available))) return null;
  const retained = [current];
  while (retained.length < 3) {
    const previous = history.find(row => row.target_sha === retained[retained.length - 1])?.previous_sha;
    if (!previous || !sha.test(previous) || retained.includes(previous)) return null;
    retained.push(previous);
  }
  return { retainedRevisions: retained, ...(typeof available === "string" ? { availableRevision: available } : {}) };
}

export async function readPlatformPolicy(db: DB): Promise<PlatformPolicy | null> {
  const host = (await db.query("SELECT current_sha,available_sha FROM platform_update_host WHERE singleton")).rows[0];
  if (!host) return null;
  const history = await db.query<{ previous_sha: string; target_sha: string }>(
    "SELECT previous_sha,target_sha FROM platform_update_jobs WHERE status='SUCCEEDED' ORDER BY created_at DESC,id DESC LIMIT 128",
  );
  return platformRetentionPolicy(host.current_sha, host.available_sha, history.rows);
}

export function selectPlatformCandidates(snapshot: Snapshot, policy: PlatformPolicy | null): { candidates: PlatformCandidate[]; warning?: string } {
  if (snapshot.cleanupInventoryComplete === false || !policy || policy.retainedRevisions.length !== 3) {
    return { candidates: [], warning: "Platform cleanup protected: three verified successful revisions unavailable" };
  }
  const protectedRevs = new Set(policy.retainedRevisions);
  if (protectedRevs.size !== 3 || policy.retainedRevisions.some(rev => !sha.test(rev))) return { candidates: [], warning: "Invalid platform retention policy" };
  if (policy.availableRevision) protectedRevs.add(policy.availableRevision);
  const refs = new Set(snapshot.containers.map(c => c.imageId));
  const tags = new Map(snapshot.images.map(im => [im.tag, im]));
  let cutoff = Infinity;
  for (const rev of policy.retainedRevisions) {
    for (const role of ["api", "web"] as const) {
      const im = tags.get(`ghcr.io/annetbg-wq/rundea-${role}:${rev}`);
      const at = Date.parse(im?.platformCreatedAt ?? "");
      if (!im || im.platformRevision !== rev || !Number.isFinite(at)) return { candidates: [], warning: "Platform cleanup protected: a retained image pair is missing or unverified" };
      cutoff = Math.min(cutoff, at);
      if (rev === policy.retainedRevisions[0] && snapshot.containers.filter(c => c.running && c.platformRole === role && c.imageId === im.imageId).length !== 1) {
        return { candidates: [], warning: "Platform cleanup protected: live healthy API/Web pair not verified on this node" };
      }
    }
  }
  const candidates: PlatformCandidate[] = [];
  for (const im of snapshot.images) {
    const match = platformTagPattern.exec(im.tag);
    const at = Date.parse(im.platformCreatedAt ?? "");
    if (!match || !match[2] || protectedRevs.has(match[2]) || refs.has(im.imageId) ||
        im.platformRevision !== match[2] || !Number.isFinite(at) || at >= cutoff) continue;
    candidates.push({ tag: im.tag, imageId: im.imageId, serviceName: `Rundea platform ${match[1]}`, size: im.size, ...(im.platformProof?{proof:im.platformProof}:{}) });
  }
  return { candidates };
}

// Historical build stdout is not sufficient by itself. The Agent must also
// attest the exact exited, unlabelled, mount-free, non-restarting container
// fingerprint. Correlate an exact Docker builder line AND timestamps against a
// failed deployment on the authenticated node. Ambiguous evidence is excluded.
export async function matchFailedBuildContainers(db: DB, nodeId: string, evidence: BuildEvidence[]): Promise<Map<string, string>> {
  if (evidence.length === 0) return new Map();
  const rows = await db.query<{ container_id: string; deployment_id: string }>(
    `SELECT DISTINCT c.id AS container_id,d.id AS deployment_id
       FROM jsonb_to_recordset($2::jsonb) AS c(id text,created_at timestamptz,finished_at timestamptz)
       JOIN deployments d ON d.node_id=$1 AND d.status='FAILED' AND d.image_id IS NULL
        AND d.created_at<=c.created_at+interval '2 minutes'
        AND d.updated_at>=c.finished_at-interval '2 minutes'
       JOIN deployment_events e ON e.deployment_id=d.id AND e.kind='LOG' AND e.stream='build'
        AND e.created_at BETWEEN c.created_at-interval '2 minutes' AND c.created_at+interval '2 minutes'
        AND e.message ~ ('(?n)^[[:blank:]]*---> Running in ' || left(c.id,12) || '[[:space:]]*$')
       LIMIT 128`,
    [nodeId, JSON.stringify(evidence.map(c => ({ id:c.id, created_at:c.createdAt, finished_at:c.finishedAt })))],
  );
  const matches = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const row of rows.rows) {
    const previous = matches.get(row.container_id);
    if (previous && previous !== row.deployment_id) ambiguous.add(row.container_id);
    matches.set(row.container_id, row.deployment_id);
  }
  for (const id of ambiguous) matches.delete(id);
  // SQL limit must not conceal an ambiguous match.
  if (rows.rows.length >= 128) return new Map();
  return matches;
}

export function buildContainerEvidence(snapshot: Snapshot): BuildEvidence[] {
  if (snapshot.cleanupInventoryComplete === false) return [];
  const prefixCounts = new Map<string,number>();
  for (const c of snapshot.containers) prefixCounts.set(c.id.slice(0,12),(prefixCounts.get(c.id.slice(0,12))??0)+1);
  return snapshot.containers.flatMap(c =>
    c.buildResidue && !c.running && !c.managed && prefixCounts.get(c.id.slice(0,12))===1
      ? [{ id:c.id, imageId:c.imageId, ...c.buildResidue }] : [],
  ).slice(0,64);
}
