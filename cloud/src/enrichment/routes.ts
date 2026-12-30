import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { ID } from "@uptodo/protocol";
import type { Database } from "../db.js";
import { Evidence, evidenceId } from "./evidence.js";
import { EnrichmentJobs } from "./jobs.js";
import { Media } from "./media/attachments.js";
import { mediaRouter } from "./media/routes.js";
import type { MediaStore } from "./media/store.js";

export function enrichmentRouter(db: Database, authorize: RequestHandler, store?: MediaStore, uploadLifetimeMs?: number) {
  const router = Router();
  const evidence = new Evidence(db);
  const jobs = new EnrichmentJobs(db);
  if (store) router.use(mediaRouter(new Media(db, store, uploadLifetimeMs), authorize));
  router.get("/evidence/search", authorize, async (req, res) => {
    res.json(await evidence.search(ID.parse(res.locals.workspace), z.string().trim().min(1).max(180).parse(req.query.q)));
  });
  router.get("/evidence/:id", authorize, async (req, res) => {
    const record = await evidence.get(ID.parse(res.locals.workspace), evidenceId.parse(req.params.id));
    if (!record) {
      res.sendStatus(404);
      return;
    }
    res.json(record);
  });
  router.get("/items/:id/enrichment", authorize, async (req, res) => {
    const status = await jobs.status(ID.parse(res.locals.workspace), ID.parse(req.params.id));
    if (!status) {
      res.sendStatus(404);
      return;
    }
    res.json(status);
  });
  router.post("/items/:id/enrichment/retry", authorize, async (req, res) => {
    const workspace = ID.parse(res.locals.workspace);
    const id = ID.parse(req.params.id);
    await jobs.requeue(workspace, id);
    const status = await jobs.status(workspace, id);
    if (!status) {
      res.sendStatus(404);
      return;
    }
    res.json(status);
  });
  return router;
}
