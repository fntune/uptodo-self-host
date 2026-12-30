import { z } from "zod";
import { monthlyLimitMicros, type SpendLedger } from "../../automation/budget.js";

export const providerProfile = z.object({
  endpoint: z.url({ protocol: /^https$/ }).refine(value => {
    const url = new URL(value);
    return !url.username && !url.password && !url.search && !url.hash;
  }),
  key: z.string().min(1),
  model: z.string().min(1).max(100),
  priceVersion: z.string().min(1).max(128),
  priceValidUntil: z.coerce.date(),
  maximumMicros: z.coerce.number().int().positive().max(monthlyLimitMicros),
  ffmpeg: z.string().min(1).default("ffmpeg"),
});
type ProviderProfile = z.infer<typeof providerProfile>;

export type PaidText =
  | { kind: "budget" | "unavailable" }
  | { kind: "text"; text: string };

export async function paidText(
  ledger: SpendLedger, config: ProviderProfile, attempt: { workspace: string; attemptId: string },
  provider: "transcription" | "videoVision", body: BodyInit, decode: (value: unknown) => string | undefined,
  authorize: () => Promise<boolean>, signal: AbortSignal, send: typeof fetch,
): Promise<PaidText> {
  if (signal.aborted || !await authorize()) return { kind: "unavailable" };
  const { maximumMicros, priceVersion, priceValidUntil } = config;
  if (!await ledger.reserve({ ...attempt, provider, maximumMicros, priceVersion, priceValidUntil })) {
    return { kind: "budget" };
  }
  if (signal.aborted || !await authorize()) {
    await ledger.settle({ ...attempt, chargedMicros: 0 });
    return { kind: "unavailable" };
  }
  let requestId: string | undefined;
  let response: Response;
  try {
    response = await send(config.endpoint, {
      method: "POST", redirect: "error", body,
      headers: {
        Authorization: `Bearer ${config.key}`,
        ...(typeof body === "string" ? { "Content-Type": "application/json" } : {}),
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(40_000)]),
    });
    requestId = response.headers.get("x-request-id")?.slice(0, 256) || undefined;
  } catch {
    await ledger.unresolved(attempt);
    return { kind: "unavailable" };
  }
  if (!response.ok) {
    await ledger.unresolved({ ...attempt, providerOperationId: requestId });
    await response.body?.cancel().catch(() => undefined);
    return { kind: "unavailable" };
  }
  await ledger.settle({ ...attempt, chargedMicros: maximumMicros, basis: "upperBound", providerOperationId: requestId });
  if (!response.body) return { kind: "unavailable" };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let output = "";
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 200_000) {
        await reader.cancel();
        return { kind: "unavailable" };
      }
      output += decoder.decode(chunk.value, { stream: true });
    }
    output += decoder.decode();
    const text = decode(JSON.parse(output))?.replace(/\x00/g, "").trim();
    if (text !== undefined) return { kind: "text", text };
  } catch {
    return { kind: "unavailable" };
  } finally {
    reader.releaseLock();
  }
  return { kind: "unavailable" };
}
