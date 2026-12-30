import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, test } from "vitest";
import { approveConnection } from "../src/accounts.js";
import { D1Jobs } from "../src/d1/jobs.js";
import type { Database } from "../src/db.js";
import { Evidence } from "../src/enrichment/evidence.js";
import { Research } from "../src/hosting/jobs.js";
import { Library } from "../src/hosting/library.js";
import { Processing } from "../src/hosting/processing.js";
import { Items } from "../src/items.js";
import { lookup } from "../src/lookup.js";
import { mcp } from "../src/mcp.js";
import type { JobWakeup } from "../vendor/fntune/portable.js";
import { d1Fixture } from "./d1-fixture.js";

const it = test.extend<{ db: Database }>({
  db: async ({}, use) => {
    const { db, dispose } = await d1Fixture();
    try { await use(db); } finally { await dispose(); }
  },
});
const workspace = "personal";
const projectId = "robotics";
const evidenceId = "a".repeat(64);
const scopes = ["uptodo:read", "uptodo:write"];

async function seed(db: Database) {
  const occurrenceId = randomUUID();
  const scope = { workspace, projectId, connectionId: randomUUID() };
  const membershipId = randomUUID();
  await db.batch([
    { text: "INSERT INTO cloud_accounts(id,username,password_hash) VALUES('owner','test','fixture')" },
    { text: "INSERT INTO cloud_memberships(id,workspace,account_id) VALUES(?,'personal','owner')", params: [membershipId] },
    { text: `INSERT INTO cloud_items(workspace,id,version,kind,fields) VALUES
      ('personal','robotics',1,'project','{"title":"Robotics","body":"Choose a video."}'),
      ('personal','clip',2,'resource','{"title":"Clip","project":"robotics","url":"https://example.org"}'),
      ('personal','decision',3,'note','{"title":"Opening","project":"robotics","sourceId":"clip","tags":["choice"]}'),
      ('personal','private',4,'task','{"title":"Private motion","project":"other","body":"[[Clip]]"}'),
      ('personal','task',5,'task','{"title":"Edit","project":"robotics","body":"[[Clip]]"}'),
      ('personal','archived',6,'task','{"title":"Old","project":"robotics","archived":true}'),
      ('personal','done',7,'task','{"title":"Complete","project":"robotics","status":"done"}'),
      ('elsewhere','clip',1,'note','{"title":"Other motion","project":"robotics"}')` },
    { text: `INSERT INTO cloud_grants(workspace,item_id,epoch,state,change_cursor)
      SELECT workspace,id,1,'active',version FROM cloud_items` },
    { text: `INSERT INTO cloud_evidence(workspace,item_id,epoch,id,source_url,adapter,fingerprint,body,metadata,coverage)
      VALUES('personal','clip',1,?1,'https://example.org','article',?1,
      'Manipulator visible at eleven seconds','{}','{"kind":"sourceText","truncated":false}')`, params: [evidenceId] },
    { text: `INSERT INTO cloud_enrichment_jobs(workspace,item_id,epoch,source_url,state,evidence_id)
      VALUES('personal','clip',1,'https://example.org','complete',?)`, params: [evidenceId] },
    { text: `INSERT INTO cloud_capture_occurrences(workspace,id,item_id,payload)
      VALUES('personal',?,'clip','{"userNote":"Annotation","suppliedText":"At eleven seconds"}')`, params: [occurrenceId] },
  ]);
  expect(await approveConnection(db, membershipId, "test", { family: scope.connectionId, projectId, workspace, scopes })).toBe(true);
  return { scope, occurrenceId };
}

