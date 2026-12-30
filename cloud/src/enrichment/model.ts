import { z } from "zod";

export const coverage = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("sourceText"), truncated: z.boolean(), location: z.string().optional() }),
  z.object({
    kind: z.literal("transcript"), attachmentId: z.uuid(),
    startMs: z.number().int().nonnegative(), endMs: z.number().int().positive(),
    limited: z.boolean(),
  }),
  z.object({ kind: z.literal("pdfText"), attachmentId: z.uuid(), pageLimit: z.number().int().positive() }),
  z.object({ kind: z.literal("ocr"), attachmentId: z.uuid(), language: z.literal("eng") }),
  z.object({ kind: z.literal("metadata"), reason: z.enum(["previewOnly", "noReadableText"]) }),
  z.object({ kind: z.literal("unavailable"), reason: z.enum([
    "blockedAddress", "invalidAddress", "unreachable", "oversized", "unsupportedEncoding",
    "unsupportedType", "accessRestricted", "missing", "rateLimited", "invalidSource",
  ]) }),
]);

export const metadata = z.object({
  title: z.string().optional(),
  byline: z.string().optional(),
  description: z.string().optional(),
  siteName: z.string().optional(),
  publishedAt: z.string().optional(),
});
export type SourceMetadata = z.infer<typeof metadata>;

export interface SourceEvidence {
  adapter: string;
  body: string;
  metadata: SourceMetadata;
  coverage: z.infer<typeof coverage>;
}
export type Retrieval =
  | { kind: "finished"; evidence: SourceEvidence }
  | { kind: "retry"; reason: "unreachable" | "rateLimited"; delaySeconds?: number };
