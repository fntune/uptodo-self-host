import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { check, connect, json, register, revoke, verifyCapture, verifyDelivery } from "./smoke-client.js";
import { database } from "../src/db.js";
import { secret } from "../src/auth.js";

const { values: { staging, settings } } = parseArgs({ options: {
  staging: { type: "boolean" }, settings: { type: "string" },
} });
const input = z.object({
  UPTODO_ORIGIN: z.url({ protocol: /^https?$/ }),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  DATABASE_DRIVER: z.enum(["postgres", "neon"]).default("postgres"),
  UPTODO_REGISTRATION_KEY: z.string().min(32).optional(),
}).parse(settings === undefined ? process.env : JSON.parse(await readFile(settings, "utf8")));
const origin = input.UPTODO_ORIGIN;
const target = new URL(origin);
const local = ["127.0.0.1", "localhost"].includes(target.hostname);
check(origin === target.origin && (local || target.protocol === "https:"), "Use the exact HTTPS server origin.");
const features = z.object({
  authMode: z.enum(["accounts", "owner"]).optional(), research: z.boolean().optional(),
  registrationKeyRequired: z.boolean().optional(), sharedCommands: z.boolean().optional(),
}).parse(await (await fetch(new URL("/api/capabilities", origin), { redirect: "error" })).json());
if (staging) {
  check(features.authMode === "accounts" && features.registrationKeyRequired === true &&
    features.sharedCommands === true && features.research === true,
    "Staging requires private registration, shared commands and a research queue.");
  check(!!input.UPTODO_REGISTRATION_KEY, "The staging invitation key is missing.");
}
const username = features.authMode === "accounts" ? "check-" + randomUUID() : undefined;
const password = username ? secret() : z.object({ password: z.string() })
  .parse(JSON.parse(await readFile(new URL("../../build/cloud-credentials.json", import.meta.url), "utf8"))).password;
const workspace = `validation-${randomUUID()}`;
const db = database(input.DATABASE_URL, input.DATABASE_DRIVER);
let clientId = "";
const client = new Client({ name: "UpTodo deployment verification", version: "1" });
async function verifyQueue(requestId: string) {
  const expected = new Set([requestId]);
  if (staging) {
    // The capture must exist in the connected test database before seeding this disposable workspace.
    const extra = await db.query(`INSERT INTO cloud_items(workspace,id,kind,fields)
      SELECT i.workspace, 'video-' || n, 'resource', '{"title":"Lighthouse robotics"}'::jsonb
      FROM cloud_items i CROSS JOIN generate_series(1,92) n
      WHERE i.workspace=$1 AND i.id=$2 AND NOT i.deleted RETURNING id`, [workspace, requestId]);
    check(extra.length === 92, "The staging database does not contain the test capture.");
    for (const row of extra) expected.add(z.string().parse(row.id));
  }
  await verifyDelivery(client, expected, local);
}
try {
  check((await fetch(`${origin}/health`)).status === 200, "Health check failed");
  check((await json(origin, "/mcp", {})).status === 401, "MCP must require authentication");
  const credentials = { workspace, username, password };
  if (staging) {
    const blocked = await json(origin, "/api/device", { ...credentials, action: "signup" });
    check(blocked.status === 401, `Expected refusal without an invitation. Received HTTP ${blocked.status}.`);
  }
  const login = await json(origin, "/api/device", { ...credentials, action: username ? "signup" : undefined, registrationKey: input.UPTODO_REGISTRATION_KEY });
  check(login.ok, `Device registration failed with HTTP ${login.status}.`);
  const session = z.object({ token: z.string().min(1), workspace: z.literal(workspace) });
  const device = session.parse(await login.json());
  if (staging) {
    const web = await json(origin, "/api/session", credentials);
    check(web.ok, `Web sign-in failed with HTTP ${web.status}.`);
    session.parse(await web.json());
  }
  clientId = await register(origin);
  const access = await connect(client, origin, clientId, credentials);
  const requestId = await verifyCapture(client, origin, device.token);
  if (features.research) await verifyQueue(requestId);
  if (staging) {
    await revoke(origin, clientId, access);
    console.log("Passed invitation, web sign-in and revocation checks.");
  }
} finally {
  try {
    await client.close();
  } finally {
    await db.transaction(async tx => {
      await tx.query("DELETE FROM cloud_connections WHERE membership_id IN (SELECT id FROM cloud_memberships WHERE workspace=$1)", [workspace]);
      await tx.query("DELETE FROM cloud_memberships WHERE workspace=$1", [workspace]);
      if (username) await tx.query("DELETE FROM cloud_accounts WHERE username=$1", [username]);
      await tx.query("DELETE FROM cloud_revisions WHERE workspace=$1", [workspace]);
      await tx.query("DELETE FROM cloud_items WHERE workspace=$1", [workspace]);
      await tx.query("DELETE FROM audit WHERE workspace=$1", [workspace]);
      await tx.query("DELETE FROM oauth_state WHERE key=$1 OR key=$2 OR value->>'workspace'=$3 OR ($4<>'' AND value->>'clientId'=$4)", [`workspace:${workspace}`, `client:${clientId}`, workspace, clientId]);
      await tx.query("DELETE FROM cloud_grants WHERE workspace=$1", [workspace]);
      await tx.query("DELETE FROM cloud_shared_changes WHERE workspace=$1", [workspace]);
      await tx.query("DELETE FROM cloud_workspaces WHERE workspace=$1", [workspace]);
    });
    console.log("Removed deployment verification fixtures and credentials.");
  }
}
console.log("Passed health, authentication, OAuth, MCP, capture, search, source and native change checks.");
