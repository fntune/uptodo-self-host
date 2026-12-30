import { schemaScripts } from "../src/migrations.js";
import { Processing, destination } from "../src/hosting/processing.js";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import type { MediaStore } from "../src/enrichment/media/store.js";
import { database, type Connection, type Database } from "../src/db.js";
import { Evidence } from "../src/enrichment/evidence.js";
import { fetchPublic, isPublicAddress, resolvePublicAddress, type PublicFetcher } from "../src/enrichment/fetch.js";
import { EnrichmentJobs } from "../src/enrichment/jobs.js";
import { readArticle, retrieveSource } from "../src/enrichment/sources.js";
import { processNext } from "../src/enrichment/worker.js";
import { Media, uploadIntent } from "../src/enrichment/media/attachments.js";
import { maintain } from "../src/routes.js";
import { MediaJobs } from "../src/enrichment/media/analysis.js";
import { configuredDocuments } from "../src/enrichment/media/document.js";
import { configuredTranscript, transcribe } from "../src/enrichment/media/transcribe.js";
import { SpendLedger } from "../src/automation/budget.js";

const html = `<!doctype html><html><head>
  <title>Checkpoint field notes</title><meta property="og:description" content="Field observations">
  <script>window.privateFakeData = "Invisible canary";</script></head><body><nav>Primary menu</nav>
  <article><h1>Checkpoint field notes</h1>
  <p>The observatory logged a distinctive meteor with a green trail across the northern sky, which persisted for more than five seconds.</p>
  <p>The observers compared the independent time records to establish that the report was a new event.</p>
  </article></body></html>`;

it("blocks special IP addresses and mixed DNS responses before connecting", async () => {
  for (const ip of ["0.0.0.0", "127.1.2.3", "10.2.3.4", "100.64.2.3", "169.254.169.254",
    "192.168.0.1", "198.19.5.8", "224.0.0.1", "::1", "::ffff:8.8.8.8", "64:ff9b::a00:1", "fd00::1",
    "2001:db8::1", "2002:7f00:1::1", "3fff::1"]) {
    expect(isPublicAddress(ip), ip).toBe(false);
  }
  expect(isPublicAddress("93.184.216.34")).toBe(true);
  expect(isPublicAddress("2606:4700::1111")).toBe(true);
  for (const url of ["http://0x7f000001/", "https://[::ffff:127.0.0.1]/", "http://169.254.169.254/"]) {
    await expect(fetchPublic(new URL(url), "text/html")).rejects.toMatchObject({ reason: "blockedAddress" });
  }
  await expect(fetchPublic(new URL("https://user:pass@example.com/"), "text/html")).rejects.toMatchObject({ reason: "invalidAddress" });
  await expect(resolvePublicAddress(new URL("https://example.com"), new AbortController().signal, async () => [
    { address: "93.184.216.34", family: 4 }, { address: "127.0.0.1", family: 4 },
  ])).rejects.toMatchObject({ reason: "blockedAddress" });
});

it("extracts safe article text and keeps social coverage preview-only", () => {
  const result = readArticle(html, false);
  expect(result).toMatchObject({ kind: "finished", evidence: {
    body: expect.stringContaining("distinctive meteor"),
    coverage: { kind: "sourceText", truncated: false },
  } });
  expect(JSON.stringify(result)).not.toContain("Invisible canary");
  expect(readArticle(html, true)).toMatchObject({
    kind: "finished", evidence: { body: "", coverage: { kind: "metadata", reason: "previewOnly" } },
  });
});

it("retrieves only the requested public GitHub file lines and respects provider backoff", async () => {
  const fetcher: PublicFetcher = async url => {
    expect(url.href).toBe("https://api.github.com/repos/owner/repo/contents/README.md?ref=stable");
    return { status: 200, contentType: "application/json", body: JSON.stringify({
      content: Buffer.from("omitted\nretained\nvisible\nignored").toString("base64"), encoding: "base64",
    }) };
  };
  await expect(retrieveSource("https://github.com/owner/repo/blob/stable/README.md#L2-L3", fetcher)).resolves.toMatchObject({
    kind: "finished", evidence: { body: "retained\nvisible", coverage: { kind: "sourceText", location: "#L2-L3" } },
  });
  await expect(retrieveSource("https://example.com", async () => ({
    status: 429, contentType: "text/html", body: "", retryAfter: "120",
  }))).resolves.toEqual({ kind: "retry", reason: "rateLimited", delaySeconds: 120 });
});

