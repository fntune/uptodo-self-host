import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { ID } from "@uptodo/protocol";
import { Media, MediaConflict, uploadIntent } from "./attachments.js";

async function* chunks(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      yield chunk.value;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function mediaRouter(media: Media, authorize: RequestHandler) {
  const router = Router();
  router.post("/attachments/upload", authorize, async (req, res) => {
    try {
      res.json(await media.authorize(ID.parse(res.locals.workspace), uploadIntent.parse(req.body)));
    } catch (error) {
      if (!(error instanceof MediaConflict)) throw error;
      res.status(error.status).json({ error: error.message });
    }
  });
  router.post("/attachments/:id/finalize", authorize, async (req, res) => {
    try {
      const attachment = await media.finalize(ID.parse(res.locals.workspace), z.uuid().parse(req.params.id));
      if (!attachment) {
        res.status(409).json({ error: "The upload is not ready or its sharing grant changed." });
        return;
      }
      res.json({ state: "ready", attachment });
    } catch (error) {
      if (!(error instanceof MediaConflict)) throw error;
      res.status(error.status).json({ error: error.message });
    }
  });
  router.get("/attachments/:id", authorize, async (req, res) => {
    const preserve = z.uuid().optional().parse(req.query.preservationId);
    if (preserve && res.locals.nativeDevice !== true) {
      res.sendStatus(404);
      return;
    }
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(30_000)]);
    res.once("close", () => abort.abort());
    const object = await media.download(ID.parse(res.locals.workspace), z.uuid().parse(req.params.id), signal, preserve);
    if (!object) {
      res.sendStatus(404);
      return;
    }
    res.set({
      "Content-Type": object.manifest.mediaType,
      "Content-Length": String(object.manifest.byteLength),
      "Content-Disposition": `attachment; filename="${object.manifest.id}"`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    });
    await pipeline(Readable.from(chunks(object.body)), res, { signal }).catch(error => {
      if (!res.headersSent && !signal.aborted) throw error;
    });
  });
  return router;
}
