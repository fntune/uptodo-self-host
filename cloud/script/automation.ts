import { readFile, stat, writeFile } from "node:fs/promises";
import { z } from "zod";
import { ID } from "@uptodo/protocol";
import { database } from "../src/db.js";
import { SpendLedger } from "../src/automation/budget.js";
import { syncBookmarks } from "../src/automation/bookmarks.js";
import { applyGrok, inspectGrok } from "../src/automation/grok.js";
import { routineHistory, runRoutines } from "../src/automation/routines.js";
import { XBookmarks } from "../src/automation/x.js";
import { Media } from "../src/enrichment/media/attachments.js";
import { configuredMedia } from "../src/enrichment/media/store.js";

const [action, ...args] = process.argv.slice(2);
const env = process.env;
const key = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const utc = z.iso.datetime({ offset: true }).transform(value => new Date(value));

async function archive(path: string | undefined) {
  const file = z.string().min(1).parse(path);
  if ((await stat(file)).size > 64 * 1024 * 1024) throw new Error("Grok archive exceeds 64 MiB");
  return readFile(file);
}

async function stdin() {
  let value = "";
  for await (const chunk of process.stdin.setEncoding("utf8")) {
    value += chunk;
    if (value.length > 8192) throw new Error("X callback URL is too long");
  }
  return value.trim();
}

function xConfiguration() {
  return z.object({
    UPTODO_X_CLIENT_ID: z.string().min(1),
    UPTODO_X_CLIENT_SECRET: z.string().min(1).optional(),
    UPTODO_X_REDIRECT_URI: z.url(),
    UPTODO_X_CREDENTIAL_KEY: key.transform(value => Buffer.from(value, "base64url")),
    UPTODO_X_PRICE_VERSION: z.string().min(1).max(128),
    UPTODO_X_PRICE_VALID_UNTIL: utc,
    UPTODO_X_IDENTITY_MAX_MICROS: z.coerce.number().int().positive(),
    UPTODO_X_POST_MAX_MICROS: z.coerce.number().int().positive(),
  }).parse(env);
}

async function main() {
  if (!action || action === "--help") {
    return { usage: [
      "grok-inspect MANIFEST [MEDIA_DIRECTORY] [PRIVATE_OUTPUT]",
      "grok-import WORKSPACE MANIFEST CONFIRMED_SHA256 [MEDIA_DIRECTORY]",
      "x-begin WORKSPACE",
      "x-finish WORKSPACE < CALLBACK_URL_FILE",
      "x-disconnect WORKSPACE",
      "x-backfill WORKSPACE",
      "tick WORKSPACE",
      "history WORKSPACE",
      "spend WORKSPACE",
      "spend-attempts WORKSPACE",
      "settle WORKSPACE ATTEMPT_ID CHARGED_MICROS [PROVIDER_OPERATION_ID]",
    ] };
  }
  if (action === "grok-inspect") {
    const result = await inspectGrok(await archive(args[0]), args[1] || undefined);
    if (args[2]) {
      await writeFile(args[2], JSON.stringify(result.retained, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    }
    return result.report;
  }
  if (!["grok-import", "x-begin", "x-finish", "x-disconnect", "x-backfill", "tick", "history",
    "spend", "spend-attempts", "settle"].includes(action)) {
    throw new Error("Unknown automation command. Run with --help for usage.");
  }
  const db = database(z.url().parse(env.DATABASE_URL), env.DATABASE_DRIVER === "neon" ? "neon" : "postgres");
  const workspace = ID.parse(args[0]);
  if (action === "spend") return new SpendLedger(db).balance(workspace);
  if (action === "spend-attempts") return new SpendLedger(db).outstanding(workspace);
  if (action === "settle") {
    const ledger = new SpendLedger(db);
    await ledger.settle({ workspace, attemptId: z.uuid().parse(args[1]),
      chargedMicros: z.string().regex(/^\d+$/).transform(Number).parse(args[2]), providerOperationId: args[3] });
    return ledger.balance(workspace);
  }
  if (action === "history") return routineHistory(db, workspace);
  if (action === "grok-import") {
    const store = args[3] ? configuredMedia(env) : undefined;
    return applyGrok({ db, captureKey: key.parse(env.UPTODO_CAPTURE_V2_KEY), workspace,
      bytes: await archive(args[1]), confirmedHash: args[2] ?? "", mediaDirectory: args[3],
      media: store ? new Media(db, store) : undefined });
  }
  if (action === "tick" && !env.UPTODO_X_CLIENT_ID) {
    return { routines: await runRoutines({ db, captureKey: key.parse(env.UPTODO_CAPTURE_V2_KEY), workspace }) };
  }
  if (action === "x-disconnect") {
    await db.query("DELETE FROM cloud_x_connections WHERE workspace=$1", [workspace]);
    return { disconnected: true };
  }
  const config = xConfiguration();
  const x = new XBookmarks(db, {
    clientId: config.UPTODO_X_CLIENT_ID, clientSecret: config.UPTODO_X_CLIENT_SECRET,
    redirectUri: config.UPTODO_X_REDIRECT_URI, encryptionKey: config.UPTODO_X_CREDENTIAL_KEY,
    tariff: { priceVersion: config.UPTODO_X_PRICE_VERSION, priceValidUntil: config.UPTODO_X_PRICE_VALID_UNTIL,
      identityMaximumMicros: config.UPTODO_X_IDENTITY_MAX_MICROS, postMaximumMicros: config.UPTODO_X_POST_MAX_MICROS },
  });
  if (action === "x-begin") return { authorizationUrl: await x.begin(workspace) };
  if (action === "x-finish") return { accountId: await x.finish(workspace, await stdin()) };
  const captureKey = key.parse(env.UPTODO_CAPTURE_V2_KEY);
  if (action === "x-backfill") return syncBookmarks({ db, x, captureKey, workspace, kind: "backfill", period: "initial" });
  return { routines: await runRoutines({ db, x, captureKey, workspace }) };
}

try {
  console.log(JSON.stringify(await main(), null, 2));
} catch (error) {
  if (error instanceof z.ZodError) {
    console.error(error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("\n"));
  } else {
    console.error(error instanceof Error ? error.message : "Automation command failed");
  }
  process.exitCode = 1;
}
