import test from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import type { Pool } from "pg";
import { registerPlatformUpdateRoutes } from "./platform-update";

const currentSha = "a".repeat(40);
const targetSha = "b".repeat(40);
async function fixture(allowed = true) {
  const calls: Array<{ sql: string; args: unknown[] }> = [];
  const pool = { async query(sql: string, args: unknown[] = []) {
    calls.push({ sql, args });
    return sql.includes("INSERT INTO") ? { rowCount: allowed ? 1 : 0, rows: allowed ? [{ id: "job", status: "QUEUED", phase: "QUEUED" }] : [] }
      : { rows: [] };
  } } as unknown as Pool;
  const app = Fastify();
  registerPlatformUpdateRoutes(app, pool, async (request, reply) => {
    if (request.headers.authorization !== "Bearer operator") await reply.code(401).send({ error: "unauthorized" });
  });
  return { app, calls };
}

test("platform update routes require authenticated control operator", async () => {
  const { app, calls } = await fixture();
  for (const method of ["GET", "POST"] as const) {
    const res = await app.inject({ method, url: "/v0/platform/update", ...(method === "POST" ? { payload: { currentSha, targetSha } } : {}) });
    assert.equal(res.statusCode, 401);
  }
  assert.equal(calls.length, 0);
  await app.close();
});
test("accepts only an exact forward SHA pair from the host-verified row", async () => {
  const { app, calls } = await fixture();
  const headers = { authorization: "Bearer operator" };
  for (const payload of [{ currentSha, targetSha: "main" }, { currentSha, targetSha: currentSha }, { currentSha, targetSha: "x".repeat(40) }]) {
    assert.equal((await app.inject({ method: "POST", url: "/v0/platform/update", headers, payload })).statusCode, 400);
  }
  assert.equal(calls.length, 0);
  const res = await app.inject({ method: "POST", url: "/v0/platform/update", headers, payload: { currentSha, targetSha } });
  assert.equal(res.statusCode, 202);
  assert.deepEqual(calls[0]?.args.slice(1), [currentSha,targetSha]);
  assert.match(calls[0]!.sql, /available_sha=\$3/);
  assert.match(calls[0]!.sql, /ON CONFLICT DO NOTHING/);
  await app.close();
});
test("rejects unavailable, stale or concurrent requests without fallback", async () => {
  const { app } = await fixture(false);
  const res = await app.inject({ method: "POST", url: "/v0/platform/update", headers: { authorization: "Bearer operator" }, payload: { currentSha, targetSha } });
  assert.equal(res.statusCode, 409);
  await app.close();
});
