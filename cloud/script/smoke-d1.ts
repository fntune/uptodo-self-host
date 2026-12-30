import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ID } from "@uptodo/protocol";
import { z } from "zod";
import { secret } from "../src/credentials.js";
import { attachments, sample } from "./smoke-attachment.js";
import { check, CheckError, connect, json, register, revoke, verifyCapture, verifyDelivery, verifyFeed } from "./smoke-client.js";

const settings = z.object({
  UPTODO_ORIGIN: z.url({ protocol: /^https?$/ }),
  UPTODO_REGISTRATION_KEY: z.string().min(32).max(512),
  username: z.string().regex(/^[a-zA-Z0-9._-]{3,64}$/),
  password: z.string().min(15).max(512),
  workspace: ID,
});

export function installationTarget(origin: string, vercel: boolean) {
  const target = new URL(origin);
  if (vercel) {
    check(target.origin === origin && target.protocol === "https:" && /^uptodo-hobby-check[a-z0-9-]*\.vercel\.app$/.test(target.host),
      "Use the exact HTTPS origin of a disposable uptodo-hobby-check Vercel project.");
    return { local: false, storage: "vercel-blob" } as const;
  }
  const local = ["localhost", "127.0.0.1"].includes(target.hostname);
  const disposable = target.protocol === "https:" && /^uptodo-d1-check[a-z0-9-]*\.[a-z0-9-]+\.workers\.dev$/.test(target.host);
  check(target.origin === origin && (local || disposable), "Use the exact local origin or a disposable uptodo-d1-check Worker.");
  return { local, storage: "r2" } as const;
}

async function run() {
  const { values } = parseArgs({ options: {
    settings: { type: "string" }, redeploy: { type: "boolean" }, vercel: { type: "boolean", default: false },
  } });
  check(values.settings, "Supply --settings with a private JSON file.");
  const input = settings.safeParse(JSON.parse(await readFile(values.settings, "utf8")));
  check(input.success, "Check the server origin, setup key, username, password and workspace in the settings file.");
  const { UPTODO_ORIGIN: origin, UPTODO_REGISTRATION_KEY: registrationKey, username, password, workspace } = input.data;
  const { local, storage } = installationTarget(origin, values.vercel);
  const media = attachments(origin, workspace, storage);
  const [, capabilities] = await Promise.all([
    media.request("/health", {}, 200), media.request("/api/capabilities"), media.request("/mcp", { method: "POST" }, 401),
  ]);
  check(z.object({
    authMode: z.literal("accounts"), registrationKeyRequired: z.literal(true), research: z.literal(true),
    protocol: z.literal(2), sharedCommands: z.literal(true), attachments: z.literal(true),
  }).safeParse(await capabilities.json()).success, "The server requires private setup, shared commands, attachments and a queue.");
  const credentials = { username, password, workspace };
  if (!values.redeploy) {
    const blocked = await json(origin, "/api/device", { ...credentials, action: "signup" });
    check(blocked.status === 401, `Registration without a key returned HTTP ${blocked.status}. Expected 401.`);
  }
  const device = await json(origin, "/api/device", values.redeploy ? credentials : { ...credentials, action: "signup", registrationKey });
  check(device.ok, `Device ${values.redeploy ? "sign-in" : "registration"} failed with HTTP ${device.status}.`);
  const { token } = z.object({ workspace: z.literal(workspace), token: z.string().min(1) }).parse(await device.json());
  const headers = { Authorization: `Bearer ${token}` };
  try {
    const replay = await json(origin, "/api/device", {
      action: "signup", registrationKey, username: "check-" + randomUUID(), workspace: randomUUID(), password: secret(),
    });
    check(replay.status === 401, `Registration with the used key returned HTTP ${replay.status}. Expected 401.`);
    if (values.redeploy) {
      await verifyFeed(origin, token);
      console.log("After redeployment, sign-in succeeded, the original note persisted and the used setup key returned HTTP 401.");
      return;
    }
    console.log("Registration succeeded once. Missing and used keys both returned HTTP 401.");
    await media.post("/api/v2/workspace", {}, token);
    const file = sample();
    const capture = await media.upload(file, token);
    await media.download(file, token);
    await media.remove(capture, token);
    await media.download(file, token, 404);
    console.log(storage === "r2" ? "R2 returned the original bytes. Upload replay returned HTTP 401."
      : "Private Blob returned the original bytes. It refused anonymous reads and a second upload.");
    console.log("Deletion queued erasure and blocked download with HTTP 404.");

    const client = new Client({ name: "UpTodo installation verification", version: "1" });
    try {
      const clientId = await register(origin);
      const access = await connect(client, origin, clientId, credentials);
      try {
        const requestId = await verifyCapture(client, origin, token);
        console.log("MCP search, source fetch and the device feed returned the exact saved note.");
        await verifyDelivery(client, new Set([requestId]), local);
      } finally {
        await revoke(origin, clientId, access);
      }
      console.log("The revoked OAuth token returned HTTP 401.");
    } finally { await client.close(); }
  } finally {
    await media.request("/api/device", { method: "DELETE", headers }, 204);
    await media.request("/api/items", { headers }, 401);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  run().catch((error: unknown) => {
    // SDK and schema errors may contain the setup key, tokens or credentials.
    console.error(error instanceof CheckError ? error.message : "Installation verification failed. Check the private settings and server logs.");
    process.exitCode = 1;
  });
}
