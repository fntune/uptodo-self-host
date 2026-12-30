import { createHash, createHmac } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { CloudLinkCapture, ID, type CloudCaptureReceipt } from "@uptodo/protocol";
import type { Database } from "../db.js";
import { itemRead } from "../d1/item-write.js";
import { d1Json } from "../d1/items.js";
import { CaptureConflict, captureLink } from "../capture.js";
import { MediaConflict, uploadIntent, type Media } from "../enrichment/media/attachments.js";
import { Conflict, Items, workspaceWriteLock } from "../items.js";
import { deterministicId } from "./identity.js";

const text = z.string().refine(value => !/[\u0000\ud800-\udfff]/u.test(value));
const label = z.string().min(1).max(200);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const provenance = z.object({ sourceId: label, visibility: z.enum(["cloud", "private", "unknown"]).default("unknown") });
const time = z.iso.datetime({ offset: true });
const media = z.strictObject({ path: label, sha256: digest, byteLength: z.number().int().nonnegative(), mediaType: label });
const analysis = z.strictObject({ text: text.max(100_000), createdAt: time.optional(),
  coverage: z.enum(["unknown", "preview", "partial"]).default("unknown") });
const link = provenance.extend({
  kind: z.literal("link"),
  url: text.max(8192),
  title: text.max(1000).default(""),
  notes: z.array(z.object({ id: label, text: text.max(1_000_000), capturedAt: time.optional() })).max(250).default([]),
  capturedAt: time.optional(),
  analysis: z.array(analysis).max(100).default([]),
  media: z.array(media).max(100).default([]),
}).strict();
const topic = provenance.extend({ kind: z.literal("topic"), title: text.max(1000) }).strict();
const relation = provenance.extend({
  kind: z.literal("relation"), from: label, to: label, type: text.max(100).default("related"),
}).strict();
const entry = z.discriminatedUnion("kind", [link, topic, relation]);
const archiveSchema = z.strictObject({
  version: z.literal(1), source: z.literal("grok-bookmarked"), archiveId: label, entries: z.array(entry).max(25_000),
});
type Archive = z.infer<typeof archiveSchema>;
type Link = z.infer<typeof link>;

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function verifyOriginal(root: string, item: z.infer<typeof media>, output?: Uint8Array<ArrayBuffer>) {
  if (isAbsolute(item.path) || !Number.isSafeInteger(item.byteLength)) return false;
  try {
    const path = await realpath(resolve(root, item.path));
    const name = relative(root, path);
    if (!name || name === ".." || name.startsWith(`..${sep}`) || isAbsolute(name)) return false;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size !== item.byteLength) return false;
      const hash = createHash("sha256");
      let length = 0;
      for await (const chunk of file.createReadStream({ end: item.byteLength, autoClose: false })) {
        if (length + chunk.length > item.byteLength) return false;
        hash.update(chunk);
        output?.set(chunk, length);
        length += chunk.length;
      }
      return length === item.byteLength && hash.digest("hex") === item.sha256;
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}

type OriginalOutcome = "uploaded" | "reused" | "deferred" | "unverified" | "unsupported" | "blocked" | "retryable";

async function importOriginal(input: { workspace: string; captureKey: string; media?: Media }, root: string | undefined,
  archiveId: string, sourceId: string, receipt: CloudCaptureReceipt, item: z.infer<typeof media>): Promise<OriginalOutcome> {
  const identity = createHmac("sha256", input.captureKey)
    .update(JSON.stringify([input.workspace, archiveId, sourceId, item.path, item.sha256])).digest("hex");
  const intent = uploadIntent.safeParse({ itemId: receipt.itemId, grantEpoch: receipt.grantEpoch,
    occurrenceId: receipt.occurrenceId, attachment: { id: deterministicId("grok-original:v1", identity),
      role: "original", mediaType: item.mediaType, byteLength: item.byteLength, contentHash: item.sha256 },
  });
  if (!intent.success) return "unsupported";
  if (!root || !input.media) return "deferred";
  const bytes = new Uint8Array(intent.data.attachment.byteLength);
  if (!await verifyOriginal(root, item, bytes)) return "unverified";

  try {
    const grant = await input.media.authorize(input.workspace, intent.data);
    if (grant.state === "ready" || await input.media.finalize(input.workspace, grant.attachment.id)) return "reused";
    const uploaded = await putOriginal(grant, bytes);
    const ready = await input.media.finalize(input.workspace, grant.attachment.id);
    if (!ready) return "retryable";
    return uploaded ? "uploaded" : "reused";
  } catch (error) {
    return error instanceof MediaConflict && error.status !== 422 ? "blocked" : "retryable";
  }
}

