import { QueueClient } from "@vercel/queue";
import { z } from "zod";
import { createVercelWakeup } from "../../vendor/fntune/portable.js";
import type { Database } from "../db.js";
import { configured } from "../config.js";
import { blobStore, configuredMedia } from "../enrichment/media/store.js";
import { maintain, type Config } from "../routes.js";
import { installationTarget, vercelMode } from "./vercel-install.js";
import { readVercel } from "./vercel-setup.js";
import { Research } from "./jobs.js";

async function server(): Promise<{ db: Database; config: Config }> {
  const mode = vercelMode(process.env);
  if (mode === "preview") throw new Error("Automatic setup runs only in production.");
  if (mode === "manual") {
    const { db, config } = configured();
    return { db, config: { ...config, media: configuredMedia() } };
  }
  const { db, origin, projectId, setupStore } = installationTarget(process.env);
  const { captureV2Key } = await readVercel(db, projectId);
  return { db, config: { origin, captureV2Key, setupStore, trustProxy: 1, media: blobStore() } };
}

export async function vercelRuntime() {
  const { db, config } = await server();
  const queue = new QueueClient();
  const research = new Research(db, createVercelWakeup(queue, "uptodo-research"));
  const consume = queue.handleNodeCallback(async message => { await research.consume(message); });
  const schedule = z.object({ name: z.literal("uptodo-daily"), executionId: z.string().min(1) });
  const housekeeping = queue.handleNodeCallback(async message => {
    schedule.parse(message);
    await maintain(db, research, config.media);
  });
  return { db, config: { ...config, research }, consume, housekeeping };
}
