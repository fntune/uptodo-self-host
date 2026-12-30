import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { SharedCommand } from "@uptodo/protocol";
import { SpendLedger } from "../src/automation/budget.js";
import { importedAnalysis } from "../src/automation/grok.js";
import { routineHistory } from "../src/automation/routines.js";
import { EnrichmentJobs } from "../src/enrichment/jobs.js";
import { SharedItems } from "../src/shared.js";
import { d1Fixture } from "./d1-fixture.js";

it("checks the active grant when requeuing, claiming and publishing evidence on D1", async ({ onTestFinished }) => {
  const { db, dispose } = await d1Fixture();
  onTestFinished(dispose);
  const workspace = "evidence";
  const shared = new SharedItems(db, workspace, randomUUID());
  const jobs = new EnrichmentJobs(db);
  const created = await shared.command(SharedCommand.parse({
    version: 2, op: "share", itemId: "link", commandId: randomUUID(), grantEpoch: 0, baseVersion: 0,
    kind: "resource", fields: { url: "https://example.com/notes" },
  }));
  const status = await jobs.status(workspace, created.itemId);
  expect(status?.state).toBe("queued");
  expect(status?.availableAt.getTime()).toBeGreaterThan(Date.now() - 10000);
  const leased = await jobs.claim();
  if (!leased) throw new Error("Missing enrichment job");
  expect(await jobs.authorized(leased)).toBe(true);
  expect(await jobs.claim()).toBeUndefined();
  expect(await jobs.requeue(workspace, created.itemId)).toBe(false);
  expect(await jobs.settle(leased, {
    kind: "finished", evidence: { adapter: "article", body: "A new article", metadata: {}, coverage: { kind: "sourceText", truncated: false } },
  })).toBe(true);
  expect(await jobs.authorized(leased)).toBe(false);
  expect(await db.query("SELECT body FROM cloud_evidence")).toEqual([{ body: "A new article" }]);
  expect(await jobs.requeue(workspace, created.itemId)).toBe(true);
  const retry = await jobs.claim();
  if (!retry) throw new Error("Missing retried enrichment job");
  expect(await jobs.settle(retry, { kind: "retry", reason: "rateLimited" })).toBe(true);
  expect(await jobs.requeue(workspace, created.itemId)).toBe(false);
  await db.query("UPDATE cloud_enrichment_jobs SET available_at=0 WHERE id=?1", [retry.id]);
  expect(await jobs.requeue(workspace, created.itemId)).toBe(true);
  const stale = await jobs.claim();
  if (!stale) throw new Error("Missing due enrichment job");
  await shared.command(SharedCommand.parse({
    version: 2, op: "delete", itemId: created.itemId, commandId: randomUUID(), grantEpoch: created.grantEpoch, baseVersion: created.version,
  }));
  expect(await jobs.settle(stale, {
    kind: "finished", evidence: { adapter: "article", body: "Late", metadata: {}, coverage: { kind: "sourceText", truncated: false } },
  })).toBe(false);
  expect(await jobs.status(workspace, created.itemId)).toBeUndefined();
  expect(await jobs.requeue(workspace, created.itemId)).toBe(false);
  expect(await db.query("SELECT body FROM cloud_evidence")).toEqual([]);
}, 30000);

it("reads D1 spend for the Indian calendar month and hides private routine data", async ({ onTestFinished }) => {
  const { db, dispose } = await d1Fixture();
  onTestFinished(dispose);
  const workspace = "automation";
  const first = Date.parse("2027-01-01T00:00:00+05:30") / 1000;
  const spend = new SpendLedger(db, () => new Date(first * 1000));
  await db.batch([first - 1, first].map(chargedAt => ({
    text: `INSERT INTO cloud_spend_attempts(workspace,attempt_id,provider,price_version,price_valid_until,maximum_micros,
      reserved_month,reserved_at,state,charged_micros,charged_at,basis)
      VALUES(?1,?2,'provider','v1',?3,100,'2026-12-01',?3,'settled',90,?3,'provider')`,
    params: [workspace, randomUUID(), chargedAt],
  })));
  expect(await spend.balance(workspace)).toEqual({ settledMicros: 90, reservedMicros: 0, unresolvedMicros: 0, availableMicros: 49999910 });
  const shared = new SharedItems(db, workspace, randomUUID());
  const item = await shared.command(SharedCommand.parse({
    version: 2, op: "share", itemId: "entry", commandId: randomUUID(), grantEpoch: 0, baseVersion: 0,
    kind: "note", fields: { title: "Robotics", tags: ["devices"] },
  }));
  const run = randomUUID();
  const payload = { text: "Overview", origin: "grok-bookmarked", sourceId: "source", archiveId: "archive", coverage: "partial" };
  const analysis = randomUUID();
  await db.batch([
    { text: `INSERT INTO cloud_routine_runs(workspace,id,routine,scheduled_date,window_start,window_end,state,lease,expires_at,result)
        VALUES(?1,?2,'kb-maintenance','2027-01-01',?3,?4,'complete',?5,?4,'{}')`,
      params: [workspace, run, first, first + 1, randomUUID()] },
    { text: "INSERT INTO cloud_routine_dependencies(workspace,run_id,item_id,epoch) VALUES(?1,?2,?3,?4)",
      params: [workspace, run, item.itemId, item.grantEpoch] },
    { text: "INSERT INTO cloud_grok_analysis(workspace,item_id,epoch,import_id,payload) VALUES(?1,?2,?3,?4,?5)",
      params: [workspace, item.itemId, item.grantEpoch, analysis, JSON.stringify(payload)] },
  ]);
  expect(await routineHistory(db, workspace)).toMatchObject([{
    id: run, windowStart: new Date(first * 1000), resources: [{ id: item.itemId, title: "Robotics", tags: ["devices"] }],
  }]);
  expect(await importedAnalysis(db, workspace, item.itemId)).toEqual([{ id: analysis, payload }]);
  await shared.command(SharedCommand.parse({
    version: 2, op: "beginPrivate", itemId: item.itemId, commandId: randomUUID(), grantEpoch: item.grantEpoch, baseVersion: item.version,
  }));
  expect(await routineHistory(db, workspace)).toEqual([]);
  expect(await importedAnalysis(db, workspace, item.itemId)).toEqual([]);
}, 30000);