it("searches saved text with stemming, removes stale terms and keeps the current sharing boundary", async ({ db }) => {
  const { scope } = await seed(db);
  const items = new Items(db, workspace);
  const library = new Library(db, scope);
  expect(await items.search("choices")).toMatchObject([{ id: "decision" }]);
  expect(await library.search("motion", 5)).toEqual([]);
  expect(await library.search('"" * (-)', 5)).toEqual([]);
  expect(await library.search("opening", 5)).toMatchObject([{ id: "decision" }]);
  await db.query("UPDATE cloud_items SET fields=json_set(fields,'$.title','Closing') WHERE id='decision'");
  expect(await library.search("opening", 5)).toEqual([]);
  expect(await library.search("closing", 5)).toMatchObject([{ id: "decision" }]);
  await db.query("UPDATE cloud_items SET deleted=1 WHERE id='decision'");
  expect(await library.search("closing", 5)).toEqual([]);
  await db.query("UPDATE cloud_items SET deleted=0 WHERE id='decision'");
  expect(await library.search("closing", 5)).toHaveLength(1);
  await db.query("DELETE FROM cloud_items WHERE id='decision'");
  expect(await items.search("closing")).toEqual([]);
});

it("returns the matching source once and drops superseded evidence and withdrawn capture notes", async ({ db }) => {
  const { scope, occurrenceId } = await seed(db);
  const library = new Library(db, scope);
  const evidence = new Evidence(db);
  const matches = await library.search('"eleven seconds"', 3);
  expect(matches).toMatchObject([{ id: "clip", evidenceId, snippet: "Manipulator visible at eleven seconds" }]);
  const occurrence = await library.search("annotation", 3);
  expect(occurrence).toMatchObject([{ id: "clip", occurrenceId }]);
  expect(await library.occurrence("clip", occurrenceId)).toBe("Annotation\nAt eleven seconds");
  expect(await evidence.search(workspace, "manipulator")).toMatchObject([{ evidenceId, coverage: { kind: "sourceText" } }]);
  expect(await lookup(db, workspace, "annotation", 3, true)).toMatchObject({ mode: "keyword", results: [{ occurrenceId }] });
  expect(await lookup(db, workspace, "annotation", 3, false)).toMatchObject({ results: [] });
  await db.query("UPDATE cloud_enrichment_jobs SET evidence_id=NULL");
  expect(await library.resolve(matches)).toEqual([]);
  expect(await library.search("manipulator", 3)).toEqual([]);
  await db.query("UPDATE cloud_grants SET state='revoked' WHERE workspace='personal' AND item_id='clip'");
  expect(await library.resolve(occurrence)).toEqual([]);
  expect(await library.occurrence("clip", occurrenceId)).toBeUndefined();
  expect(await lookup(db, workspace, "annotation", 3, true)).toMatchObject({ results: [] });
});

it("serves project context, links and accessible tasks through MCP", async ({ db }) => {
  const { scope } = await seed(db);
  const [local, server] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await mcp(db, { token: "fixture", clientId: "test", scopes, extra: scope }, "x".repeat(43)).connect(server);
  await client.connect(local);
  try {
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
    expect((await call("collection_context", { project: projectId, limit: 3 })).structuredContent).toMatchObject({
      brief: { text: "Choose a video." },
      items: [{ id: "archived" }, { id: "clip", evidence: [{ id: evidenceId }] }, { id: "decision", tags: ["choice"] }],
      nextCursor: "decision",
    });
    expect((await call("connections", { id: "clip" })).structuredContent).toMatchObject({ items: [{ id: "decision" }, { id: "robotics" }, { id: "task" }] });
    expect((await call("collections", {})).structuredContent).toMatchObject({ items: [{ id: "robotics" }] });
    expect((await call("today", {})).structuredContent).toMatchObject({ tasks: [{ id: "task" }] });
    expect((await call("fetch", { id: "private" })).isError).toBe(true);
    expect((await call("fetch", { id: "clip", evidenceId })).structuredContent).toMatchObject({ text: "Manipulator visible at eleven seconds" });
    expect((await call("capture", { requestId: randomUUID(), title: "Secret", kind: "note" })).isError).toBe(true);
  } finally { await client.close(); }
});

it("records one audit event for a capture retried through a workspace connection", async ({ db }) => {
  const [local, server] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await mcp(db, { token: "fixture", clientId: "test", scopes, extra: { workspace } }, "x".repeat(43)).connect(server);
  await client.connect(local);
  try {
    const requestId = randomUUID();
    const capture = () => client.callTool({ name: "capture", arguments: { requestId, title: "Trial", kind: "note" } });
    expect((await capture()).isError).toBeFalsy();
    expect((await capture()).structuredContent).toMatchObject({ reused: true });
    expect(await db.query("SELECT item_id,operation FROM audit")).toEqual([{ item_id: requestId, operation: "capture" }]);
  } finally { await client.close(); }
});