async function putOriginal(grant: { url: string; headers: Record<string, string> }, bytes: Uint8Array<ArrayBuffer>) {
  try {
    const response = await fetch(grant.url, { method: "PUT", headers: grant.headers, body: bytes,
      redirect: "error", signal: AbortSignal.timeout(60_000) });
    await response.body?.cancel();
    return response.ok;
  } catch {
    // Finalize can recover bytes stored before a response was lost.
    return false;
  }
}

function readArchive(bytes: Buffer): Archive {
  if (bytes.byteLength > 64 * 1024 * 1024) throw new Error("Grok archive exceeds 64 MiB");
  const parsed = archiveSchema.parse(JSON.parse(bytes.toString("utf8")));
  if (new Set(parsed.entries.map(value => value.sourceId)).size !== parsed.entries.length) {
    throw new Error("Grok source IDs must be unique");
  }
  for (const source of parsed.entries) if (source.kind === "link" && new Set(source.notes.map(note => note.id)).size !== source.notes.length) {
    throw new Error("Grok note IDs must be unique within each source");
  }
  return parsed;
}

export async function inspectGrok(bytes: Buffer, mediaDirectory?: string) {
  const archive = readArchive(bytes);
  for (const row of archive.entries) if (row.kind === "link" && row.visibility === "cloud") {
    linkRequest("grok-inspection", archive, row);
    for (const note of row.notes) linkRequest("grok-inspection", archive, row, note);
  }
  const ids = new Set(archive.entries.filter(row => row.visibility === "cloud" && row.kind !== "relation").map(row => row.sourceId));
  const root = mediaDirectory ? await realpath(mediaDirectory) : undefined;
  const originals = { verified: 0, missing: 0 };
  for (const row of archive.entries) if (row.kind === "link") {
    for (const item of row.media) {
      if (root && await verifyOriginal(root, item)) originals.verified++;
      else originals.missing++;
    }
  }
  const retained = archive.entries.filter(row => row.visibility !== "cloud" ||
    (row.kind === "relation" && (!ids.has(row.from) || !ids.has(row.to))));
  return {
    archive,
    retained: { ...archive, entries: retained },
    report: {
      manifestHash: sha256(bytes), inputEntries: archive.entries.length,
      cloudCandidates: archive.entries.length - retained.length,
      retainedPrivate: retained.filter(row => row.visibility !== "cloud").length,
      unresolvedRelations: retained.filter(row => row.visibility === "cloud").length,
      mediaVerified: originals.verified, mediaMissingOrUnverified: originals.missing,
    },
  };
}

function linkRequest(workspace: string, archive: Archive, source: Link, note?: Link["notes"][number]) {
  const capturedAt = note?.capturedAt ?? source.capturedAt;
  return CloudLinkCapture.parse({
    version: 2, workspaceId: workspace, visibility: "cloud", intent: "save",
    requestId: deterministicId("grok-link:v1", workspace, archive.archiveId, source.sourceId, note ? `note:${note.id}` : "base"),
    input: { type: "link", url: source.url }, title: source.title, userNote: note?.text ?? "",
    provenance: { entrypoint: "grok-import", ...(capturedAt ? { capturedAt: Math.floor(Date.parse(capturedAt) / 1000) } : {}) },
  });
}

