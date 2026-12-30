import { Processing, destination } from "../src/hosting/processing.js";
import { createHash, randomUUID } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite/vector";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { SharedCommand } from "@uptodo/protocol";
import { monthlyLimitMicros, SpendLedger } from "../src/automation/budget.js";
import { database, type Database } from "../src/db.js";
import { Evidence } from "../src/enrichment/evidence.js";
import { lookup } from "../src/lookup.js";
import { schemaScripts } from "../src/migrations.js";
import { configuredEmbedding, type EmbeddingProfile } from "../src/semantic/provider.js";
import { SemanticSearch } from "../src/semantic/search.js";
import { SharedItems } from "../src/shared.js";

const profile: EmbeddingProfile = {
  endpoint: "https://embeddings.example/v1/embeddings", key: "fake", model: "fixture", revision: "r1",
  dimensions: 3, maximumMicros: 10, priceVersion: "fixture", priceValidUntil: new Date("2090-01-01"),
};
const signal = new AbortController().signal;
let db: Database;
let postgres: PGlite | undefined;
const captureKey = Buffer.alloc(32, 1).toString("base64url");

beforeAll(async () => {
  const url = process.env.UPTODO_SEMANTIC_TEST_DATABASE_URL;
  if (url) {
    db = database(url);
  } else {
    const instance = new PGlite({ extensions: { vector } });
    postgres = instance;
    const transaction: Database["transaction"] = operation => instance.transaction(tx => operation({
      query: async (sql, params) => (await tx.query<Record<string, unknown>>(sql, params)).rows,
    }));
    db = {
      transaction,
      query: async (sql, params) => (await instance.query<Record<string, unknown>>(sql, params)).rows,
      batch: statements => transaction(async tx => {
        const rows = [];
        for (const statement of statements) rows.push(await tx.query(statement.text, statement.params));
        return rows;
      }),
    };
  }
  const base = await schemaScripts();
  const optional = (await schemaScripts(true)).slice(base.length);
  for (const sql of base) await (postgres?.exec(sql) ?? db.query(sql));
  expect(await new SemanticSearch(db, profile).available()).toBe(false);
  for (const sql of optional) await (postgres?.exec(sql) ?? db.query(sql));
  expect(await new SemanticSearch(db, profile).available()).toBe(true);
}, 20_000);

afterAll(async () => { await postgres?.close(); });

async function savedEvidence(workspace: string, item: string, body: string) {
  const providers = [destination("Search", profile)];
  await new Processing(db, providers).set(workspace, { aiEnabled: true, providers });
  const url = `https://example.com/${item}`;
  const id = createHash("sha256").update(JSON.stringify([workspace, item, body])).digest("hex");
  const receipt = await new SharedItems(db, workspace, captureKey).command(SharedCommand.parse({
    version: 2, op: "share", commandId: randomUUID(), itemId: item, baseVersion: 0, grantEpoch: 0,
    kind: "resource", fields: { title: item, url },
  }));
  expect(receipt.status).toBe("accepted");
  await db.batch([
    {
      text: `INSERT INTO cloud_evidence(workspace,item_id,epoch,id,source_url,adapter,fingerprint,body,metadata,coverage)
        VALUES($1,$2,1,$3,$4,'test',$3,$5,'{}','{"kind":"sourceText","truncated":false}')`,
      params: [workspace, item, id, url, body],
    },
    {
      text: `UPDATE cloud_enrichment_jobs SET state='complete',evidence_id=$4
        WHERE workspace=$1 AND item_id=$2 AND epoch=1 AND source_url=$3`,
      params: [workspace, item, url, id],
    },
  ]);
  return { id, version: receipt.version };
}

function sender(vectorFor: (input: string) => Promise<number[]> | number[]): typeof fetch {
  return async (_url, options) => {
    const { input } = z.object({ input: z.string() }).parse(JSON.parse(String(options?.body)));
    return Response.json({ data: [{ embedding: await vectorFor(input) }] }, { headers: { "x-request-id": randomUUID() } });
  };
}

