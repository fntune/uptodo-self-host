import { z } from "zod";
import { hash, secret } from "../src/auth.js";
import { State, type Database } from "../src/db.js";
import type { MediaStore, ObjectAddress } from "../src/enrichment/media/store.js";

export const uploadPath = "/api/v2/attachments/content";
const permitted = z.object({
  storageKey: z.string(), mediaType: z.string(), byteLength: z.number().int().positive(),
});

function reply(status: number) {
  return new Response(null, { status, headers: { "Cache-Control": "no-store" } });
}

export class WorkerMedia implements MediaStore {
  constructor(private readonly db: Database, private readonly bucket: R2Bucket, private readonly origin: string) {}

  async authorizeUpload(object: ObjectAddress, expiresAt: Date) {
    const token = secret();
    const seconds = Math.floor((expiresAt.getTime() - Date.now()) / 1000);
    if (seconds <= 0) throw new Error("Upload authorization expired");
    await new State(this.db).put("upload:" + hash(token), permitted.parse(object), seconds);
    return {
      url: this.origin + uploadPath,
      headers: {
        Authorization: "Bearer " + token, "Content-Type": object.mediaType,
        "Content-Length": String(object.byteLength), "If-None-Match": "*",
      },
    };
  }

  async upload(request: Request): Promise<Response> {
    if (request.method !== "PUT") return reply(405);
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get("Authorization") ?? "")?.[1];
    if (!token) return reply(401);
    // Consume a single-use grant and recheck the current sharing state in one statement.
    const [row] = await this.db.query(this.db.d1 ? `
      DELETE FROM oauth_state WHERE key=?1 AND expires>unixepoch() AND EXISTS (
        SELECT 1 FROM cloud_media m JOIN cloud_grants g ON g.workspace=m.workspace AND g.item_id=m.item_id
        WHERE m.storage_key=oauth_state.value->>'storageKey' AND m.state='staged' AND m.issued_until>unixepoch()
          AND g.epoch=m.epoch AND g.state='active'
      ) RETURNING value->>'storageKey' AS storageKey,value->>'byteLength' AS byteLength,value->>'mediaType' AS mediaType` : `
      DELETE FROM oauth_state s USING cloud_media m, cloud_grants g
      WHERE s.key=$1 AND s.expires>now() AND s.value->>'storageKey'=m.storage_key
        AND m.state='staged' AND m.issued_until>now()
        AND g.workspace=m.workspace AND g.item_id=m.item_id AND g.epoch=m.epoch AND g.state='active'
      RETURNING m.storage_key AS "storageKey",m.byte_length AS "byteLength",m.media_type AS "mediaType"`,
    ["upload:" + hash(token)]);
    if (!row) return reply(401);
    const object = permitted.parse(row);
    if (!request.body || request.headers.get("Content-Length") !== String(object.byteLength) ||
        request.headers.get("Content-Type") !== object.mediaType || request.headers.has("Content-Encoding")) return reply(400);
    // The finalize operation verifies the digest before publishing the attachment.
    const stored = await this.bucket.put(object.storageKey, request.body, {
      onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: object.mediaType },
    });
    return reply(stored ? 201 : 412);
  }

  async open(storageKey: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const object = await this.bucket.get(storageKey);
    if (!object) return;
    return { body: object.body, byteLength: object.size, etag: object.etag };
  }

  async remove(storageKey: string) {
    await this.bucket.delete(storageKey);
    if (await this.bucket.head(storageKey)) throw new Error("Attachment remains in R2 after deletion");
  }
}