let db: Database;
let postgres: PGlite | undefined;

beforeAll(async () => {
  const schemas = await schemaScripts();
  if (process.env.UPTODO_ENRICHMENT_TEST_DATABASE_URL) {
    db = database(process.env.UPTODO_ENRICHMENT_TEST_DATABASE_URL);
    for (const schema of schemas) {
      for (const statement of schema.split(";").map(value => value.trim()).filter(Boolean)) await db.query(statement);
    }
  } else {
    const instance = new PGlite();
    postgres = instance;
    for (const schema of schemas) await instance.exec(schema);
    const transaction: Database["transaction"] = operation => instance.transaction(tx => operation({
      query: async (text, params) => (await tx.query<Record<string, unknown>>(text, params)).rows,
    }));
    db = {
      query: async (text, params) => (await instance.query<Record<string, unknown>>(text, params)).rows,
      transaction,
      batch: statements => transaction(async (connection: Connection) => {
        const result = [];
        for (const { text, params } of statements) result.push(await connection.query(text, params));
        return result;
      }),
    };
  }
}, 20_000);

afterAll(async () => { await postgres?.close(); });

async function queued() {
  const workspace = randomUUID();
  const item = "public-resource";
  const url = "https://example.com/article";
  await db.batch([
    {
      text: "INSERT INTO cloud_items(workspace,id,kind,fields) VALUES($1,$2,'resource',$3::jsonb)",
      params: [workspace, item, JSON.stringify({ title: "Imported resource", url })],
    },
    {
      text: "INSERT INTO cloud_grants(workspace,item_id,epoch,state,change_cursor) VALUES($1,$2,1,'active',1)",
      params: [workspace, item],
    },
    {
      text: "INSERT INTO cloud_enrichment_jobs(workspace,item_id,epoch,source_url) VALUES($1,$2,1,$3)",
      params: [workspace, item, url],
    },
  ]);
  return { workspace, item, url };
}

it("publishes immutable article evidence with searchable distinct capture notes", async () => {
  const { workspace, item, url } = await queued();
  const jobs = new EnrichmentJobs(db);
  const evidence = new Evidence(db);
  const occurrence = randomUUID();
  await db.query("INSERT INTO cloud_capture_occurrences(workspace,id,item_id,payload) VALUES($1,$2,$3,$4::jsonb)", [
    workspace, occurrence, item, JSON.stringify({ userNote: "Personal annotation for my research", url }),
  ]);
  const read = async (source: string) => {
    expect(source).toBe(url);
    return readArticle(html, false);
  };
  expect(await processNext(jobs, undefined, read)).toBe(true);
  const complete = await jobs.status(workspace, item);
  expect(complete?.state).toBe("complete");
  if (!complete?.evidenceId) throw new Error("Missing stored evidence");
  expect(await evidence.get(workspace, complete.evidenceId)).toMatchObject({ resourceId: item, sourceUrl: url });
  expect(await evidence.get("different-workspace", complete.evidenceId)).toBeUndefined();
  expect(await evidence.search(workspace, "meteor")).toEqual([
    expect.objectContaining({ resourceId: item, evidenceId: complete.evidenceId, snippet: expect.stringContaining("meteor") }),
  ]);
  expect(await evidence.search(workspace, "annotation")).toEqual([
    expect.objectContaining({ resourceId: item, occurrenceId: occurrence }),
  ]);
  expect(await jobs.requeue(workspace, item)).toBe(true);
  expect(await processNext(jobs, undefined, read)).toBe(true);
  expect((await jobs.status(workspace, item))?.evidenceId).toBe(complete.evidenceId);
  await db.query("UPDATE cloud_grants SET epoch=2,state='revoked' WHERE workspace=$1 AND item_id=$2", [workspace, item]);
  expect(await evidence.get(workspace, complete.evidenceId)).toBeUndefined();
  expect(await evidence.search(workspace, "meteor")).toEqual([]);
  expect(await evidence.search(workspace, "annotation")).toEqual([]);
  expect(await jobs.requeue(workspace, item)).toBe(false);
});

