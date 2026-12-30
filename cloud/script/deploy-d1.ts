import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { unstable_readConfig } from "wrangler";
import { z } from "zod";
import { secret } from "../src/credentials.js";

const config = fileURLToPath(new URL("../../wrangler.jsonc", import.meta.url));
const args = ["--config", config, "--env="];
const label = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const manifest = z.object({
  name: label,
  d1_databases: z.tuple([z.object({ binding: z.literal("DB"), database_id: z.uuid() })]),
  r2_buckets: z.array(z.object({ binding: z.string(), bucket_name: z.string().min(1) })),
}).parse(unstable_readConfig({ config }));
const buckets = manifest.r2_buckets;
if (!buckets.some(b => b.binding === "MEDIA") || !buckets.some(b => b.binding === "SETUP") ||
    new Set(buckets.map(b => b.bucket_name)).size !== buckets.length) {
  throw new Error("Use separate private buckets for SETUP and MEDIA.");
}
const environment = z.object({
  CLOUDFLARE_ACCOUNT_ID: z.string().regex(/^[a-f0-9]{32}$/),
  CLOUDFLARE_API_TOKEN: z.string().min(1),
  WRANGLER_CI_OVERRIDE_NAME: label.optional(),
}).parse(process.env);
// Workers Builds can override the repository name when it deploys the Worker.
const name = environment.WRANGLER_CI_OVERRIDE_NAME ?? manifest.name;

async function account(path: string) {
  const response = await fetch("https://api.cloudflare.com/client/v4/accounts/" + environment.CLOUDFLARE_ACCOUNT_ID + path, {
    headers: { authorization: "Bearer " + environment.CLOUDFLARE_API_TOKEN }, redirect: "error",
  });
  const body = z.object({ success: z.boolean(), result: z.unknown(), errors: z.array(z.object({ code: z.number() })) })
    .parse(await response.json());
  if (!response.ok || !body.success) {
    if (response.status === 404 && path.endsWith("/secrets") && body.errors.some(e => e.code === 10007)) return [];
    throw new Error("Cannot read the Worker configuration (" + response.status + "). Check the deployment token.");
  }
  return body.result;
}

const [accountDomain, bindings] = await Promise.all([
  account("/workers/subdomain"), account("/workers/scripts/" + name + "/secrets"),
]);
const { subdomain } = z.object({ subdomain: label }).parse(accountDomain);
const origin = "https://" + name + "." + subdomain + ".workers.dev";
const secrets = new Set(z.array(z.object({ name: z.string() })).parse(bindings).map(item => item.name));
if (secrets.has("DATABASE_URL") || secrets.has("UPTODO_ORIGIN")) {
  throw new Error("This Worker already has server settings. Use a new name for a new D1 installation.");
}

function wrangler(...command: string[]) {
  execFileSync("wrangler", [...command, ...args], { stdio: "inherit" });
}
wrangler("d1", "migrations", "apply", "DB", "--remote");
const deployArgs = ["deploy", "--name", name, "--var", "UPTODO_ORIGIN:" + origin];
if (secrets.has("UPTODO_CAPTURE_V2_KEY")) {
  wrangler(...deployArgs);
} else {
  const state = execFileSync("wrangler", ["d1", "execute", "DB", "--remote", "--json", "--command",
    "SELECT EXISTS(SELECT 1 FROM cloud_accounts) AS used", ...args], { encoding: "utf8" });
  const [row] = z.array(z.object({ results: z.tuple([z.object({ used: z.number() })]) })).length(1).parse(JSON.parse(state));
  if (row.results[0].used) throw new Error("Restore the original capture key before redeploying this database.");
  const tmp = await mkdtemp(join(tmpdir(), "uptodo-"));
  try {
    const path = join(tmp, "initial.json");
    await writeFile(path, JSON.stringify({ UPTODO_CAPTURE_V2_KEY: secret() }), { flag: "wx", mode: 0o600 });
    wrangler(...deployArgs, "--secrets-file", path);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

// A new workers.dev hostname may still be propagating when this command exits.
const response = await fetch(origin + "/health", { redirect: "manual", signal: AbortSignal.timeout(15000) })
  .catch(() => undefined);
if (!response?.ok) console.warn("Open " + origin + "/health after deployment to finish initialization.");
console.log("For a new installation, open UPTODO-SETUP.txt in your private SETUP bucket.");
