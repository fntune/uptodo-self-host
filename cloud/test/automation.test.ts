import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { SharedCommand } from "@uptodo/protocol";
import type { MediaStore } from "../src/enrichment/media/store.js";
import { schemaScripts } from "../src/migrations.js";
import { database, type Database } from "../src/db.js";
import { SpendLedger } from "../src/automation/budget.js";
import { applyGrok, importedAnalysis, inspectGrok } from "../src/automation/grok.js";
import { syncBookmarks } from "../src/automation/bookmarks.js";
import { dueRoutine, routineHistory, runRoutines } from "../src/automation/routines.js";
import { XBookmarks, sealXCredentials } from "../src/automation/x.js";
import { SharedItems } from "../src/shared.js";
import { createApp } from "../src/routes.js";
import { passwordHash } from "../src/auth.js";
import { Media } from "../src/enrichment/media/attachments.js";

let postgres: PGlite | undefined;
let db: Database;
const captureKey = "test-capture-key";
beforeAll(async () => {
  const disposable = process.env.TEST_AUTOMATION_DATABASE_URL;
  if (disposable) {
    const url = new URL(disposable);
    if (url.hostname !== "127.0.0.1" || url.pathname !== "/uptodo_automation_fixture") {
      throw new Error("Automation PostgreSQL tests require the loopback database uptodo_automation_fixture");
    }
    db = database(disposable);
    for (const script of await schemaScripts()) {
      for (const statement of script.split(";").map(value => value.trim()).filter(Boolean)) await db.query(statement);
    }
    return;
  }
  const local = new PGlite();
  postgres = local;
  for (const script of await schemaScripts()) await local.exec(script);
  const transaction: Database["transaction"] = operation => local.transaction(tx => operation({
    query: async (text, params) => (await tx.query<Record<string, unknown>>(text, params)).rows,
  }));
  db = {
    query: async (text, params) => (await local.query<Record<string, unknown>>(text, params)).rows,
    transaction,
    batch: statements => transaction(async tx => {
      const results = [];
      for (const statement of statements) results.push(await tx.query(statement.text, statement.params));
      return results;
    }),
  };
}, 20_000);
afterAll(async () => { await postgres?.close(); });

it("keeps unknown usage reserved across the Kolkata month boundary and never admits a replay", async () => {
  const boundary = Date.UTC(new Date().getUTCFullYear() + 1, 10, 30, 18, 30);
  let now = new Date(boundary - 120_000);
  const ledger = new SpendLedger(db, () => now);
  const base = { workspace: "budget", provider: "fixture", priceVersion: "r1",
    priceValidUntil: new Date(boundary + 86_400_000) };
  const first = { ...base, attemptId: randomUUID(), maximumMicros: 30_000_000 };
  const second = { ...first, attemptId: randomUUID() };
  const accepted = await Promise.all([ledger.reserve(first), ledger.reserve(second)]);
  expect(accepted.filter(Boolean)).toHaveLength(1);
  const winner = accepted[0] ? first : second;
  expect(await ledger.reserve(winner)).toBe(false);
  const resolution = { workspace: winner.workspace, attemptId: winner.attemptId };
  await ledger.unresolved(resolution);
  now = new Date(boundary + 60_000);
  expect(await ledger.balance(base.workspace)).toEqual({
    settledMicros: 0, reservedMicros: 0, unresolvedMicros: 30_000_000, availableMicros: 20_000_000,
  });
  expect(await ledger.outstanding(base.workspace)).toEqual([
    expect.objectContaining({ attemptId: winner.attemptId, state: "unresolved" }),
  ]);
  await ledger.settle({ ...resolution, chargedMicros: 29_000_000, basis: "upperBound" });
  expect(await ledger.outstanding(base.workspace)).toEqual([
    expect.objectContaining({ attemptId: winner.attemptId, state: "settled", basis: "upperBound" }),
  ]);
  await ledger.settle({ ...resolution, chargedMicros: 20_000_000 });
  await ledger.settle({ ...resolution, chargedMicros: 20_000_000 });
  expect((await ledger.balance(base.workspace)).availableMicros).toBe(30_000_000);
  expect(await ledger.reserve({ ...second, attemptId: randomUUID(), priceValidUntil: now })).toBe(false);
});

function xConfig() {
  return {
    clientId: "fake-public-client", redirectUri: "http://127.0.0.1:3000/x-callback", encryptionKey: Buffer.alloc(32, 7),
    tariff: { priceVersion: "verified-test-rates", priceValidUntil: new Date(Date.now() + 86_400_000),
      identityMaximumMicros: 10_000, postMaximumMicros: 5_000 },
  };
}

