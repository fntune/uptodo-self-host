import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it, type TestContext } from "vitest";
import { z } from "zod";
import { prepareHosting } from "../script/hosting.js";

const input = {
  provider: "cloudflare",
  origin: "https://notes.example.com",
  databaseUrl: "postgresql://owner:test%24password@db.example.com/notes?sslmode=require&channel_binding=require",
};
const key = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const secrets = z.strictObject({
  UPTODO_ORIGIN: z.literal(input.origin),
  DATABASE_URL: z.literal(input.databaseUrl),
  UPTODO_REGISTRATION_KEY: key,
  UPTODO_CAPTURE_V2_KEY: key,
  CRON_SECRET: key,
});

async function privateHome(context: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "uptodo-setup-"));
  context.onTestFinished(() => rm(home, { recursive: true, force: true }));
  return home;
}

for (const provider of ["cloudflare", "vercel"]) it(`prepares private ${provider} settings without publishing credentials`, async context => {
  const home = await privateHome(context);
  const report = await prepareHosting({ ...input, provider }, home);
  const folders = await readdir(home);
  expect(folders).toHaveLength(1);
  const directory = join(home, folders[0]);
  const file = join(directory, "secrets.json");
  const [folderInfo, fileInfo, data] = await Promise.all([stat(directory), stat(file), readFile(file, "utf8")]);
  expect(folderInfo.mode & 0o777).toBe(0o700);
  expect(fileInfo.mode & 0o777).toBe(0o600);
  const schema = provider === "cloudflare" ? secrets :
    secrets.extend({ UPTODO_AUTH_MODE: z.literal("accounts"), TRUST_PROXY: z.literal("1") });
  const settings = schema.parse(JSON.parse(data));
  const keys = [settings.UPTODO_CAPTURE_V2_KEY, settings.UPTODO_REGISTRATION_KEY, settings.CRON_SECRET];
  expect(new Set(keys).size).toBe(3);
  for (const value of [...keys, input.origin, input.databaseUrl, "test%24password"]) {
    expect(report).not.toContain(value);
  }
  expect(report).toContain("script/migrate.ts");
  expect(report).toContain("UPTODO_REGISTRATION_KEY");
  expect(report).toContain("Web & MCP access → Your own server → Create account");
  expect(report).toContain("Copy the Workspace ID");
  expect(report).toMatch(/original recovery code.*before you sign in/);
  expect(report).toMatch(/For web access only[\s\S]*Generate a new workspace ID/);
  if (provider === "cloudflare") {
    const manifest = JSON.parse(await readFile(new URL("../../wrangler.postgres.jsonc", import.meta.url), "utf8"));
    expect(report).toContain(`wrangler r2 bucket create ${manifest.r2_buckets[0].bucket_name}\n`);
    expect(report).toContain(`wrangler queues create ${manifest.queues.consumers[0].queue}\n`);
    expect(report).toContain('deploy --env=""');
    expect(report).toContain("--config ../wrangler.postgres.jsonc --secrets-file");
  } else {
    expect(report).toContain("vercel.json");
    expect(report).toContain("/api/research");
    expect(report).not.toContain("wrangler");
  }
  await expect(prepareHosting({ ...input, provider }, home)).rejects.toThrow("already exist");
  expect(await readFile(file, "utf8")).toBe(data);
});

it("uses only the test queue and Worker for a staging address", async context => {
  const home = await privateHome(context);
  const report = await prepareHosting({ ...input, origin: "https://uptodo-staging.example.workers.dev" }, home);
  expect(report).toContain("queues create uptodo-research-staging");
  expect(report).toContain("wrangler r2 bucket create uptodo-media-check");
  expect(report).toContain("script/smoke-media.ts --settings");
  expect(report).toContain("deploy --env staging");
  expect(report).toMatch(/script\/smoke.ts --settings .* --staging/);
  expect(report).not.toContain("Attach the HTTPS domain");
});

it("rejects invalid addresses and databases before it saves anything", async context => {
  const home = await privateHome(context);
  for (const origin of ["", "http://notes.example.com", "https://name:pass@example.com", "https://notes.example.com/",
    "https://notes.example.com/app", "https://notes.example.com?q=1", "https://notes.example.com#frag"]) {
    await expect(prepareHosting({ ...input, origin }, home)).rejects.toThrow("exact HTTPS");
  }
  for (const databaseUrl of ["", "https://db.example.com", "postgres://host/db", "postgres://user:pass@host/?sslmode=require",
    "postgres://user:pass@host/db?sslmode=disable", "postgres://user:pass@host/db?sslmode=require&sslmode=disable",
    input.databaseUrl + "&host=local", input.databaseUrl + "&ssl=false"]) {
    await expect(prepareHosting({ ...input, databaseUrl }, home)).rejects.toThrow("PostgreSQL URL");
  }
  const local = input.databaseUrl.replace("db.example.com", "localhost");
  await expect(prepareHosting({ ...input, provider: "vercel", databaseUrl: local }, home)).rejects.toThrow("PostgreSQL URL");
  await expect(prepareHosting({ ...input, provider: "unknown" }, home)).rejects.toThrow("Choose");
  expect(await readdir(home)).toEqual([]);
});

it("runs noninteractively with private input and does not echo rejected credentials", async context => {
  const home = await privateHome(context);
  const run = (databaseUrl: string) => promisify(execFile)(process.execPath,
    ["--import", "tsx", "script/hosting.ts", "--provider", "vercel", "--origin", input.origin],
    { cwd: fileURLToPath(new URL("../", import.meta.url)), env: { HOME: home, DATABASE_URL: databaseUrl } });
  await expect(run("invalid-test-password")).rejects.toMatchObject({
    stdout: "", stderr: "Use your PostgreSQL URL with a user, password, database and sslmode=require or stricter.\n",
  });
  const { stdout, stderr } = await run(input.databaseUrl);
  expect(stdout).toContain("Saved private vercel settings");
  expect(stdout + stderr).not.toContain(input.databaseUrl);
  expect(await readdir(home)).toHaveLength(1);
});