it("reclaims expired work and fences stale leases and revocation", async () => {
  const { workspace, item } = await queued();
  const jobs = new EnrichmentJobs(db);
  const [first, empty] = await Promise.all([jobs.claim(), jobs.claim()]);
  const claimed = first ?? empty;
  if (!claimed) throw new Error("Missing first lease");
  expect([first, empty].filter(Boolean)).toHaveLength(1);
  expect(await jobs.authorized(claimed)).toBe(true);
  await db.query("UPDATE cloud_enrichment_jobs SET lease_until=now()-interval '1 minute' WHERE id=$1", [claimed.id]);
  const replacement = await jobs.claim();
  if (!replacement) throw new Error("Missing replacement lease");
  expect(replacement.attempt).toBe(2);
  expect(await jobs.settle(claimed, readArticle(html, false))).toBe(false);
  await db.query("UPDATE cloud_grants SET epoch=2,state='revoked' WHERE workspace=$1 AND item_id=$2", [workspace, item]);
  expect(await jobs.authorized(replacement)).toBe(false);
  expect(await jobs.settle(replacement, readArticle(html, false))).toBe(false);
  expect(await db.query("SELECT id FROM cloud_evidence WHERE workspace=$1", [workspace])).toEqual([]);
});

it("honors an upstream retry window", async () => {
  const { workspace, item } = await queued();
  const jobs = new EnrichmentJobs(db);
  const job = await jobs.claim();
  if (!job) throw new Error("Missing lease");
  expect(await jobs.settle(job, { kind: "retry", reason: "rateLimited", delaySeconds: 600 })).toBe(true);
  expect(await jobs.requeue(workspace, item)).toBe(false);
  expect(await jobs.claim()).toBeUndefined();
  expect(await jobs.status(workspace, item)).toMatchObject({ state: "retryable", reason: "rateLimited" });
});

it("keeps uploaded bytes quarantined until verified and fences ordinary reads during preservation", async () => {
  const { workspace, item } = await queued();
  const occurrenceId = randomUUID();
  await db.query("INSERT INTO cloud_capture_occurrences(workspace,id,item_id,payload) VALUES($1,$2,$3,'{}'::jsonb)",
    [workspace, occurrenceId, item]);
  const objects = new Map<string, Uint8Array>();
  const issued: string[] = [];
  const store: MediaStore = {
    async authorizeUpload({ storageKey }) {
      issued.push(storageKey);
      return { url: "https://upload.example.com", headers: {} };
    },
    async open(key) {
      const data = objects.get(key);
      if (!data) return;
      return {
        byteLength: data.byteLength, etag: createHash("sha256").update(data).digest("hex"),
        body: new ReadableStream({ start(controller) { controller.enqueue(data); controller.close(); } }),
      };
    },
    async remove(key) { objects.delete(key); },
  };
  const bytes = new TextEncoder().encode("Original private-store bytes");
  const media = new Media(db, store);
  const id = randomUUID();
  const request = uploadIntent.parse({ itemId: item, grantEpoch: 1, occurrenceId,
    attachment: { id, role: "original", mediaType: "text/plain", byteLength: bytes.byteLength,
      contentHash: createHash("sha256").update(bytes).digest("hex") } });
  const granted = await media.authorize(workspace, request);
  expect(granted).toMatchObject({ state: "staged", attachment: { id } });
  const [key] = issued;
  if (!key) throw new Error("Missing upload key");
  expect(JSON.stringify(granted)).not.toContain(key);
  expect(await media.download(workspace, id, new AbortController().signal)).toBeUndefined();
  expect(await media.finalize(workspace, id)).toBeUndefined();
  objects.set(key, bytes);
  expect(await media.finalize(workspace, id)).toEqual(request.attachment);
  expect(await media.authorize(workspace, request)).toEqual({ state: "ready", attachment: request.attachment });
  expect(await media.download("wrong-workspace", id, new AbortController().signal)).toBeUndefined();
  const preservationId = randomUUID();
  await db.query("UPDATE cloud_grants SET epoch=2,state='revoking',frozen_version=1,preservation_id=$3 WHERE workspace=$1 AND item_id=$2",
    [workspace, item, preservationId]);
  expect(await media.download(workspace, id, new AbortController().signal)).toBeUndefined();
  expect(await media.download(workspace, id, new AbortController().signal, randomUUID())).toBeUndefined();
  const preserved = await media.download(workspace, id, new AbortController().signal, preservationId);
  expect(preserved?.manifest).toEqual(request.attachment);
  expect(await new Response(preserved?.body).text()).toBe("Original private-store bytes");
  await expect(media.authorize(workspace, request)).rejects.toMatchObject({ status: 404 });
  await db.query(`UPDATE cloud_media SET state='erasing',issued_until=now()-interval '1 minute' WHERE workspace=$1 AND id=$2`,
    [workspace, id]);
  await maintain(db, undefined, store);
  expect(objects.size).toBe(0);
  expect(await media.download(workspace, id, new AbortController().signal, preservationId)).toBeUndefined();
});

