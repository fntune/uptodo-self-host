import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { ID } from "@uptodo/protocol";
import type { Database } from "../../db.js";
import type { MediaStore, StoredObject } from "./store.js";
import { canonicalId } from "../../grants.js";
import { withWorkspaceWrite, workspaceWriteLock } from "../../items.js";
import { itemRead, itemWrite } from "../../d1/item-write.js";

const byteLimit = 50 * 1024 * 1024;
const mime = z.enum([
  "image/png", "image/jpeg", "image/gif", "image/webp", "image/heic",
  "application/pdf", "application/octet-stream", "text/plain",
  "audio/mpeg", "audio/mp4", "audio/wav", "audio/webm", "audio/ogg",
  "video/mp4", "video/quicktime", "video/webm",
]);
const manifest = z.strictObject({
  id: z.uuid(),
  role: z.enum(["original", "preview", "screenshot"]),
  mediaType: mime,
  byteLength: z.number().int().min(1).max(byteLimit),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
});
export const uploadIntent = z.strictObject({
  itemId: ID,
  grantEpoch: z.number().int().positive(),
  occurrenceId: z.uuid(),
  attachment: manifest,
});
type UploadIntent = z.infer<typeof uploadIntent>;
const attachment = manifest.strip().extend({
  itemId: ID, workspace: ID, epoch: z.coerce.number().int().positive(), storageKey: z.string(),
  state: z.enum(["staged", "ready", "erasing"]), etag: z.string().nullable(),
});
type Attachment = z.infer<typeof attachment>;

const columns = `m.id,m.item_id AS "itemId",m.workspace,m.epoch,m.role,m.media_type AS "mediaType",
  m.byte_length AS "byteLength",m.content_hash AS "contentHash",m.storage_key AS "storageKey",m.state,m.etag`;

const active = "g.state='active' AND g.epoch=m.epoch";
const grantJoin = "JOIN cloud_grants g ON g.workspace=m.workspace AND g.item_id=m.item_id";

export class MediaConflict extends Error {
  constructor(readonly status: 404 | 409 | 422 | 429, message: string) { super(message); }
}

function publicManifest(value: Attachment) {
  return manifest.strip().parse(value);
}

function sameContent(existing: Attachment, input: UploadIntent["attachment"]) {
  return existing.contentHash === input.contentHash && existing.byteLength === input.byteLength
    && existing.mediaType === input.mediaType && existing.role === input.role;
}

async function verifies(object: StoredObject, expected: Attachment): Promise<boolean> {
  if (object.byteLength !== expected.byteLength) {
    await object.body.cancel();
    return false;
  }
  const reader = object.body.getReader();
  const hash = createHash("sha256");
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > expected.byteLength) {
        await reader.cancel();
        return false;
      }
      hash.update(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  return bytes === expected.byteLength && hash.digest("hex") === expected.contentHash;
}

export class Media {
  constructor(private readonly db: Database, private readonly store: MediaStore, private readonly uploadLifetimeMs = 10 * 60_000) {}

