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

async function uploadBlob(url: URL, headers: Headers, { bytes, attachment }: Sample) {
  const key = url.searchParams.get("pathname");
  check(url.origin === "https://vercel.com" && url.pathname === "/api/blob/" && !url.username && !url.password && !url.hash &&
    key?.startsWith("uptodo/objects/") && z.uuid().safeParse(key.slice("uptodo/objects/".length)).success &&
    url.searchParams.get("vercel-blob-delegation") && url.searchParams.get("vercel-blob-signature") &&
    url.searchParams.get("vercel-blob-allow-overwrite") === "false" && url.searchParams.get("vercel-blob-add-random-suffix") === "false",
    "Expected a signed Vercel Blob upload URL for one new attachment.");
  const allowedHeaders = ["content-type", "x-content-type", "x-vercel-blob-access", "x-api-version"];
  check(headers.get("Content-Type") === attachment.mediaType && [...headers.keys()].every(name => allowedHeaders.includes(name)) &&
    (!headers.has("x-vercel-blob-access") || headers.get("x-vercel-blob-access") === "private"),
    "Unexpected Vercel Blob upload headers.");

  // Never pass a device credential to Blob or put a signed URL in the error output.
  const put = () => fetch(url, {
    method: "PUT", body: bytes, headers, credentials: "omit", redirect: "error", signal: AbortSignal.timeout(30_000),
  });
  const saved = await put();
  check(saved.ok, `Blob upload returned HTTP ${saved.status}.`);
  const blob = z.object({ url: z.url(), pathname: z.literal(key) }).parse(await saved.json());
  const file = new URL(blob.url);
  check(file.protocol === "https:" && /^[a-z0-9-]+\.private\.blob\.vercel-storage\.com$/.test(file.host) &&
    file.pathname === "/" + key && !file.username && !file.password && !file.search && !file.hash,
    "The uploaded file did not have the expected private Blob address.");
  const [anonymous, replay] = await Promise.all([
    fetch(file, { credentials: "omit", redirect: "error", signal: AbortSignal.timeout(30_000) }), put(),
  ]);
  await Promise.all([anonymous.body?.cancel(), replay.body?.cancel()]);
  check([401, 403, 404].includes(anonymous.status), `Anonymous Blob download returned HTTP ${anonymous.status}.`);
  check([400, 401, 403, 409, 412].includes(replay.status), `Repeated Blob upload returned HTTP ${replay.status}.`);
}

export function attachments(origin: string, workspace: string, storage: "r2" | "vercel-blob" = "r2") {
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
  async function upload(file: Sample, token: string) {
    const { attachment, bytes, path } = file;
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
    const headers = new Headers(grant.headers);
    if (storage === "vercel-blob") {
      await uploadBlob(new URL(grant.url), headers, file);
    } else {
      const content = "/api/v2/attachments/content";
      check(grant.url === origin + content && headers.get("If-None-Match") === "*" &&
        /^Bearer \S+$/.test(headers.get("Authorization") ?? "") &&
        headers.get("Content-Type") === attachment.mediaType && headers.get("Content-Length") === String(bytes.length),
        "Expected a conditional same-origin upload grant with a bearer token, content type and length.");
      const put = { method: "PUT", headers, body: bytes };
      await (await request(content, put, 201)).body?.cancel();
      await (await request(content, put, 401)).body?.cancel();
    }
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