const transcriptEnv = {
  UPTODO_TRANSCRIPTION_ENDPOINT: "https://transcribe.example.com/v1/audio/transcriptions",
  UPTODO_TRANSCRIPTION_KEY: "fixture",
  UPTODO_TRANSCRIPTION_MODEL: "fixture-transcribe",
  UPTODO_TRANSCRIPTION_PRICE_VERSION: "fixture-2026-11",
  UPTODO_TRANSCRIPTION_PRICE_VALID_UNTIL: "2099-11-30T00:00:00Z",
  UPTODO_TRANSCRIPTION_MAX_MICROS_PER_SEGMENT: "500",
};

it("reserves spending before a paid call and holds ambiguous charges", async () => {
  const profile = configuredTranscript(transcriptEnv);
  if (!profile) throw new Error("Missing transcription profile");
  const workspace = randomUUID();
  const ledger = new SpendLedger(db);
  const signal = new AbortController().signal;
  const segment = { durationMs: 1000, wav: Buffer.alloc(32_044) };
  const successful = await transcribe(ledger, profile, { workspace, attemptId: randomUUID() }, segment,
    async () => true, signal, async (_url, request) => {
      expect((await ledger.balance(workspace)).reservedMicros).toBe(500);
      expect(request?.redirect).toBe("error");
      return Response.json({ text: "Transcript source" }, { headers: { "x-request-id": "provider-fixture" } });
    });
  expect(successful).toEqual({ kind: "transcript", text: "Transcript source" });
  expect((await ledger.balance(workspace)).settledMicros).toBe(500);
  await expect(transcribe(ledger, profile, { workspace, attemptId: randomUUID() }, segment,
    async () => true, signal, async () => { throw new Error("Network lost"); })).resolves.toEqual({ kind: "unavailable" });
  expect((await ledger.balance(workspace)).unresolvedMicros).toBe(500);
  await expect(transcribe(ledger, { ...profile, priceValidUntil: new Date(0) }, { workspace, attemptId: randomUUID() },
    segment, async () => true, signal, async () => { throw new Error("An expired price must never send"); }))
    .resolves.toEqual({ kind: "budget" });
});