it("exchanges a one-time read-only PKCE request and stores no plaintext credential", async () => {
  const workspace = "x-auth";
  const config = xConfig();
  let verifier = "";
  const http: typeof fetch = async (input, init) => {
    const url = new URL(input.toString());
    if (url.pathname === "/2/oauth2/token") {
      verifier = new URLSearchParams(String(init?.body)).get("code_verifier") ?? "";
      return Response.json({ access_token: "secret-access-token", refresh_token: "secret-refresh-token",
        token_type: "Bearer", expires_in: 7200, scope: "tweet.read users.read bookmark.read offline.access" });
    }
    expect(url.pathname).toBe("/2/users/me");
    return Response.json({ data: { id: "123456" } });
  };
  const x = new XBookmarks(db, config, http);
  const auth = new URL(await x.begin(workspace));
  const state = auth.searchParams.get("state");
  expect(auth.searchParams.get("scope")?.split(" ")).not.toContain("bookmark.write");
  const callback = `${config.redirectUri}?code=fixture&state=${state}`;
  await expect(x.finish("wrong-workspace", callback)).rejects.toThrow("credentials");
  expect(await x.finish(workspace, callback)).toBe("123456");
  expect(createHash("sha256").update(verifier).digest("base64url")).toBe(auth.searchParams.get("code_challenge"));
  await expect(x.finish(workspace, callback)).rejects.toThrow("credentials");
  const [row] = await db.query("SELECT credentials FROM cloud_x_connections WHERE workspace=$1", [workspace]);
  expect(row?.credentials).not.toContain("secret-access-token");
});

it("resumes after a failed page and preserves saved material when X is disconnected", async () => {
  const workspace = "x-resume";
  const account = "55555";
  const config = xConfig();
  let failing = true;
  let disconnectDuringPage: (() => Promise<void>) | undefined;
  const seen: Array<string | null> = [];
  const http: typeof fetch = async input => {
    const cursor = new URL(input.toString()).searchParams.get("pagination_token");
    seen.push(cursor);
    if (disconnectDuringPage) {
      await disconnectDuringPage();
      return Response.json({ data: [{ id: "300003", text: "Discard the in-flight result" }], meta: { result_count: 1 } });
    }
    if (!cursor) return Response.json({ data: [{ id: "300001", text: "First source" }],
      meta: { result_count: 1, next_token: "resume-page" } });
    if (failing) return new Response("down", { status: 503 });
    return Response.json({ data: [{ id: "300002", text: "Second source" }], meta: { result_count: 1 } });
  };
  const x = new XBookmarks(db, config, http);
  const encrypted = sealXCredentials({ accessToken: "test", refreshToken: "refresh", expiresAt: Date.now() + 300_000 },
    config.encryptionKey, workspace, account);
  await db.query("INSERT INTO cloud_x_connections(workspace,account_id,credentials,revision) VALUES($1,$2,$3,$4)",
    [workspace, account, encrypted, randomUUID()]);
  const input = { db, x, captureKey, workspace, kind: "daily", period: "2026-11-10" } satisfies Parameters<typeof syncBookmarks>[0];
  expect(await syncBookmarks(input)).toEqual({ state: "blocked", pages: 1, reason: "source" });
  failing = false;
  expect(await syncBookmarks(input)).toEqual({ state: "complete", pages: 2 });
  expect(await syncBookmarks(input)).toEqual({ state: "complete", pages: 2 });
  expect(seen).toEqual([null, "resume-page", "resume-page"]);
  expect(await db.query("SELECT id FROM cloud_items WHERE workspace=$1 AND NOT deleted", [workspace])).toHaveLength(2);
  const balance = await new SpendLedger(db).balance(workspace);
  expect(balance.unresolvedMicros).toBe(500_000);
  await x.disconnect(workspace);
  expect(await syncBookmarks(input)).toEqual({ state: "blocked", pages: 0, reason: "credentials" });
  await db.query("INSERT INTO cloud_x_connections(workspace,account_id,credentials,revision) VALUES($1,$2,$3,$4)",
    [workspace, account, encrypted, randomUUID()]);
  disconnectDuringPage = () => x.disconnect(workspace);
  expect(await syncBookmarks({ ...input, period: "2026-11-11" })).toEqual({ state: "blocked", pages: 0, reason: "credentials" });
  expect(await db.query("SELECT id FROM cloud_items WHERE workspace=$1 AND NOT deleted", [workspace])).toHaveLength(2);
});

