import { z } from "zod";
import { ID } from "./items.js";

const trackingParameters = new Set([
  "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "utm_id", "fbclid", "gclid",
]);

export function sourceIdentity(original: string): string | undefined {
  if (/\p{Cc}/u.test(original)) return;
  const url = URL.parse(original);
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) return;
  const [first, second, third, fourth] = url.pathname.slice(1).split("/");
  const host = url.hostname;
  if (host === "youtu.be" && first && /^[\w-]{11}$/.test(first)) return `youtube:${first}`;
  if (["youtube.com", "www.youtube.com", "m.youtube.com"].includes(host)) {
    const id = url.pathname === "/watch" ? url.searchParams.get("v")
      : first && ["shorts", "live", "embed"].includes(first) ? second : undefined;
    if (id && /^[\w-]{11}$/.test(id)) return `youtube:${id}`;
  }
  if (["x.com", "www.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com"].includes(host)) {
    const id = second === "status" ? third : first === "i" && second === "web" && third === "status" ? fourth : undefined;
    if (id && /^\d+$/.test(id)) return `x:${id}`;
  }
  if (["instagram.com", "www.instagram.com"].includes(host)) {
    if (first && ["p", "reel", "reels", "tv"].includes(first) && second && /^[\w-]+$/.test(second)) return `instagram:${second}`;
  }
  if (url.search) {
    const retained = url.search.slice(1).split("&").filter(part => !trackingParameters.has(part.split("=", 1)[0]));
    url.search = retained.length ? `?${retained.join("&")}` : "";
  }
  return `web:${url}`;
}

const text = z.string().refine(
  value => !/[\u0000\ud800-\udfff]/u.test(value),
  "Text contains an unsupported character",
);
const address = text.max(8192).transform((original, context) => {
  const identity = sourceIdentity(original);
  if (!identity) {
    context.addIssue({ code: "custom", message: "Enter a complete HTTP or HTTPS link without credentials" });
    return z.NEVER;
  }
  return { original, identity };
});

export const CloudLinkCapture = z.strictObject({
  version: z.literal(2),
  requestId: z.uuid().transform(value => value.toLowerCase()),
  workspaceId: ID,
  provisionalItemId: ID.optional(),
  grantEpoch: z.union([z.number().int().positive(), z.literal("current")]).optional(),
  visibility: z.literal("cloud"),
  intent: z.literal("save"),
  input: z.strictObject({
    type: z.literal("link"),
    url: address,
    suppliedText: text.max(1_000_000).default(""),
    attachments: z.tuple([]).default([]),
  }),
  title: text.max(1000).default(""),
  userNote: text.max(1_000_000).default(""),
  tags: z.array(text.max(100)).max(100).optional(),
  sourceId: ID.optional(),
  provenance: z.strictObject({
    entrypoint: text.trim().min(1).max(128),
    capturedAt: z.number().int().nonnegative().optional(),
    sourceApp: text.max(512).optional(),
  }),
});
export type CloudLinkCapture = z.infer<typeof CloudLinkCapture>;

export const CloudCaptureReceipt = z.strictObject({
  requestId: z.uuid(),
  occurrenceId: z.uuid(),
  itemId: ID,
  grantEpoch: z.coerce.number().int().positive(),
  version: z.coerce.number().int().nonnegative(),
  disposition: z.enum(["created", "addedCapture"]),
  durability: z.literal("server"),
  delivery: z.tuple([]),
});
export type CloudCaptureReceipt = z.infer<typeof CloudCaptureReceipt>;