const ffmpegReady = spawnSync("ffmpeg", ["-version"], { timeout: 5000 }).status === 0;
it.skipIf(!ffmpegReady)("decodes a local audio segment and publishes a bounded searchable citation", async () => {
  const profile = configuredTranscript(transcriptEnv);
  if (!profile) throw new Error("Missing transcription profile");
  const { workspace, item } = await queued();
  const id = randomUUID(), occurrenceId = randomUUID();
  await db.query("INSERT INTO cloud_capture_occurrences(workspace,id,item_id,payload) VALUES($1,$2,$3,'{}'::jsonb)",
    [workspace, occurrenceId, item]);
  const wav = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
    "-ac", "1", "-ar", "16000", "-f", "wav", "pipe:1"], { timeout: 5000 });
  if (wav.status !== 0 || !wav.stdout.length) throw new Error("Fixture audio unavailable");
  const bytes = new Uint8Array(wav.stdout);
  const media = new Media(db, {
    async authorizeUpload() { return { url: "https://upload.example.com", headers: {} }; },
    async open() {
      return { byteLength: bytes.byteLength, etag: "audio-fixture",
        body: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }) };
    },
    async remove() {},
  });
  const request = uploadIntent.parse({ itemId: item, grantEpoch: 1, occurrenceId, attachment: {
    id, role: "original", mediaType: "audio/wav", byteLength: bytes.byteLength,
    contentHash: createHash("sha256").update(bytes).digest("hex"),
  } });
  await media.authorize(workspace, request);
  expect(await media.finalize(workspace, id)).toEqual(request.attachment);
  const providers = [destination("Transcription", profile)];
  await new Processing(db, providers).set(workspace, { aiEnabled: true, providers });
  const jobs = new MediaJobs(db, media, { transcription: profile }, async (_url, init) => {
    expect(init?.body instanceof FormData).toBe(true);
    return Response.json({ text: "Recorded audio citation canary" });
  });
  expect(await jobs.processNext(new AbortController().signal)).toBe(true);
  const evidence = new Evidence(db);
  const matches = await evidence.search(workspace, "canary");
  expect(matches[0]).toMatchObject({ resourceId: item, coverage: {
    kind: "transcript", attachmentId: id, startMs: 0, endMs: 1000, limited: false,
  } });
  expect(await jobs.processNext(new AbortController().signal)).toBe(false);
  await db.query("UPDATE cloud_grants SET epoch=2,state='revoked' WHERE workspace=$1 AND item_id=$2", [workspace, item]);
  expect(await evidence.search(workspace, "canary")).toEqual([]);
});

it.skipIf(!ffmpegReady)("reads a long original once for every transcript segment and removes the copy when done", async () => {
  const profile = configuredTranscript(transcriptEnv);
  if (!profile) throw new Error("Missing transcription profile");
  const { workspace, item } = await queued();
  const id = randomUUID(), occurrenceId = randomUUID();
  await db.query("INSERT INTO cloud_capture_occurrences(workspace,id,item_id,payload) VALUES($1,$2,$3,'{}'::jsonb)",
    [workspace, occurrenceId, item]);
  const wav = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=70",
    "-ac", "1", "-ar", "16000", "-f", "wav", "pipe:1"], { timeout: 10000, maxBuffer: 8 * 1024 * 1024 });
  if (wav.status !== 0 || !wav.stdout.length) throw new Error("Fixture audio unavailable");
  const bytes = new Uint8Array(wav.stdout);
  let opened = 0, sent = 0;
  const media = new Media(db, {
    async authorizeUpload() { return { url: "https://upload.example.com", headers: {} }; },
    async open() {
      opened++;
      return { byteLength: bytes.byteLength, etag: "long-audio",
        body: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }) };
    },
    async remove() {},
  });
  const request = uploadIntent.parse({ itemId: item, grantEpoch: 1, occurrenceId, attachment: {
    id, role: "original", mediaType: "audio/wav", byteLength: bytes.byteLength,
    contentHash: createHash("sha256").update(bytes).digest("hex"),
  } });
  await media.authorize(workspace, request);
  await media.finalize(workspace, id);
  opened = 0;
  const scratch = async () => (await readdir(tmpdir())).filter(name => name.startsWith("uptodo-original-"));
  const before = await scratch();
  const providers = [destination("Transcription", profile)];
  await new Processing(db, providers).set(workspace, { aiEnabled: true, providers });
  const jobs = new MediaJobs(db, media, { transcription: profile }, async () => Response.json({ text: `Segment ${++sent}` }));
  const signal = new AbortController().signal;
  expect(await jobs.processNext(signal)).toBe(true);
  expect((await scratch()).length).toBe(before.length + 1);
  expect(await jobs.processNext(signal)).toBe(true);
  expect(await jobs.processNext(signal)).toBe(false);
  expect([opened, sent]).toEqual([1, 2]);
  expect(await scratch()).toEqual(before);
  const coverage = await db.query("SELECT coverage FROM cloud_evidence WHERE workspace=$1 ORDER BY coverage->>'startMs'", [workspace]);
  expect(coverage.map(row => row.coverage)).toMatchObject([{ startMs: 0, endMs: 60000 }, { startMs: 60000, endMs: 70000 }]);
});

