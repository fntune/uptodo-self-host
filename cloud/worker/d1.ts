import { env } from "cloudflare:workers";
import { z } from "zod";
import { d1Database } from "../src/d1/database.js";
import { worker } from "./runtime.js";

declare global {
  namespace Cloudflare {
    interface Env {
      DB: D1Database;
      SETUP: import("@cloudflare/workers-types/latest/index.js").R2Bucket;
    }
  }
}

const settings = z.object({
  UPTODO_ORIGIN: z.url().refine(url => { const value = new URL(url); return value.origin === url && (value.protocol === "https:" || ["localhost", "127.0.0.1"].includes(value.hostname)); }),
  UPTODO_CAPTURE_V2_KEY: z.string().regex(/^[a-zA-Z0-9_-]{43}$/),
}).parse(process.env);
if (!env.DB || !env.SETUP) throw new Error("Bind the D1 database and the private setup bucket.");
export default worker(d1Database(env.DB, env.SETUP), {
  origin: settings.UPTODO_ORIGIN, captureV2Key: settings.UPTODO_CAPTURE_V2_KEY, trustProxy: 1,
});