  async authorize(workspace: string, input: UploadIntent) {
    const expiresAt = new Date(Date.now() + this.uploadLifetimeMs);
    const row = await withWorkspaceWrite(this.db, workspace, async tx => {
      const itemId = await canonicalId(tx, workspace, input.itemId);
      const scope = [workspace, itemId, input.grantEpoch];
      const [authorized] = await tx.query(`
        SELECT o.id FROM cloud_capture_occurrences o
        JOIN cloud_items i ON i.workspace=o.workspace AND i.id=o.item_id AND NOT i.deleted
        JOIN cloud_grants g ON g.workspace=o.workspace AND g.item_id=o.item_id AND g.state='active'
        WHERE o.workspace=$1 AND o.item_id=$2 AND g.epoch=$3 AND o.id=$4`,
      [...scope, input.occurrenceId]);
      if (!authorized) throw new MediaConflict(404, "The attachment has no active sharing grant.");
      const [previous] = await tx.query(`SELECT ${columns},o.occurrence_id AS "occurrenceId" FROM cloud_media_occurrences o
        JOIN cloud_media m ON m.workspace=o.workspace AND m.id=o.attachment_id
        WHERE o.workspace=$1 AND o.request_id=$2`, [workspace, input.attachment.id]);
      const old = previous ? attachment.parse(previous) : undefined;
      if (old && (old.itemId !== itemId || old.epoch !== input.grantEpoch ||
        previous?.occurrenceId !== input.occurrenceId || !sameContent(old, input.attachment))) {
        throw new MediaConflict(409, "The attachment ID is already in use.");
      }
      const [matched] = old ? [] : await tx.query(`SELECT ${columns} FROM cloud_media m
        WHERE m.workspace=$1 AND m.item_id=$2 AND m.epoch=$3 AND m.role=$4 AND m.content_hash=$5`,
      [...scope, input.attachment.role, input.attachment.contentHash]);
      let current = old ?? (matched ? attachment.parse(matched) : undefined);
      if (current && (current.state === "erasing" || !sameContent(current, input.attachment))) {
        throw new MediaConflict(409, "The attachment is being removed or has conflicting metadata.");
      }
      if (!current) {
        const [total] = await tx.query("SELECT CAST(count(*) AS INTEGER) AS count FROM cloud_media WHERE workspace=$1 AND item_id=$2 AND epoch=$3", scope);
        if (z.number().parse(total?.count) >= 32) throw new MediaConflict(429, "This item already has 32 attachments.");
        const { id, role, mediaType, byteLength, contentHash } = input.attachment;
        const storageKey = `uptodo/objects/${randomUUID()}`;
        await itemWrite(tx, `INSERT INTO cloud_media
          (workspace,item_id,epoch,id,role,media_type,byte_length,content_hash,storage_key,issued_until)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [...scope, id, role, mediaType, byteLength, contentHash, storageKey, tx.d1 ? Math.ceil(expiresAt.getTime()/1000) : expiresAt.toISOString()]);
        current = { ...input.attachment, workspace, itemId, epoch: input.grantEpoch, storageKey, etag: null, state: "staged" };
      }
      await itemWrite(tx, `INSERT INTO cloud_media_occurrences(workspace,request_id,attachment_id,occurrence_id)
        VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [workspace, input.attachment.id, current.id, input.occurrenceId]);
      if ((old || matched) && current.state === "staged") {
        await itemWrite(tx, `UPDATE cloud_media SET issued_until=${tx.d1 ? "max" : "greatest"}(issued_until,$3) WHERE workspace=$1 AND id=$2`,
          [workspace, current.id, tx.d1 ? Math.ceil(expiresAt.getTime()/1000) : expiresAt.toISOString()]);
      }
      return current;
    });
    if (row.state === "ready") return { state: "ready", attachment: publicManifest(row) } as const;
    const upload = await this.store.authorizeUpload(row, expiresAt);
    const current = await this.activeAttachment(workspace, row.id);
    if (current?.state === "ready") return { state: "ready", attachment: publicManifest(current) } as const;
    if (current?.state !== "staged") throw new MediaConflict(404, "The attachment grant changed.");
    return { state: "staged", attachment: publicManifest(row), ...upload, expiresAt } as const;
  }

  async finalize(workspace: string, id: string) {
    const row = await this.activeAttachment(workspace, id);
    if (!row || row.state === "erasing") return;
    if (row.state === "ready") return publicManifest(row);
    const object = await this.store.open(row.storageKey, AbortSignal.timeout(25_000));
    if (!object) return;
    const verified = await verifies(object, row);
    if (this.db.d1) {
      const [updated] = await this.db.query(`UPDATE cloud_media AS m SET state=?3,etag=?4
        WHERE m.workspace=?1 AND m.id=?2 AND m.state='staged'
          AND EXISTS (SELECT 1 FROM cloud_grants g WHERE g.workspace=m.workspace AND g.item_id=m.item_id AND ${active})
        RETURNING id`, [workspace, id, verified ? "ready" : "erasing", verified ? object.etag : null]);
      if (!updated) return;
      if (!verified) throw new MediaConflict(422, "The uploaded file did not match its size and checksum.");
      return publicManifest(row);
    }
    return this.db.transaction(async tx => {
      await tx.query(workspaceWriteLock, [workspace]);
      const [updated] = await tx.query(`UPDATE cloud_media m SET state=$3,etag=$4
        FROM cloud_grants g WHERE m.workspace=$1 AND m.id=$2 AND m.state='staged'
          AND g.workspace=m.workspace AND g.item_id=m.item_id AND ${active}
        RETURNING ${columns}`, [workspace, id, verified ? "ready" : "erasing", verified ? object.etag : null]);
      if (!updated) return;
      if (!verified) return null;
      return publicManifest(attachment.parse(updated));
    }).then(result => {
      if (result === null) throw new MediaConflict(422, "The uploaded file did not match its size and checksum.");
      return result;
    });
  }

  async download(workspace: string, id: string, signal: AbortSignal, preservationId?: string) {
    const proof = this.db.d1 ? "$3" : "$3::uuid";
    const readable = `FROM cloud_media m ${grantJoin}
      WHERE m.workspace=$1 AND m.id=$2 AND m.state='ready'
        AND ((${proof} IS NULL AND ${active}) OR
          (${proof} IS NOT NULL AND g.state='revoking' AND g.epoch=m.epoch+1 AND g.preservation_id=${proof}))`;
    const [row] = await itemRead(this.db, `SELECT ${columns} ${readable}`,
    [workspace, id, preservationId ?? null]);
    if (!row) return;
    const file = attachment.parse(row);
    const stored = await this.store.open(file.storageKey, signal);
    if (!stored) return;
    const [permitted] = await itemRead(this.db, `SELECT m.id ${readable}`,
    [workspace, id, preservationId ?? null]);
    if (!permitted || stored.etag !== file.etag || stored.byteLength !== file.byteLength) {
      await stored.body.cancel();
      return;
    }
    return { ...stored, manifest: publicManifest(file) };
  }

  async reconcile(): Promise<boolean> {
    await this.db.query(`UPDATE cloud_media SET state='erasing',etag=NULL
      WHERE state='staged' AND issued_until<${this.db.d1 ? "unixepoch()-86400" : "now()-interval '1 day'"}`);
    const [raw] = await this.db.query(this.db.d1 ? `
      UPDATE cloud_media SET next_check_at=unixepoch()+60 WHERE rowid=(
        SELECT m.rowid FROM cloud_media m LEFT ${grantJoin}
        WHERE m.next_check_at<=unixepoch() AND ((m.state='staged' AND ${active}) OR
          (m.state='erasing' AND m.issued_until<=unixepoch())) ORDER BY m.next_check_at,m.id LIMIT 1
      ) RETURNING ${columns.replaceAll("m.", "")}` : `WITH candidate AS (
      SELECT m.workspace,m.id FROM cloud_media m LEFT ${grantJoin}
      WHERE m.next_check_at<=now() AND
        ((m.state='staged' AND ${active}) OR (m.state='erasing' AND m.issued_until<=now()))
      ORDER BY m.next_check_at,m.id LIMIT 1 FOR UPDATE OF m SKIP LOCKED
    )
    UPDATE cloud_media m SET next_check_at=now()+interval '1 minute'
    FROM candidate WHERE m.workspace=candidate.workspace AND m.id=candidate.id RETURNING ${columns}`);
    if (!raw) return false;
    const row = attachment.parse(raw);
    if (row.state === "erasing") {
      await this.store.remove(row.storageKey);
      await this.db.query(this.db.d1
        ? "DELETE FROM cloud_media WHERE workspace=?1 AND id=?2 AND state='erasing'"
        : "DELETE FROM cloud_media WHERE workspace=$1 AND id=$2 AND state='erasing'", [row.workspace, row.id]);
    } else {
      try { await this.finalize(row.workspace, row.id); }
      catch (error) { if (!(error instanceof MediaConflict && error.status === 422)) throw error; }
    }
    return true;
  }

  private async activeAttachment(workspace: string, id: string): Promise<Attachment | undefined> {
    const [row] = await itemRead(this.db, `SELECT ${columns} FROM cloud_media m ${grantJoin}
      WHERE m.workspace=$1 AND m.id=$2 AND ${active}`, [workspace, id]);
    return row ? attachment.parse(row) : undefined;
  }
}