it.skipIf(!ffmpegReady)("keeps verified copies across interleaved transcript jobs and removes them when the jobs end", async () => {
  const profile = configuredTranscript(transcriptEnv);
  if (!profile) throw new Error("Missing transcription profile");
  const wav = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=130",
    "-ac", "1", "-ar", "16000", "-f", "wav", "pipe:1"], { timeout: 10000, maxBuffer: 8 * 1024 * 1024 });
  if (wav.status !== 0 || !wav.stdout.length) throw new Error("Fixture audio unavailable");
  const bytes = new Uint8Array(wav.stdout);
  const opened = new Map<string, number>();
  const media = new Media(db, {
    async authorizeUpload() { return { url: "https://upload.example.com", headers: {} }; },
    async open(storageKey) {
      opened.set(storageKey, (opened.get(storageKey) ?? 0) + 1);
      return { byteLength: bytes.byteLength, etag: "interleaved-audio",
        body: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }) };
    },
    async remove() {},
  });
  const workspaces: string[] = [], attachments: string[] = [];
  for (let index = 0; index < 2; index++) {
    const { workspace, item } = await queued();
    workspaces.push(workspace);
    const occurrenceId = randomUUID();
    await db.query("INSERT INTO cloud_capture_occurrences(workspace,id,item_id,payload) VALUES($1,$2,$3,'{}'::jsonb)",
      [workspace, occurrenceId, item]);
    const request = uploadIntent.parse({ itemId: item, grantEpoch: 1, occurrenceId, attachment: {
      id: randomUUID(), role: "original", mediaType: "audio/wav", byteLength: bytes.byteLength,
      contentHash: createHash("sha256").update(bytes).digest("hex"),
    } });
    await media.authorize(workspace, request);
    await media.finalize(workspace, request.attachment.id);
    await db.query("INSERT INTO cloud_media_jobs(workspace,attachment_id) VALUES($1,$2)", [workspace, request.attachment.id]);
    attachments.push(request.attachment.id);
  }
  opened.clear();
  const scratch = async () => (await readdir(tmpdir())).filter(name => name.startsWith("uptodo-original-"));
  const before = await scratch();
  let sent = 0;
  const providers = [destination("Transcription", profile)];
  await Promise.all(workspaces.map(id => new Processing(db, providers).set(id, { aiEnabled: true, providers })));
  const jobs = new MediaJobs(db, media, { transcription: profile }, async () => Response.json({ text: `Segment ${++sent}` }));
  const signal = new AbortController().signal;
  const claimed: string[] = [];
  while (await jobs.processNext(signal)) {
    const [row] = await db.query(`SELECT attachment_id FROM cloud_media_jobs WHERE attachment_id=ANY($1::uuid[])
      ORDER BY available_at DESC LIMIT 1`, [attachments]);
    const last = String(row?.attachment_id);
    claimed.push(last);
    await db.query(`UPDATE cloud_media_jobs SET available_at=CASE WHEN attachment_id=$2::uuid THEN now() ELSE now()-interval '1 minute' END
      WHERE attachment_id=ANY($1::uuid[]) AND state='queued'`, [attachments, last]);
    expect((await scratch()).length - before.length).toBeLessThanOrEqual(2);
  }
  expect(sent).toBe(6);
  expect(claimed.slice(0, 4)).toEqual([claimed[0], claimed[1], claimed[0], claimed[1]]);
  expect(claimed[0]).not.toBe(claimed[1]);
  expect([...opened.values()]).toEqual([1, 1]);
  expect(await scratch()).toEqual(before);
});

