import { createHash, randomUUID } from "node:crypto";
import { CloudCaptureReceipt, SharedReceipt, type CloudLinkCapture, type SharedCommand } from "@uptodo/protocol";
import { z } from "zod";
import { check } from "./smoke-client.js";

export function sample() {
  const id = randomUUID();
  const bytes = Buffer.from(`Private UpTodo attachment check ${id}\n`);
  const attachment = {
    id, role: "original", mediaType: "text/plain", byteLength: bytes.length,
    contentHash: createHash("sha256").update(bytes).digest("hex"),
  };
  return { bytes, attachment, path: `/api/v2/attachments/${id}` };
}
type Sample = ReturnType<typeof sample>;

export function attachments(origin: string, workspace: string) {
  async function request(path: string, options: RequestInit = {}, expected?: number) {
    const response = await fetch(origin + path, { ...options, redirect: "error", signal: AbortSignal.timeout(30_000) });
    check(expected === undefined ? response.ok : response.status === expected,
      `${options.method ?? "GET"} ${path} returned HTTP ${response.status}.`);
    return response;
  }
  async function post(path: string, body: unknown, token?: string): Promise<unknown> {
    const headers = new Headers({ "Content-Type": "application/json" });
    if (token) headers.set("Authorization", `Bearer ${token}`);
    return (await request(path, { method: "POST", headers, body: JSON.stringify(body) })).json();
  }
  async function download(file: Sample, token: string, expected = 200) {
    const response = await request(file.path, { headers: { Authorization: `Bearer ${token}` } }, expected);
    if (expected === 200) {
      check(file.bytes.equals(Buffer.from(await response.arrayBuffer())), "An attachment did not match its original bytes.");
    } else await response.body?.cancel();
  }
  async function upload({ attachment, bytes, path }: Sample, token: string) {
    const capture = CloudCaptureReceipt.parse(await post("/api/v2/captures", {
      version: 2, workspaceId: workspace, requestId: randomUUID(), visibility: "cloud", intent: "save",
      input: { type: "link", url: `https://example.invalid/${attachment.id}` }, provenance: { entrypoint: "media-check" },
    } satisfies z.input<typeof CloudLinkCapture>, token));
    check(capture.disposition === "created", "The capture did not create an independent source.");
    const { itemId, occurrenceId, grantEpoch } = capture;
    const grant = z.object({
      state: z.literal("staged"), url: z.string(), headers: z.record(z.string(), z.string()),
      attachment: z.object({ id: z.literal(attachment.id) }),
    }).parse(await post("/api/v2/attachments/upload", { itemId, occurrenceId, grantEpoch, attachment }, token));
    const content = "/api/v2/attachments/content";
    const headers = new Headers(grant.headers);
    check(grant.url === origin + content && headers.get("If-None-Match") === "*" &&
      /^Bearer \S+$/.test(headers.get("Authorization") ?? "") &&
      headers.get("Content-Type") === attachment.mediaType && headers.get("Content-Length") === String(bytes.length),
      "Expected a conditional same-origin upload grant with a bearer token, content type and length.");
    const put = { method: "PUT", headers, body: bytes };
    await (await request(content, put, 201)).body?.cancel();
    await (await request(content, put, 401)).body?.cancel();
    z.object({ state: z.literal("ready"), attachment: z.object({
      id: z.literal(attachment.id), contentHash: z.literal(attachment.contentHash),
    }) }).parse(await post(path + "/finalize", {}, token));
    return capture;
  }

  async function remove(capture: CloudCaptureReceipt, token: string) {
    const { itemId, grantEpoch, version } = capture;
    const receipt = SharedReceipt.parse(await post("/api/v2/commands", {
      version: 2, op: "delete", commandId: randomUUID(), itemId, grantEpoch, baseVersion: version,
    } satisfies SharedCommand, token));
    check(receipt.state === "deleted" && receipt.status === "accepted" && receipt.mediaErasurePending,
      "The source did not enter the erasure queue.");
  }

  return { request, post, upload, download, remove };
}
