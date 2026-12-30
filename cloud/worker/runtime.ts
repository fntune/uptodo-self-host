import { httpServerHandler } from "cloudflare:node";
import { env } from "cloudflare:workers";
import { createCloudflareWakeup, type JobWakeup } from "../vendor/fntune/portable.js";
import type { Database } from "../src/db.js";
import type { Config } from "../src/routes.js";
import { ensureSetup } from "../src/d1/setup.js";
import { createApp, maintain } from "../src/routes.js";
import { Research } from "../src/hosting/jobs.js";
import { uploadPath, WorkerMedia } from "./media.js";

declare global {
  namespace Cloudflare {
    interface Env {
      RESEARCH: Queue<JobWakeup>;
      MEDIA: R2Bucket;
    }
  }
}

export function worker(db: Database, config: Config) {
  const research = new Research(db, createCloudflareWakeup(env.RESEARCH));
  if (!env.MEDIA) throw new Error("Bind a private R2 bucket as MEDIA.");
  const media = config.captureV2Key ? new WorkerMedia(db, env.MEDIA, config.origin) : undefined;
  createApp(db, { ...config, research, media, cloudflareIngress: true }).listen(3000);
  const { fetch: handle } = httpServerHandler({ port: 3000 });
  if (!handle) throw new Error("The Worker HTTP handler is unavailable.");

  return {
    async fetch(request, bindings, context) {
      if (media && request.method === "PUT" && new URL(request.url).pathname === uploadPath) {
        const origin = request.headers.get("Origin");
        if (origin && origin !== config.origin && !config.webOrigins?.includes(origin)) return new Response(null, { status: 403 });
        const response = await media.upload(request);
        if (origin) {
          response.headers.set("Access-Control-Allow-Origin", origin);
          response.headers.set("Vary", "Origin");
        }
        return response;
      }
      return handle(request, bindings, context);
    },
    async queue(batch: MessageBatch<unknown>) {
      for (const message of batch.messages) {
        await research.consume(message.body);
        message.ack();
      }
    },
    async scheduled() {
      await maintain(db, research, media);
      if (db.d1) await ensureSetup(db, config.origin);
    },
  } satisfies ExportedHandler<Cloudflare.Env>;
}
