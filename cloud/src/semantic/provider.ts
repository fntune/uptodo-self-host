import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { monthlyLimitMicros, SpendLedger } from "../automation/budget.js";

export const chunkCharacters = 1000;
const maximumBytes = chunkCharacters * 4;
const profile = z.object({
  endpoint: z.url({ protocol: /^https$/ }).refine(value => {
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash;
  }),
  key: z.string().min(1),
  model: z.string().min(1).max(100),
  revision: z.string().min(1).max(128),
  dimensions: z.coerce.number().int().min(2).max(2000),
  priceVersion: z.string().min(1).max(128),
  priceValidUntil: z.iso.datetime({ offset: true }).transform(value => new Date(value)),
  maximumMicros: z.coerce.number().int().positive().max(monthlyLimitMicros),
});
export type EmbeddingProfile = z.infer<typeof profile>;

export function configuredEmbedding(env: NodeJS.ProcessEnv = process.env): EmbeddingProfile | undefined {
  if (!env.UPTODO_EMBEDDING_ENDPOINT) return;
  return profile.parse({
    endpoint: env.UPTODO_EMBEDDING_ENDPOINT, key: env.UPTODO_EMBEDDING_KEY, model: env.UPTODO_EMBEDDING_MODEL,
    revision: env.UPTODO_EMBEDDING_REVISION, dimensions: env.UPTODO_EMBEDDING_DIMENSIONS,
    priceVersion: env.UPTODO_EMBEDDING_PRICE_VERSION, priceValidUntil: env.UPTODO_EMBEDDING_PRICE_VALID_UNTIL,
    maximumMicros: env.UPTODO_EMBEDDING_MAX_MICROS_PER_REQUEST,
  });
}

export function embeddingProfileId(config: EmbeddingProfile): string {
  return createHash("sha256").update(JSON.stringify([
    config.endpoint, config.model, config.revision, config.dimensions, chunkCharacters, 1,
  ])).digest("hex");
}

type Embedding = { kind: "vector"; value: number[] } | { kind: "budget" | "unavailable" | "canceled" };
const responseBody = z.object({
  data: z.tuple([z.object({ embedding: z.array(z.number().min(-1e18).max(1e18)).max(2000) })]),
});

async function embeddingVector(response: Response, dimensions: number): Promise<number[] | undefined> {
  const stream = response.body;
  if (!stream) return;
  if (!response.ok) { await stream.cancel(); return; }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > 128_000) { await reader.cancel(); return; }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const parsed = responseBody.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  if (!parsed.success) return;
  const vector = parsed.data.data[0].embedding;
  if (vector.length !== dimensions) return;
  const norm = Math.hypot(...vector);
  if (norm > 0) return vector.map(value => Math.fround(value / norm));
}

export async function embed(
  ledger: SpendLedger, config: EmbeddingProfile, workspace: string, input: string,
  authorize: () => Promise<boolean>, signal: AbortSignal, send: typeof fetch, attemptId: string = randomUUID(),
): Promise<Embedding> {
  if (!input.trim() || Buffer.byteLength(input) > maximumBytes || signal.aborted || !await authorize()) {
    return { kind: "canceled" };
  }
  const { maximumMicros, priceVersion, priceValidUntil } = config;
  const attempt = { workspace, attemptId };
  if (!await ledger.reserve({ ...attempt, provider: "embeddings", maximumMicros, priceVersion, priceValidUntil })) {
    return { kind: "budget" };
  }
  if (!await authorize() || signal.aborted || priceValidUntil <= new Date()) {
    await ledger.settle({ ...attempt, chargedMicros: 0 });
    return { kind: "canceled" };
  }
  let operationId: string | undefined;
  let value: number[] | undefined;
  try {
    const response = await send(config.endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      headers: { Authorization: `Bearer ${config.key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: config.model, input, dimensions: config.dimensions, encoding_format: "float" }),
    });
    operationId = response.headers.get("x-request-id")?.slice(0, 256) || undefined;
    value = await embeddingVector(response, config.dimensions);
  } catch {
    await ledger.unresolved({ ...attempt, providerOperationId: operationId });
    return { kind: "unavailable" };
  }
  if (!value) {
    await ledger.unresolved({ ...attempt, providerOperationId: operationId });
    return { kind: "unavailable" };
  }
  await ledger.settle({ ...attempt, chargedMicros: maximumMicros, basis: "upperBound", providerOperationId: operationId });
  return { kind: "vector", value };
}
