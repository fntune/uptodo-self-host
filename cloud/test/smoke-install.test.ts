import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { attachments, sample } from "../script/smoke-attachment.js";
import { installationTarget } from "../script/smoke-d1.js";

const origin = "https://uptodo-hobby-check-abc.vercel.app";
const worker = "https://uptodo-d1-check-abc.example.workers.dev";

afterEach(() => { vi.unstubAllGlobals(); });

it("requires an explicit Vercel target and keeps the Worker and local checks separate", () => {
  expect(installationTarget(origin, true)).toEqual({ local: false, storage: "vercel-blob" });
  expect(installationTarget(worker, false)).toEqual({ local: false, storage: "r2" });
  expect(installationTarget("http://127.0.0.1:8787", false)).toEqual({ local: true, storage: "r2" });
  expect(() => installationTarget(origin, false)).toThrow("Worker");
  for (const other of [worker, "http://localhost", "https://uptodo.vercel.app", origin + "/", origin + ".example.org",
    origin + ":9000", origin.replace("https:", "http:"), origin.replace("//", "//user@")]) {
    expect(() => installationTarget(other, true)).toThrow("Vercel");
  }
});

function uploadCheck(options: { host?: string; authorization?: string; anonymous?: number; replay?: number } = {}) {
  const file = sample();
  const pathname = "uptodo/objects/" + randomUUID();
  const grant = new URL("https://vercel.com/api/blob/");
  if (options.host) grant.host = options.host;
  grant.search = new URLSearchParams({
    pathname, "vercel-blob-delegation": "fixture", "vercel-blob-signature": "fixture",
    "vercel-blob-allow-overwrite": "false", "vercel-blob-add-random-suffix": "false",
  }).toString();
  const privateUrl = "https://test.private.blob.vercel-storage.com/" + pathname;
  let uploaded = false;
  const send = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url === origin + "/api/v2/captures") return Response.json({
      requestId: randomUUID(), occurrenceId: randomUUID(), itemId: "fixture", grantEpoch: 1, version: 1,
      disposition: "created", durability: "server", delivery: [],
    });
    if (url === origin + "/api/v2/attachments/upload") return Response.json({
      state: "staged", attachment: file.attachment, url: grant.href,
      headers: { "Content-Type": file.attachment.mediaType, Authorization: options.authorization },
    });
    if (url === origin + file.path + "/finalize") return Response.json({ state: "ready", attachment: file.attachment });
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).has("Authorization")).toBe(false);
    if (url === privateUrl) return new Response(null, { status: options.anonymous ?? 403 });
    expect(url).toBe(grant.href);
    expect(init?.method).toBe("PUT");
    expect(init?.body).toEqual(file.bytes);
    if (uploaded) return new Response(null, { status: options.replay ?? 409 });
    uploaded = true;
    return Response.json({ url: privateUrl, pathname });
  });
  vi.stubGlobal("fetch", send);
  return { send, upload: attachments(origin, "workspace", "vercel-blob").upload(file, "device") };
}

it("checks the private file and refuses overwrite before it finalizes the upload", async () => {
  const { upload, send } = uploadCheck();
  await expect(upload).resolves.toMatchObject({ disposition: "created" });
  expect(send).toHaveBeenCalledTimes(6);
});

it("stops before sending bytes to another host or forwarding credentials", async () => {
  for (const options of [{ host: "vercel.com.example.org" }, { authorization: "Bearer fixture" }]) {
    const { upload, send } = uploadCheck(options);
    await expect(upload).rejects.toThrow("Vercel Blob");
    expect(send).toHaveBeenCalledTimes(2);
  }
});

it("fails for a public file or a second successful upload", async () => {
  await expect(uploadCheck({ anonymous: 200 }).upload).rejects.toThrow("Anonymous Blob download returned HTTP 200");
  await expect(uploadCheck({ replay: 200 }).upload).rejects.toThrow("Repeated Blob upload returned HTTP 200");
});
