import { destination } from "./hosting/processing.js";
import { stagingWorker } from "./hosting/staging.js";
import { z } from "zod";
import { database } from "./db.js";
import { configuredEmbedding } from "./semantic/provider.js";

const settings = z.object({
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  DATABASE_DRIVER: z.enum(["neon", "postgres"]).default("postgres"),
  UPTODO_ORIGIN: z.url({ protocol: /^https?$/ }),
  UPTODO_AUTH_MODE: z.enum(["accounts", "owner"]).default("owner"),
  UPTODO_STAGING: z.literal("1").optional(),
  UPTODO_REGISTRATION_KEY: z.string().min(32).optional(),
  OWNER_PASSWORD_HASH: z.string().min(100).optional(),
  CRON_SECRET: z.string().min(32),
  WEB_ORIGINS: z.string().default(""),
  TRUST_PROXY: z.coerce.number().int().min(0).max(2).optional(),
  UPTODO_CAPTURE_V2_KEY: z.preprocess(value => value === "" ? undefined : value, z.string().regex(/^[a-zA-Z0-9_-]{43}$/).optional()),
});

export function configured(env: NodeJS.ProcessEnv = process.env, requestScoped = false) {
  const values = settings.parse(env);
  const accounts = values.UPTODO_AUTH_MODE === "accounts";
  if (accounts && values.OWNER_PASSWORD_HASH) throw new Error("Remove OWNER_PASSWORD_HASH before enabling accounts");
  if (!accounts && !values.OWNER_PASSWORD_HASH) throw new Error("Owner mode requires OWNER_PASSWORD_HASH");
  if (!accounts && values.UPTODO_REGISTRATION_KEY) throw new Error("Registration requires accounts mode");
  const origin = new URL(values.UPTODO_ORIGIN);
  if (stagingWorker(origin) && !values.UPTODO_STAGING) throw new Error("Deploy this address with --env staging.");
  if (values.UPTODO_STAGING) {
    if (!accounts || !values.UPTODO_REGISTRATION_KEY || !values.UPTODO_CAPTURE_V2_KEY) {
      throw new Error("Staging requires accounts, an invitation key and a separate capture key.");
    }
    if (!stagingWorker(origin) && !["localhost", "127.0.0.1"].includes(origin.hostname)) {
      throw new Error("Use the staging Worker address or a local test server.");
    }
    if (env.UPTODO_MEDIA_PROVIDER || env.UPTODO_EMBEDDING_ENDPOINT || env.UPTODO_TRANSCRIPTION_ENDPOINT || values.WEB_ORIGINS) {
      throw new Error("Staging uses only the test bucket. Additional media and AI providers and other web origins are disabled.");
    }
  }
  if (origin.origin !== values.UPTODO_ORIGIN || (origin.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(origin.hostname))) {
    throw new Error("Use the exact HTTPS origin for UpTodo, without a path");
  }
  return { db: database(values.DATABASE_URL, values.DATABASE_DRIVER, requestScoped), config: {
    origin: origin.origin, staging: values.UPTODO_STAGING === "1", passwordHash: values.OWNER_PASSWORD_HASH, registrationKey: values.UPTODO_REGISTRATION_KEY,
    cronSecret: values.CRON_SECRET, trustProxy: values.TRUST_PROXY ?? (env.VERCEL ? 1 : 0),
    webOrigins: values.WEB_ORIGINS.split(",").filter(Boolean).map(value => new URL(value.trim()).origin),
    transcription: values.UPTODO_CAPTURE_V2_KEY && env.UPTODO_TRANSCRIPTION_ENDPOINT
      ? destination("Transcription", { endpoint: env.UPTODO_TRANSCRIPTION_ENDPOINT, model: z.string().min(1).parse(env.UPTODO_TRANSCRIPTION_MODEL) })
      : undefined,
    captureV2Key: values.UPTODO_CAPTURE_V2_KEY, embedding: values.UPTODO_CAPTURE_V2_KEY ? configuredEmbedding(env) : undefined,
  } };
}
