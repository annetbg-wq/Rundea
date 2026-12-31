import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Pool } from "pg";

const sha = /^[0-9a-f]{40}$/;
type Control = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

// No shell, Docker socket, registry credentials or arbitrary image parameters
// are exposed here. Only the host worker publishes a verified candidate.
export function registerPlatformUpdateRoutes(app: FastifyInstance, pool: Pool, requireControl: Control) {
  app.get("/v0/platform/update", { preHandler: requireControl }, async (_request, reply) => {
    const host = (await pool.query(`SELECT current_sha AS "currentSha", available_sha AS "availableSha",
      checked_at AS "checkedAt", last_seen_at AS "lastSeenAt",check_error AS "checkError",
      coalesce(last_seen_at > now()-interval '3 minutes',false) AS "workerOnline",
      coalesce(checked_at > now()-interval '20 minutes',false) AS "fresh"
      FROM platform_update_host WHERE singleton`)).rows[0];
    const latest = (await pool.query(`SELECT id,previous_sha AS "previousSha",target_sha AS "targetSha",status,phase,error,
      created_at AS "createdAt",updated_at AS "updatedAt" FROM platform_update_jobs ORDER BY created_at DESC LIMIT 1`)).rows[0] ?? null;
    return reply.header("cache-control", "no-store").send({ host, latest });
  });

  app.post<{ Body: { currentSha?: unknown; targetSha?: unknown } }>(
    "/v0/platform/update",
    { preHandler: requireControl, schema: { body: {
      type: "object", required: ["currentSha", "targetSha"], additionalProperties: false,
      properties: { currentSha: { type: "string", pattern: "^[0-9a-f]{40}$" }, targetSha: { type: "string", pattern: "^[0-9a-f]{40}$" } },
    } } },
    async (request, reply) => {
      const { currentSha, targetSha } = request.body ?? {};
      if (typeof currentSha !== "string" || typeof targetSha !== "string" ||
          !sha.test(currentSha) || !sha.test(targetSha) || currentSha === targetSha) {
        return reply.code(400).send({ error: "expected two different immutable commit SHAs" });
      }
      const id = randomUUID();
      const queued = await pool.query(`INSERT INTO platform_update_jobs(id,previous_sha,target_sha,status,phase)
        SELECT $1,$2,$3,'QUEUED','QUEUED' FROM platform_update_host
        WHERE singleton AND current_sha=$2 AND available_sha=$3
          AND check_error IS NULL AND last_seen_at > now()-interval '3 minutes'
          AND checked_at > now()-interval '20 minutes'
          AND NOT EXISTS(SELECT 1 FROM platform_update_jobs WHERE status IN ('QUEUED','RUNNING','RECOVERY_REQUIRED'))
        ON CONFLICT DO NOTHING RETURNING id,status,phase`, [id,currentSha,targetSha]);
      if (!queued.rowCount) return reply.code(409).send({ error: "Update is unavailable, stale, or already in progress. Refresh platform status." });
      return reply.code(202).send(queued.rows[0]);
    },
  );
}
