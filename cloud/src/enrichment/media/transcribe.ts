import { execFile } from "node:child_process";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type { SpendLedger } from "../../automation/budget.js";
import { decoderInput } from "./input.js";
import { paidText, providerProfile } from "./provider.js";

const execute = promisify(execFile);
export const segmentSeconds = 60;
export const maximumSeconds = 20 * 60;
export const maximumAudioBytes = 50 * 1024 * 1024;
const samplesPerSecond = 16_000;
const bytesPerSecond = samplesPerSecond * 2;
const containers: Readonly<Record<string, string>> = {
  "audio/mpeg": "mp3", "audio/mp4": "mov", "audio/wav": "wav", "audio/ogg": "ogg",
  "audio/webm": "matroska", "video/mp4": "mov", "video/quicktime": "mov", "video/webm": "matroska",
};
export const audioTypes = Object.keys(containers);

export type TranscriptProfile = z.infer<typeof providerProfile>;

export function configuredTranscript(env: NodeJS.ProcessEnv = process.env): TranscriptProfile | undefined {
  if (!env.UPTODO_TRANSCRIPTION_ENDPOINT) return;
  return providerProfile.parse({
    endpoint: env.UPTODO_TRANSCRIPTION_ENDPOINT, key: env.UPTODO_TRANSCRIPTION_KEY, model: env.UPTODO_TRANSCRIPTION_MODEL,
    priceVersion: env.UPTODO_TRANSCRIPTION_PRICE_VERSION, priceValidUntil: env.UPTODO_TRANSCRIPTION_PRICE_VALID_UNTIL,
    maximumMicros: env.UPTODO_TRANSCRIPTION_MAX_MICROS_PER_SEGMENT, ffmpeg: env.UPTODO_FFMPEG || undefined,
  });
}

export interface Segment {
  wav: Buffer;
  durationMs: number;
}

function wav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(samplesPerSecond, 24);
  header.writeUInt32LE(bytesPerSecond, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export async function extractSegment(
  path: string, mime: string, offset: number, ffmpeg: string, signal: AbortSignal,
): Promise<Segment | undefined> {
  const container = containers[mime];
  if (!container) return;
  const cwd = dirname(path);
  const { stdout } = await execute(ffmpeg, [
    "-nostdin", "-hide_banner", "-v", "error", "-threads", "1", ...decoderInput(container),
    "-ss", String(offset), "-i", path, "-map", "0:a:0",
    "-t", String(segmentSeconds), "-ac", "1", "-ar", String(samplesPerSecond), "-f", "s16le", "pipe:1",
  ], {
    cwd, env: { PATH: process.env.PATH, HOME: cwd }, signal, timeout: 25_000, killSignal: "SIGKILL",
    encoding: "buffer", maxBuffer: bytesPerSecond * segmentSeconds + 16_384,
  });
  if (!stdout.length || stdout.length > bytesPerSecond * segmentSeconds || stdout.length % 2) return;
  return { wav: wav(stdout), durationMs: Math.max(1, Math.floor(stdout.length * 1000 / bytesPerSecond)) };
}

type Transcription =
  | { kind: "budget" }
  | { kind: "unavailable" }
  | { kind: "transcript"; text: string };

export async function transcribe(
  ledger: SpendLedger, config: TranscriptProfile, attempt: { workspace: string; attemptId: string },
  segment: Segment, authorize: () => Promise<boolean>, signal: AbortSignal, send = fetch,
): Promise<Transcription> {
  if (segment.durationMs > segmentSeconds * 1000 || segment.wav.length > bytesPerSecond * segmentSeconds + 44) {
    return { kind: "unavailable" };
  }
  const form = new FormData();
  form.append("model", config.model);
  form.append("file", new Blob([new Uint8Array(segment.wav)], { type: "audio/wav" }), "segment.wav");
  form.append("response_format", "json");
  const response = await paidText(ledger, config, attempt, "transcription", form, value => {
    const parsed = z.object({ text: z.string().max(60_000) }).safeParse(value);
    return parsed.success ? parsed.data.text : undefined;
  }, authorize, signal, send);
  return response.kind === "text" ? { kind: "transcript", text: response.text } : response;
}