it("blends independent keyword and semantic hits, cites evidence, and fences source and workspace", async () => {
  const workspace = randomUUID();
  const query = "eclipse viewing";
  const article = await savedEvidence(workspace, "sky", "The moon passes in front of the sun. Use special glasses.");
  await savedEvidence(workspace, "woods", "Moss grows on bark in shaded forests.");
  await savedEvidence(randomUUID(), "private-other-workspace", "The moon passes in front of the sun.");
  await db.query("INSERT INTO cloud_items(workspace,id,kind,fields) VALUES($1,'keyword','note',$2::jsonb)",
    [workspace, JSON.stringify({ body: query })]);
  const sent: string[] = [];
  const semantic = new SemanticSearch(db, profile, sender(input => {
    sent.push(input);
    return input.startsWith("Moss") ? [0, 1, 0] : [1, 0, 0];
  }));
  expect(await lookup(db, workspace, query, 10, true, semantic)).toMatchObject({
    results: [{ id: "keyword" }], mode: "keyword",
  });
  expect(sent).toEqual([]);
  const changed = new SemanticSearch(db, profile, sender(input => {
    sent.push(input);
    return [1, 0, 0];
  }), "Transcription · different provider");
  expect(await changed.processNext(signal)).toBe(false);
  expect(sent).toEqual([]);
  for (let i = 0; i < 3; i++) expect(await semantic.processNext(signal)).toBe(true);
  expect(await semantic.processNext(signal)).toBe(false);
  const result = await lookup(db, workspace, query, 10, true, semantic);
  expect(result.mode).toBe("hybrid");
  expect(result.results).toMatchObject([{ id: "keyword" }, { id: "sky", evidenceId: article.id, snippet: expect.stringContaining("special glasses") }]);
  expect(await new Evidence(db).get(workspace, article.id)).toMatchObject({ body: expect.stringContaining("special glasses") });
  await db.query("UPDATE cloud_items SET fields=jsonb_set(fields,'{url}',to_jsonb($2::text)) WHERE workspace=$1 AND id='sky'",
    [workspace, "https://example.com/changed"]);
  expect(await semantic.search(workspace, query, 10)).toEqual([]);
  expect(await new Evidence(db).get(workspace, article.id)).toBeUndefined();
  expect(await semantic.search(randomUUID(), query, 10)).toBeUndefined();
  expect(await new SemanticSearch(db, { ...profile, revision: "r2" }, sender(() => { throw new Error("No matching index"); })).search(workspace, query, 10)).toBeUndefined();
});

it("fences in-flight embedding commits and erases vectors with their evidence", async () => {
  const workspace = randomUUID();
  const article = await savedEvidence(workspace, "delete", "Deletion canary.");
  const shared = new SharedItems(db, workspace, captureKey);
  const command = { version: 2, op: "delete", commandId: randomUUID(), itemId: "delete", baseVersion: article.version, grantEpoch: 1 };
  const first = new SemanticSearch(db, profile, sender(async input => {
    expect(input).toContain("Deletion canary");
    expect(await shared.command(SharedCommand.parse(command))).toMatchObject({ status: "accepted" });
    return [1, 0, 0];
  }));
  expect(await first.processNext(signal)).toBe(true);
  expect(await new SpendLedger(db).balance(workspace)).toMatchObject({ settledMicros: 10, unresolvedMicros: 0 });
  expect(await db.query("SELECT 1 FROM cloud_evidence_embeddings WHERE workspace=$1", [workspace])).toEqual([]);
  expect(await new Evidence(db).get(workspace, article.id)).toBeUndefined();
  expect(await first.search(workspace, "canary", 10)).toBeUndefined();
});

it("conservatively tracks uncertain paid calls and preserves keyword search when no spend is admitted", async () => {
  const workspace = randomUUID();
  await savedEvidence(workspace, "budget", "Keyword grounding.");
  const ledger = new SpendLedger(db);
  const good = new SemanticSearch(db, profile, sender(() => [1, 0, 0]));
  expect(await good.processNext(signal)).toBe(true);
  const failure = new SemanticSearch(db, profile, sender(() => { throw new Error("Provider timeout"); }));
  expect(await lookup(db, workspace, "grounding", 10, true, failure)).toMatchObject({ mode: "keyword", results: [{ id: "budget" }] });
  expect(await ledger.balance(workspace)).toMatchObject({ settledMicros: 10, unresolvedMicros: 10 });
  expect(await ledger.reserve({
    workspace, attemptId: randomUUID(), provider: "fixture", priceVersion: profile.priceVersion,
    priceValidUntil: profile.priceValidUntil, maximumMicros: monthlyLimitMicros - 20,
  })).toBe(true);
  let calls = 0;
  const capped = new SemanticSearch(db, profile, sender(() => { calls++; return [1, 0, 0]; }));
  expect(await lookup(db, workspace, "grounding", 10, true, capped)).toMatchObject({ mode: "keyword", results: [{ id: "budget" }] });
  expect(calls).toBe(0);
  expect(configuredEmbedding({})).toBeUndefined();
  expect(await new SemanticSearch(db, { ...profile, priceValidUntil: new Date(0) }).available()).toBe(false);
});
