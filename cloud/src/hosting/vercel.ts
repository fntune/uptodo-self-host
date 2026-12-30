import { QueueClient } from "@vercel/queue";
import { createVercelWakeup } from "../../vendor/fntune/portable.js";
import type { Database } from "../db.js";
import { Research } from "./jobs.js";

export function vercelResearch(db: Database) {
  const queue = new QueueClient();
  const research = new Research(db, createVercelWakeup(queue, "uptodo-research"));
  const callback = queue.handleNodeCallback(async message => { await research.consume(message); });
  return { research, callback };
}
