import { createHash, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { stagingWorker } from "../src/hosting/staging.js";

const providerSchema = z.enum(["cloudflare", "vercel"]);
type Provider = z.infer<typeof providerSchema>;

interface SetupInput {
  provider: string;
  origin: string;
  databaseUrl: string;
}

class SetupError extends Error {}

function validate(input: SetupInput) {
  const provider = providerSchema.safeParse(input.provider);
  if (!provider.success) throw new SetupError("Choose cloudflare or vercel.");
  const origin = URL.parse(input.origin);
  if (origin?.protocol !== "https:" || origin.origin !== input.origin || input.origin.includes(",")) {
    throw new SetupError("Use the exact HTTPS origin without a path, trailing slash, query or fragment.");
  }
  const db = URL.parse(input.databaseUrl);
  if (!db || !["postgres:", "postgresql:"].includes(db.protocol) || !db.hostname ||
      !db.username || !db.password || !/^\/[^/]+$/.test(db.pathname) || db.hash ||
      db.searchParams.getAll("sslmode").length !== 1 || db.searchParams.has("ssl") ||
      /\s/.test(input.databaseUrl) || !["require", "verify-ca", "verify-full"].includes(db.searchParams.get("sslmode") ?? "")) {
    throw new SetupError("Use your PostgreSQL URL with a user, password, database and sslmode=require or stricter.");
  }
  return { provider: provider.data, origin: origin.origin, databaseUrl: input.databaseUrl };
}

async function bindings(staging: boolean) {
  const { unstable_readConfig } = await import("wrangler");
  const config = unstable_readConfig({
    config: fileURLToPath(new URL("../../wrangler.postgres.jsonc", import.meta.url)),
    env: staging ? "staging" : "",
  });
  const bucket = config.r2_buckets.find(item => item.binding === "MEDIA")?.bucket_name;
  const queue = config.queues.producers?.find(item => item.binding === "RESEARCH")?.queue;
  const name = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/i);
  const resource = z.object({ bucket: name, queue: name }).safeParse({ bucket, queue });
  if (!resource.success || !config.queues.consumers?.some(item => item.queue === queue)) {
    throw new SetupError("Check the MEDIA bucket and RESEARCH queue in wrangler.postgres.jsonc.");
  }
  return { ...resource.data, staging };
}

function instructions(folder: string, worker?: Awaited<ReturnType<typeof bindings>>): string {
  const staging = worker?.staging;
  const provider = worker ? "cloudflare" : "vercel";
  const file = `"$HOME/${folder}/secrets.json"`;
  const migration = `pnpm --filter @uptodo/cloud exec node --import tsx -e 'process.env.DATABASE_URL = require(process.argv[1]).DATABASE_URL; import("./script/migrate.ts")' ${file}`;
  const deployment = worker ? [
    "Sign in to your Cloudflare account. Confirm the Worker name in wrangler.postgres.jsonc.",
    "pnpm --filter @uptodo/cloud exec wrangler login",
    "Enable R2 in the dashboard. Create a private bucket and research queue once in that account.",
    `pnpm --filter @uptodo/cloud exec wrangler r2 bucket create ${worker.bucket}`,
    `pnpm --filter @uptodo/cloud exec wrangler queues create ${worker.queue}`,
    "Build from the repository root. Deploy with the private settings file.",
    "pnpm build",
    `pnpm --filter @uptodo/cloud exec wrangler deploy ${staging ? "--env staging" : '--env=""'} --config ../wrangler.postgres.jsonc --secrets-file ${file}`,
    staging ? "Check the test queue consumer. Leave custom domains and scheduled jobs disabled."
      : "Attach the HTTPS domain you selected to this Worker. Check the queue consumer and daily trigger.",
    "https://developers.cloudflare.com/workers/configuration/secrets/",
  ] : [
    "Import your copy of the UpTodo repository in your Vercel account. Use the repository root.",
    "Set the production domain to the HTTPS address you selected.",
    "Copy each key and value from the private JSON file to Project Settings → Environment Variables → Production.",
    "Keep database and secret values out of Preview. Deploy with the included vercel.json.",
    "Check the uptodo-research queue trigger on /api/research and the daily maintenance schedule.",
    "https://vercel.com/docs/environment-variables",
    "https://vercel.com/docs/queues/quickstart",
  ];
  return [
    `Saved private ${provider} settings in ${file}. No network requests or deployments ran.`,
    "Keep this file outside the repository. Save a secure backup of the capture key before use.",
    "1. Check the database and back it up. Run this schema migration from the repository root.",
    migration,
    "2. Configure your hosting account.",
    ...deployment,
    ...(staging ? [
      `pnpm --filter @uptodo/cloud exec tsx script/smoke.ts --settings ${file} --staging`,
      `pnpm --filter @uptodo/cloud exec tsx script/smoke-media.ts --settings ${file}`,
    ] : []),
    "3. Visit /health on your server. Check for status ok.",
    "For Mac, iPhone or iPad, create the account in UpTodo on the first device.",
    "Open Settings → Web & MCP access → Your own server → Create account.",
    "Enter your HTTPS server address and the private UPTODO_REGISTRATION_KEY from the file.",
    "Copy the Workspace ID from the app. Open /app on your server and choose Data & connections → Your own server → Sign in. Use that ID.",
    "On a second Apple device, enter the original recovery code in Settings → Recovery & another device before you sign in. Keep that code out of the browser.",
    "For web access only, open /app on your server. Choose Data & connections → Your own server → Create account.",
    "Enter the server address and registration key. Choose Generate a new workspace ID for an empty workspace.",
    "Save your username, password and workspace ID. Share the registration key only with people you invite.",
  ].join("\n");
}