function textPdf(pageText: string[]) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>", "",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  const pages = pageText.map(text => {
    const page = objects.length + 1;
    const stream = `BT /F1 14 Tf 72 730 Td (${text}) Tj ET\n`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${page + 1} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
    );
    return `${page} 0 R`;
  });
  objects[1] = `<< /Type /Pages /Kids [${pages.join(" ")}] /Count ${pages.length} >>`;
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return String(offset).padStart(10, "0") + " 00000 n \n";
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join("")}`;
  return Buffer.from(`${pdf}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

async function attachDocument(bytes: Uint8Array, mediaType: string, role: "original" | "screenshot") {
  const { workspace, item } = await queued();
  const id = randomUUID(), occurrenceId = randomUUID();
  await db.query("INSERT INTO cloud_capture_occurrences(workspace,id,item_id,payload) VALUES($1,$2,$3,'{}'::jsonb)",
    [workspace, occurrenceId, item]);
  const media = new Media(db, {
    async authorizeUpload() { return { url: "https://upload.example.com", headers: {} }; },
    async open() {
      return { byteLength: bytes.byteLength, etag: "document-fixture",
        body: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }) };
    },
    async remove() {},
  });
  const request = uploadIntent.parse({ itemId: item, grantEpoch: 1, occurrenceId, attachment: {
    id, role, mediaType, byteLength: bytes.byteLength,
    contentHash: createHash("sha256").update(bytes).digest("hex"),
  } });
  await media.authorize(workspace, request);
  expect(await media.finalize(workspace, id)).toEqual(request.attachment);
  const documents = configuredDocuments({ UPTODO_EXTRACT_DOCUMENTS: "1" });
  const jobs = new MediaJobs(db, media, { documents }, async () => { throw new Error("Local extraction sent a provider request"); });
  expect(await jobs.processNext(new AbortController().signal)).toBe(true);
  return { workspace, item, id };
}

const pdfReady = spawnSync("pdftotext", ["-v"], { timeout: 5000 }).status === 0;
it.skipIf(!pdfReady)("makes PDF text searchable within the 25-page attachment coverage limit", async () => {
  const pages = Array.from({ length: 25 }, () => "Portable seismograph evidence");
  const { workspace, item, id } = await attachDocument(textPdf([...pages, "Beyondlimit"]), "application/pdf", "original");
  const evidence = new Evidence(db);
  expect((await evidence.search(workspace, "seismograph"))[0]).toMatchObject({
    resourceId: item, coverage: { kind: "pdfText", attachmentId: id, pageLimit: 25 },
  });
  expect(await evidence.search(workspace, "Beyondlimit")).toEqual([]);
  expect((await new SpendLedger(db).balance(workspace)).reservedMicros).toBe(0);
});

const ocrLanguages = spawnSync("tesseract", ["--list-langs"], { timeout: 5000, encoding: "utf8" });
const ocrReady = ocrLanguages.status === 0 && /(^|\n)eng(\r?\n|$)/.test(ocrLanguages.stdout);
it.skipIf(!ocrReady)("cites OCR from a screenshot and hides it when its attachment is erased", async () => {
  const fixture = await readFile(new URL("./fixtures/document-ocr.png", import.meta.url));
  const { workspace, item, id } = await attachDocument(fixture, "image/png", "screenshot");
  const evidence = new Evidence(db);
  const [match] = await evidence.search(workspace, "observatory");
  expect(match).toMatchObject({ resourceId: item, coverage: { kind: "ocr", attachmentId: id, language: "eng" } });
  if (!match?.evidenceId) throw new Error("Missing OCR evidence");
  expect(await evidence.get(workspace, match.evidenceId)).toMatchObject({ body: "OBSERVATORY EVIDENCE" });
  await db.query("UPDATE cloud_media SET state='erasing' WHERE workspace=$1 AND id=$2", [workspace, id]);
  expect(await evidence.search(workspace, "observatory")).toEqual([]);
  expect(await evidence.get(workspace, match.evidenceId)).toBeUndefined();
});
