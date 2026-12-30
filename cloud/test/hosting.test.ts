import { randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { approveConnection } from "../src/accounts.js";
import { configured } from "../src/config.js";
import type { Database } from "../src/db.js";
import { Research } from "../src/hosting/jobs.js";
import { Library } from "../src/hosting/library.js";
import { lookup } from "../src/lookup.js";
import { mcp } from "../src/mcp.js";
import { schemaScripts } from "../src/migrations.js";
import type { JobWakeup } from "../vendor/fntune/portable.js";

const store = new PGlite();
const db: Database = {
  query: async (sql, args) => (await store.query<Record<string, unknown>>(sql, args)).rows,
  transaction: operation => store.transaction(tx => operation({
    query: async (sql, args) => (await tx.query<Record<string, unknown>>(sql, args)).rows,
  })),
  batch: queries => store.transaction(async tx => {
    const result = [];
    for (const { text, params } of queries) result.push((await tx.query<Record<string, unknown>>(text, params)).rows);
    return result;
  }),
};
const membershipId = randomUUID();
const workspace = "personal";
const projectId = "robotics";
const scopes = ["uptodo:read", "uptodo:write"];
const origin = "https://example.com";
const evidence = "a".repeat(64);
const scope = { workspace, projectId, connectionId: randomUUID() };
const client = new Client({ name: "personal-assistant", version: "1" });

beforeAll(async () => {
  for (const sql of await schemaScripts()) await store.exec(sql);
  await db.query("INSERT INTO cloud_memberships(id,workspace) VALUES($1,$2)", [membershipId, workspace]);
  await store.exec(`
    INSERT INTO cloud_items(workspace,id,kind,fields) VALUES
      ('personal','robotics','project','{"title":"Robotics","body":"Choose a launch video opening."}'),
      ('personal','decision','note','{"title":"Opening","sourceId":"clip","project":"robotics","tags":["decision"],"body":"Use the grasp at 00:11."}'),
      ('personal','other','project','{"title":"Other"}'),
      ('personal','private','note','{"title":"Unrelated secret","project":"other","body":"motion"}'),
      ('personal','task','task','{"title":"Edit the clip","project":"robotics","body":"[[Clip]]"}'),
      ('personal','secret-task','task','{"title":"Unrelated secret","project":"other"}'),
      ('personal','clip','resource','{"title":"Clip","url":"https://example.org","project":"robotics"}');
    INSERT INTO cloud_items(workspace,id,kind,fields)
      SELECT 'personal','video-'||n,'resource','{"project":"robotics","title":"Motion"}'::jsonb FROM generate_series(1,93) n;
    INSERT INTO cloud_grants(workspace,item_id,epoch,state,change_cursor)
      SELECT workspace,id,1,'active',version FROM cloud_items;
    INSERT INTO cloud_evidence(workspace,item_id,epoch,id,source_url,adapter,fingerprint,body,metadata,coverage)
      VALUES('personal','clip',1,'${evidence}','https://example.org','article','${evidence}',
      'Manipulator visible at eleven seconds','{}','{"kind":"sourceText","truncated":false}');
    INSERT INTO cloud_enrichment_jobs(workspace,item_id,epoch,source_url,state,evidence_id)
      VALUES('personal','clip',1,'https://example.org','complete','${evidence}');
  `);
  expect(await approveConnection(db, membershipId, "test", { family: scope.connectionId, projectId, workspace, scopes })).toBe(true);
  const [local, server] = InMemoryTransport.createLinkedPair();
  await mcp(db, { token: "fixture", clientId: "test", scopes, extra: scope }, "x".repeat(43), undefined, origin,
    new Research(db, async () => {})).connect(server);
  await client.connect(local);
}, 20000);
afterAll(async () => { await client.close(); await store.close(); });

it("explicitly selects accounts and refuses a conflicting legacy password", () => {
  const env = { UPTODO_ORIGIN: origin, DATABASE_URL: "postgres://localhost/fixture", CRON_SECRET: "a".repeat(32) };
  expect(() => configured(env)).toThrow("OWNER_PASSWORD_HASH");
  expect(() => configured({ ...env, UPTODO_AUTH_MODE: "accounts", OWNER_PASSWORD_HASH: "x".repeat(128) })).toThrow("Remove");
  expect(configured({ ...env, UPTODO_AUTH_MODE: "accounts" }).config.passwordHash).toBeUndefined();
});

it("keeps the staging Worker invite-only and separate from live routes and providers", () => {
  const env = {
    UPTODO_ORIGIN: "https://uptodo-staging.example.workers.dev", DATABASE_URL: "postgres://localhost/fixture",
    CRON_SECRET: "a".repeat(32), UPTODO_STAGING: "1", UPTODO_AUTH_MODE: "accounts",
    UPTODO_REGISTRATION_KEY: "r".repeat(43), UPTODO_CAPTURE_V2_KEY: "b".repeat(43),
  };
  expect(configured(env).config.origin).toBe(env.UPTODO_ORIGIN);
  expect(() => configured({ ...env, UPTODO_STAGING: undefined })).toThrow("--env staging");
  expect(() => configured({ ...env, UPTODO_ORIGIN: "https://api.uptodo.ai" })).toThrow("staging Worker");
  expect(() => configured({ ...env, UPTODO_REGISTRATION_KEY: undefined })).toThrow("invitation key");
  expect(() => configured({ ...env, UPTODO_MEDIA_PROVIDER: "r2" })).toThrow("media and AI");
});

it("paginates all 93 matches and keeps project boundaries across MCP tools and resources", async () => {
  const library = new Library(db, scope);
  const first = await library.search("motion", 50);
  const second = await library.search("motion", 50, first.at(-1)?.id);
  expect(new Set([...first, ...second].map(item => item.id)).size).toBe(93);
  for (const name of ["today", "collections"]) {
    const response = await client.callTool({ name, arguments: {} });
    expect(response.isError).toBeFalsy();
    expect(JSON.stringify(response)).not.toContain("Unrelated secret");
  }
  for (const name of ["fetch", "connections"]) {
    const response = await client.callTool({ name, arguments: { id: "private" } });
    expect(response.isError).toBe(true);
    expect(JSON.stringify(response)).not.toContain("Unrelated secret");
  }
  await expect(client.readResource({ uri: "uptodo://item/private" })).rejects.toThrow();
  const listed = await client.readResource({ uri: "uptodo://cloud/workspace" });
  expect(JSON.stringify(listed)).not.toContain("Unrelated secret");
  expect((await client.callTool({ name: "capture", arguments: { requestId: randomUUID(), kind: "note", title: "test" } })).isError).toBe(true);
});

it("retrieves the actual matched evidence with an HTTPS citation and checks its parent", async () => {
  const found = await client.callTool({ name: "search", arguments: { query: "manipulator" } });
  expect(found.structuredContent).toMatchObject({
    results: [{ id: "clip", evidenceId: evidence, snippet: "Manipulator visible at eleven seconds" }],
  });
  const response = await client.callTool({ name: "fetch", arguments: { id: "clip", evidenceId: evidence } });
  expect(response.structuredContent).toMatchObject({ text: "Manipulator visible at eleven seconds", url: origin + "/app#item/clip" });
  expect((await client.callTool({ name: "fetch", arguments: { id: "task", evidenceId: evidence } })).isError).toBe(true);
});

it("paginates links and projects without returning other projects or loading complete bodies", async () => {
  const related = await client.callTool({ name: "connections", arguments: { id: "clip", limit: 1 } });
  expect(related.structuredContent).toMatchObject({ items: [{ id: "decision" }], nextCursor: "decision" });
  const next = await client.callTool({ name: "connections", arguments: { id: "clip", cursor: "robotics" } });
  expect(next.structuredContent).toMatchObject({ items: [{ id: "task" }], truncated: false });
  const taskList = await new Library(db, scope).list(2, { tasks: true });
  expect(taskList[0].fields.body).toBeUndefined();
});

it("gives another assistant the goal, decision and source excerpt for a robotics video", async () => {
  const name = "collection_context";
  const page = await client.callTool({ name, arguments: { project: projectId, limit: 2 } });
  expect(page.structuredContent).toMatchObject({
    brief: { text: "Choose a launch video opening." },
    items: [
      { id: "clip", evidence: [{ id: evidence, excerpt: "Manipulator visible at eleven seconds" }] },
      { sourceId: "clip", tags: ["decision"], text: "Use the grasp at 00:11." },
    ], nextCursor: "decision",
  });
  expect((await client.callTool({ name, arguments: { project: "other" } })).isError).toBe(true);
});

it("recovers a missed send, resumes pages after restart and omits withdrawn evidence", async () => {
  const queue: JobWakeup[] = [];
  const enqueue = async (message: JobWakeup) => { queue.push(message); };
  const worker = new Research(db, enqueue);
  const request = randomUUID();
  await expect(new Research(db, async () => { throw new Error("offline"); }).start(scope, request, "motion")).rejects.toThrow("offline");
  expect(await worker.recover()).toBe(1);
  const job = await worker.start(scope, request, "motion");
  expect(queue[0]?.jobId).toBe(job.id);
  await expect(worker.start(scope, request, "other")).rejects.toThrow("new request");
  expect(await worker.consume(queue[0])).toBe("completed");
  expect(await new Research(db, enqueue).consume(queue[1])).toBe("completed");
  expect(await worker.consume(queue[2])).toBe("skipped");
  const parsed = z.object({ results: z.array(z.object({ id: z.string() })), nextCursor: z.string() }).parse(await worker.read(scope, job.id));
  expect(parsed.results).toHaveLength(50);
  const tail = await worker.read(scope, job.id, parsed.nextCursor);
  expect(tail).toMatchObject({ state: "completed", omitted: 0 });
  expect("results" in tail && tail.results.length).toBe(43);
  await db.query("UPDATE cloud_grants SET state='revoked' WHERE item_id=$1", [parsed.results[0].id]);
  expect(await worker.read(scope, job.id)).toMatchObject({ omitted: 1 });
  const refreshed = await lookup(db, workspace, "motion", 100, true);
  expect(refreshed.results.map(item => item.id)).not.toContain(parsed.results[0].id);
  await expect(worker.read({ ...scope, connectionId: randomUUID() }, job.id)).rejects.toThrow("unavailable");
});

it("cancels a queued job and refuses delivery after access expires", async () => {
  const queue: JobWakeup[] = [];
  const worker = new Research(db, async message => { queue.push(message); });
  const canceled = await worker.start(scope, randomUUID(), "task");
  expect(await worker.cancel(scope, canceled.id)).toMatchObject({ state: "cancelled" });
  expect(await worker.consume(queue[0])).toBe("skipped");
  const denied = await worker.start(scope, randomUUID(), "task");
  await db.query("UPDATE cloud_connections SET expires=now()-interval '1 second' WHERE id=$1", [scope.connectionId]);
  expect(await worker.consume(queue[1])).toBe("failed");
  expect(await db.query("SELECT 1 FROM research_matches WHERE job_id=$1", [denied.id])).toEqual([]);
});