export async function prepareHosting(input: SetupInput, home: string): Promise<string> {
  const { provider, origin, databaseUrl } = validate(input);
  const worker = provider === "cloudflare" ? await bindings(stagingWorker(new URL(origin))) : undefined;
  const suffix = createHash("sha256").update(origin).digest("hex").slice(0, 16);
  const folder = `.uptodo-${provider}-${suffix}`;
  const directory = join(home, folder);
  try {
    await mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new SetupError(`Settings already exist at $HOME/${folder}. Keep the existing keys for this server.`);
    }
    throw error;
  }
  const key = () => randomBytes(32).toString("base64url");
  const settings = {
    UPTODO_ORIGIN: origin,
    DATABASE_URL: databaseUrl,
    UPTODO_REGISTRATION_KEY: key(),
    CRON_SECRET: key(),
    UPTODO_CAPTURE_V2_KEY: key(),
    // The Worker manifest already provides these names as plain variables.
    ...(provider === "vercel" ? { UPTODO_AUTH_MODE: "accounts", TRUST_PROXY: "1" } : {}),
  };
  await writeFile(join(directory, "secrets.json"), JSON.stringify(settings, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  return instructions(folder, worker);
}

async function ask(prompt: string, hidden = false): Promise<string> {
  if (!process.stdin.isTTY) throw new SetupError("Supply --provider and --origin, and set DATABASE_URL in the environment.");
  const output = hidden ? new Writable({ write(_chunk, _encoding, done) { done(); } }) : process.stderr;
  if (hidden) process.stderr.write(prompt);
  const reader = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  try {
    return await reader.question(hidden ? "" : prompt);
  } finally {
    reader.close();
    if (hidden) process.stderr.write("\n");
  }
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({ options: { provider: { type: "string" }, origin: { type: "string" }, help: { type: "boolean" } } }));
  } catch {
    throw new SetupError("Use --provider and --origin only. Supply DATABASE_URL privately.");
  }
  if (values.help) {
    console.log("Run without arguments for guided setup. For automation, set DATABASE_URL privately and pass --provider cloudflare|vercel --origin https://your-domain.example");
    return;
  }
  const provider = values.provider ?? await ask("Host (cloudflare or vercel): ");
  const origin = values.origin ?? await ask("Exact HTTPS address of your server: ");
  const databaseUrl = values.provider && values.origin && process.env.DATABASE_URL
    ? process.env.DATABASE_URL
    : await ask("PostgreSQL URL for a database you own, with sslmode=require (hidden): ", true);
  if (!databaseUrl) throw new SetupError("Supply your own DATABASE_URL.");
  console.log(await prepareHosting({ provider, origin, databaseUrl }, homedir()));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error: unknown) => {
    console.error(error instanceof SetupError ? error.message : "Cannot save private settings. Check your home directory permissions.");
    process.exitCode = 1;
  });
}