it("imports a reviewed Grok manifest once, keeps private data local, and hides revoked analysis and digest titles", async () => {
  const workspace = "grok-fixture";
  const bytes = Buffer.from(JSON.stringify({ version: 1, source: "grok-bookmarked", archiveId: "fixture", entries: [
    { sourceId: "public", kind: "link", visibility: "cloud", title: "Visible item", url: "https://example.com/public",
      notes: [{ id: "note-1", text: "My Grok note" }], analysis: [{ text: "Old analysis" }],
      media: [{ path: "missing.jpg", sha256: "0".repeat(64), byteLength: 15, mediaType: "image/jpeg" }] },
    { sourceId: "private", kind: "link", title: "Must stay local", url: "https://private.example.com/" },
    { sourceId: "topic", kind: "topic", visibility: "cloud", title: "Reference" },
    { sourceId: "public-edge", kind: "relation", visibility: "cloud", from: "public", to: "topic" },
    { sourceId: "private-edge", kind: "relation", visibility: "cloud", from: "private", to: "public" },
  ] }));
  const inspected = await inspectGrok(bytes);
  expect(inspected.report).toMatchObject({ inputEntries: 5, cloudCandidates: 3, retainedPrivate: 1,
    unresolvedRelations: 1, mediaMissingOrUnverified: 1 });
  const input = { db, captureKey, workspace, bytes, confirmedHash: inspected.report.manifestHash };
  await expect(applyGrok({ ...input, confirmedHash: "0".repeat(64) })).rejects.toThrow("differs");
  await applyGrok(input);
  await applyGrok(input);
  const rows = await db.query("SELECT id,kind,fields,version FROM cloud_items WHERE workspace=$1 AND NOT deleted", [workspace]);
  expect(rows).toHaveLength(3);
  expect(JSON.stringify(rows)).not.toContain("Must stay local");
  expect(await db.query("SELECT id FROM cloud_capture_occurrences WHERE workspace=$1", [workspace])).toHaveLength(2);
  const resource = rows.find(row => row.kind === "resource");
  const item = String(resource?.id);
  expect(await importedAnalysis(db, workspace, item)).toHaveLength(1);
  const now = new Date("2026-11-10T06:00:00Z");
  await db.query("UPDATE cloud_items SET updated_at=$2 WHERE workspace=$1", [workspace, now.toISOString()]);
  const scheduled = { db, captureKey, workspace, now };
  expect(await runRoutines(scheduled)).toContain("kb-maintenance");
  expect(await runRoutines(scheduled)).toEqual([]);
  expect(JSON.stringify(await routineHistory(db, workspace))).toContain("Visible item");
  await new SharedItems(db, workspace, captureKey).command(SharedCommand.parse({
    version: 2, op: "delete", commandId: randomUUID(), itemId: item, grantEpoch: 1, baseVersion: Number(resource?.version),
  }));
  expect(await importedAnalysis(db, workspace, item)).toHaveLength(0);
  expect(await db.query("SELECT import_id FROM cloud_grok_analysis WHERE workspace=$1", [workspace])).toHaveLength(0);
  expect(JSON.stringify(await routineHistory(db, workspace))).not.toContain("Visible item");
  expect(dueRoutine("kb-maintenance", new Date("2026-11-09T04:29:59Z")).date).toBe("2026-11-06");
});