export async function applyGrok(input: {
  db: Database; captureKey: string; workspace: string; bytes: Buffer;
  confirmedHash: string; mediaDirectory?: string; media?: Media;
}) {
  const workspace = ID.parse(input.workspace);
  if (sha256(input.bytes) !== digest.parse(input.confirmedHash)) throw new Error("Confirmed manifest hash differs from input");
  const { archive, report } = await inspectGrok(input.bytes, input.mediaDirectory);
  const cloud = archive.entries.filter(value => value.visibility === "cloud");
  const root = input.mediaDirectory ? await realpath(input.mediaDirectory) : undefined;
  const items = new Items(input.db, workspace);
  const mappings = new Map<string, string>();
  const originals: Record<OriginalOutcome, number> = {
    uploaded: 0, reused: 0, deferred: 0, unverified: 0, unsupported: 0, blocked: 0, retryable: 0,
  };
  const result = { ...report, links: 0, reusedLinks: 0, notes: 0, analyses: 0, topics: 0, relations: 0, fenced: 0, originals };
  for (const row of cloud) {
    if (row.kind !== "link") continue;
    try {
      const receipt = await captureLink(input.db, input.captureKey, linkRequest(workspace, archive, row));
      const visible = await items.get(receipt.itemId);
      if (!visible || visible.deleted) {
        result.fenced++;
        continue;
      }
      mappings.set(row.sourceId, receipt.itemId);
      result.links++;
      if (receipt.disposition === "addedCapture") result.reusedLinks++;
      for (const note of row.notes) {
        await captureLink(input.db, input.captureKey, linkRequest(workspace, archive, row, note));
        result.notes++;
      }
      for (const [index, prior] of row.analysis.entries()) {
        const payload = JSON.stringify({ ...prior, origin: "grok-bookmarked", sourceId: row.sourceId, archiveId: archive.archiveId });
        const [, added] = await input.db.batch([
          { text: workspaceWriteLock, params: [workspace] },
          { text: `INSERT INTO cloud_grok_analysis (workspace,item_id,epoch,import_id,payload)
            SELECT workspace,item_id,epoch,$3,$4::jsonb FROM cloud_grants
            WHERE workspace=$1 AND item_id=$2 AND state='active' AND epoch=$5
            ON CONFLICT (workspace,import_id) DO NOTHING RETURNING import_id`,
            params: [workspace, receipt.itemId, deterministicId("grok-analysis:v1", workspace, archive.archiveId, row.sourceId, String(index)), payload, receipt.grantEpoch] },
        ]);
        result.analyses += added?.length ?? 0;
      }
      for (const item of row.media) originals[await importOriginal(input, root, archive.archiveId, row.sourceId, receipt, item)]++;
    } catch (error) {
      if (!(error instanceof CaptureConflict) || error.code !== "grantRevoked") throw error;
      mappings.delete(row.sourceId);
      result.fenced++;
    }
  }
  for (const row of cloud) if (row.kind === "topic") {
    const id = deterministicId("grok-topic:v1", workspace, archive.archiveId, row.sourceId);
    if (await createOnce(items, id, "project", { title: row.title })) {
      mappings.set(row.sourceId, id);
      result.topics++;
    }
  }
  result.unresolvedRelations = 0;
  for (const row of cloud) if (row.kind === "relation") {
    const sourceId = mappings.get(row.from);
    const targetId = mappings.get(row.to);
    if (!sourceId || !targetId || sourceId === targetId) {
      result.unresolvedRelations++;
      continue;
    }
    const id = deterministicId("grok-relation:v1", workspace, archive.archiveId, row.sourceId);
    if (await createOnce(items, id, "relation", { sourceId, targetId, type: row.type })) result.relations++;
    else result.fenced++;
  }
  const cloudHash = createHmac("sha256", input.captureKey).update(JSON.stringify([workspace, archive.archiveId, cloud])).digest("hex");
  await input.db.query(`INSERT INTO cloud_grok_imports (workspace,manifest_hash,summary)
    VALUES ($1,$2,$3::jsonb) ON CONFLICT DO NOTHING`, [workspace, cloudHash,
    JSON.stringify({ links: result.links, notes: result.notes, topics: result.topics, relations: result.relations })]);
  return result;
}

async function createOnce(items: Items, id: string, kind: "project" | "relation",
  fields: Parameters<Items["capture"]>[1]): Promise<boolean> {
  try {
    await items.capture(kind, fields, id);
    return true;
  } catch (error) {
    if (!(error instanceof Conflict) || error.current?.kind !== kind) throw error;
    return !error.current.deleted;
  }
}

export async function importedAnalysis(db: Database, workspace: string, item: string) {
  return (await itemRead(db, `SELECT a.import_id AS id,a.payload FROM cloud_grok_analysis a
    JOIN cloud_grants g ON g.workspace=a.workspace AND g.item_id=a.item_id AND g.epoch=a.epoch AND g.state='active'
    JOIN cloud_items i ON i.workspace=a.workspace AND i.id=a.item_id AND NOT i.deleted
    WHERE a.workspace=$1 AND a.item_id=$2 ORDER BY a.import_id LIMIT 100`, [ID.parse(workspace), ID.parse(item)]))
    .map(row => z.object({ id: z.uuid(), payload: analysis.extend({
      origin: z.literal("grok-bookmarked"), sourceId: label, archiveId: label,
    }) }).parse(db.d1 ? { ...row, payload: d1Json(row.payload) } : row));
}
