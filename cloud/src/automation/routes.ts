import { Router } from "express";
import { ID } from "@uptodo/protocol";
import type { Database } from "../db.js";
import { SpendLedger } from "./budget.js";
import { importedAnalysis } from "./grok.js";
import { routineHistory } from "./routines.js";

export function automationRouter(db: Database) {
  const router = Router();
  const spend = new SpendLedger(db);
  router.get("/runs", async (_req, res) => {
    res.json({ runs: await routineHistory(db, ID.parse(res.locals.workspace)) });
  });
  router.get("/spend", async (_req, res) => {
    res.json(await spend.balance(ID.parse(res.locals.workspace)));
  });
  router.get("/items/:id/imported-analysis", async (req, res) => {
    res.json({ analyses: await importedAnalysis(db, ID.parse(res.locals.workspace), ID.parse(req.params.id)) });
  });
  return router;
}