it("uploads only verified cloud originals and resumes staged bytes without a second PUT", async () => {
  const workspace = "grok-media-fixture";
  const directory = await mkdtemp(join(tmpdir(), "uptodo-grok-originals-"));
  const mediaDirectory = join(directory, "originals");
  const objects = new Map<string, Buffer>();
  const puts: string[] = [];
  const issued: string[] = [];
  const server = createServer(async (request, response) => {
    const key = request.url?.slice(1);
    if (!key || request.method !== "PUT" || request.headers["content-type"] !== "text/plain" ||
      !issued.includes(key) || objects.has(key)) {
      response.writeHead(409).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    objects.set(key, Buffer.concat(chunks));
    puts.push(key);
    response.writeHead(201).end();
  });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback server");
    const origin = `http://127.0.0.1:${address.port}`;
    let interrupted = false;
    const store: MediaStore = {
      async authorizeUpload({ storageKey, mediaType }) {
        issued.push(storageKey);
        return { url: `${origin}/${storageKey}`, headers: { "Content-Type": mediaType } };
      },
      async open(key) {
        const data = objects.get(key);
        if (!data) return;
        if (key === puts[0] && !interrupted) {
          interrupted = true;
          throw new Error("The first finalize request was interrupted");
        }
        return { body: new Blob([new Uint8Array(data)]).stream(), byteLength: data.byteLength, etag: key };
      },
      async remove(key) { objects.delete(key); },
    };
    await mkdir(mediaDirectory);
    const assets = {
      "verified.txt": "Verified cloud bytes",
      "another.txt": "Another cloud original",
      "private.txt": "Private bytes",
      "unknown.txt": "Unclassified bytes",
      "mismatch.txt": "Changed local bytes",
    };
    for (const [path, value] of Object.entries(assets)) await writeFile(join(mediaDirectory, path), value);
    await writeFile(join(directory, "outside.txt"), "Outside the archive");
    await symlink(join(directory, "outside.txt"), join(mediaDirectory, "escaped.txt"));
    const asset = (path: string, value: string) => ({ path, mediaType: "text/plain", byteLength: Buffer.byteLength(value),
      sha256: createHash("sha256").update(value).digest("hex") });
    const bytes = Buffer.from(JSON.stringify({ version: 1, source: "grok-bookmarked", archiveId: "originals-fixture", entries: [
      { sourceId: "cloud", kind: "link", visibility: "cloud", url: "https://example.com/cloud-originals", media: [
        asset("verified.txt", assets["verified.txt"]), asset("another.txt", assets["another.txt"]),
        asset("mismatch.txt", "Reviewed file bytes"), asset("escaped.txt", "Outside the archive"),
      ] },
      { sourceId: "private", kind: "link", visibility: "private", url: "https://example.com/private-originals",
        media: [asset("private.txt", assets["private.txt"])] },
      { sourceId: "unknown", kind: "link", url: "https://example.com/unknown-originals",
        media: [asset("unknown.txt", assets["unknown.txt"])] },
    ] }));
    const { report } = await inspectGrok(bytes, mediaDirectory);
    expect(report).toMatchObject({ mediaVerified: 4, mediaMissingOrUnverified: 2 });
    const input = { db, captureKey, workspace, bytes, confirmedHash: report.manifestHash, mediaDirectory };
    const media = new Media(db, store);
    await expect(applyGrok({ ...input, media, confirmedHash: "0".repeat(64) })).rejects.toThrow("differs");
    expect(issued).toHaveLength(0);
    expect(await applyGrok(input)).toMatchObject({ originals: { deferred: 4 } });
    expect(issued).toHaveLength(0);
    expect(await applyGrok({ ...input, media })).toMatchObject({ originals: { uploaded: 1, retryable: 1, unverified: 2 } });
    expect(issued).toHaveLength(2);
    const receipts = () => db.query(`SELECT request_id,attachment_id,occurrence_id FROM cloud_media_occurrences
      WHERE workspace=$1 ORDER BY request_id`, [workspace]);
    const initial = await receipts();
    expect(initial).toHaveLength(2);
    expect(await applyGrok({ ...input, media: new Media(db, store) })).toMatchObject({
      originals: { uploaded: 0, reused: 2, retryable: 0, unverified: 2 },
    });
    expect(await receipts()).toEqual(initial);
    expect(puts).toHaveLength(2);
    expect([...objects.values()].map(data => data.toString())).toEqual([assets["verified.txt"], assets["another.txt"]]);
    expect(await db.query("SELECT id FROM cloud_media WHERE workspace=$1 AND state='ready'", [workspace])).toHaveLength(2);
    const [link, ...otherItems] = await db.query("SELECT id,version FROM cloud_items WHERE workspace=$1 AND NOT deleted", [workspace]);
    expect(otherItems).toHaveLength(0);
    await new SharedItems(db, workspace, captureKey).command(SharedCommand.parse({
      version: 2, op: "delete", commandId: randomUUID(), itemId: link?.id, grantEpoch: 1, baseVersion: Number(link?.version),
    }));
    expect(await applyGrok({ ...input, media })).toMatchObject({ fenced: 1, originals: { uploaded: 0, reused: 0 } });
    expect(issued).toHaveLength(3);
    expect(puts).toHaveLength(2);
    for (const [path, value] of Object.entries(assets)) expect(await readFile(join(mediaDirectory, path), "utf8")).toBe(value);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { force: true, recursive: true });
  }
});

it("serves automation only to a credential for the selected workspace", async () => {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback server");
    const origin = `http://127.0.0.1:${address.port}`;
    const password = "fixture-owner-automation-password";
    server.on("request", createApp(db, { origin, passwordHash: passwordHash(password), cronSecret: "fixture-cron",
      captureV2Key: captureKey }));
    expect((await fetch(`${origin}/api/v2/automation/runs`)).status).toBe(401);
    const session = await fetch(`${origin}/api/session`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspace: "automation-read-fixture", password }) });
    expect(session.ok).toBe(true);
    const { token } = await session.json();
    const headers = { Authorization: `Bearer ${token}` };
    expect(await (await fetch(`${origin}/api/v2/automation/runs`, { headers })).json()).toEqual({ runs: [] });
    expect(await (await fetch(`${origin}/api/v2/automation/spend`, { headers })).json()).toMatchObject({ availableMicros: 50_000_000 });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