it("resumes research after missed sends, paginates, and checks access again at delivery", async ({ db }) => {
  const { scope } = await seed(db);
  await db.query(`WITH RECURSIVE counter(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM counter WHERE n<53)
    INSERT INTO cloud_items(workspace,id,version,kind,fields)
    SELECT 'personal',printf('video-%02d',n),n+10,'note','{"project":"robotics","title":"Motion"}' FROM counter`);
  const queue: JobWakeup[] = [];
  const enqueue = async (message: JobWakeup) => { queue.push(message); };
  const worker = new Research(db, enqueue);
  const request = randomUUID();
  await expect(new Research(db, async () => { throw new Error("offline"); }).start(scope, request, "motion")).rejects.toThrow("offline");
  expect(await worker.recover()).toBe(1);
  const job = await worker.start(scope, request, "motion");
  expect(queue[0].jobId).toBe(job.id);
  expect(await db.query("SELECT expires_at-created_at AS ttl FROM research_jobs")).toEqual([{ ttl: 604800 }]);
  await expect(worker.start(scope, request, "other")).rejects.toThrow("new request");
  expect(await worker.consume(queue[0])).toBe("completed");
  expect(await new Research(db, enqueue).consume(queue[1])).toBe("completed");
  expect(await worker.consume(queue[2])).toBe("skipped");
  const page = await worker.read(scope, job.id);
  if (!("results" in page)) throw new Error("Expected completed research");
  expect(page.results).toHaveLength(50);
  expect(page.nextCursor).toBe("video-50");
  const tail = await worker.read(scope, job.id, page.nextCursor);
  expect("results" in tail && tail.results).toHaveLength(3);
  await db.query("UPDATE cloud_items SET deleted=1 WHERE id='video-01'");
  expect(await worker.read(scope, job.id)).toMatchObject({ omitted: 1 });
  await expect(worker.read({ ...scope, connectionId: randomUUID() }, job.id)).rejects.toThrow("unavailable");
  await db.query("UPDATE research_jobs SET expires_at=unixepoch()-1");
  expect(await worker.recover()).toBe(0);
  expect(await db.query("SELECT * FROM research_matches")).toEqual([]);
});

it("blocks stale completions after cancellation and denies jobs for expired connections", async ({ db }) => {
  const { scope } = await seed(db);
  const queue: JobWakeup[] = [];
  const worker = new Research(db, async message => { queue.push(message); });
  const job = await worker.start(scope, randomUUID(), "clip");
  const lease = randomUUID();
  await db.query("UPDATE research_jobs SET state='running',lease=?,due_at=unixepoch()+60 WHERE id=?", [lease, job.id]);
  expect(await worker.cancel(scope, job.id)).toMatchObject({ state: "cancelled" });
  expect(await new D1Jobs(db).complete({
    ...job, ...scope, state: "running", lease, attempt: 1, after: null, query: "clip",
  }, [{ id: "clip", version: 2, evidenceId: null, occurrenceId: null }], false)).toBe(false);
  expect(await worker.consume(queue[0])).toBe("skipped");
  await worker.start(scope, randomUUID(), "task");
  await db.query("UPDATE cloud_connections SET expires=unixepoch()-1 WHERE id=?", [scope.connectionId]);
  expect(await worker.consume(queue[1])).toBe("failed");
  expect(await db.query("SELECT * FROM research_matches")).toEqual([]);
});

it("requires consent again after a provider change and removes consent on request", async ({ db }) => {
  const providers = ["Transcription · example"];
  const processing = new Processing(db, providers);
  expect(await processing.set(workspace, { providers, aiEnabled: true })).toMatchObject({ aiEnabled: true });
  expect(await new Processing(db, ["other"]).get(workspace)).toMatchObject({ aiEnabled: false });
  expect(await processing.set(workspace, { providers, aiEnabled: false })).toMatchObject({ aiEnabled: false });
});
