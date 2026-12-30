import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { SourceEvidence } from "../model.js";
import type { StoredObject } from "./store.js";
import { inScratch, verifiedBytes } from "./input.js";

const execute = promisify(execFile);
const pageLimit = 25;
const pixelLimit = 12_000_000;
const outputLimit = 120_000;
const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
export const documentTypes = ["application/pdf", "image/png", "image/jpeg"];

export interface DocumentProfile {
  pdf: string;
  ocr: string;
}
export function configuredDocuments(env: NodeJS.ProcessEnv = process.env): DocumentProfile | undefined {
  if (env.UPTODO_EXTRACT_DOCUMENTS !== "1") return;
  return { pdf: env.UPTODO_PDFTOTEXT || "pdftotext", ocr: env.UPTODO_TESSERACT || "tesseract" };
}

function jpegPixels(input: Buffer): number {
  if (input[0] !== 0xff || input[1] !== 0xd8) return 0;
  for (let pos = 2; pos + 8 < input.length;) {
    if (input[pos++] !== 0xff) return 0;
    while (input[pos] === 0xff) pos++;
    const marker = input[pos++];
    if (marker === undefined || pos + 7 >= input.length || marker === 0xda || marker === 0xd9) return 0;
    const size = input.readUInt16BE(pos);
    if (size < 2 || pos + size > input.length) return 0;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return size >= 8 ? input.readUInt16BE(pos + 3) * input.readUInt16BE(pos + 5) : 0;
    }
    pos += size;
  }
  return 0;
}

function acceptable(input: Buffer, mime: string): boolean {
  if (mime === "application/pdf") return input.subarray(0, 5).toString("ascii") === "%PDF-";
  const pixels = mime === "image/jpeg" ? jpegPixels(input) :
    mime === "image/png" && input.length >= 24 && input.subarray(0, 8).equals(pngMagic)
      && input.toString("ascii", 12, 16) === "IHDR" ? input.readUInt32BE(16) * input.readUInt32BE(20) : 0;
  return pixels > 0 && pixels <= pixelLimit;
}

export async function extractDocument(object: StoredObject, input: { mime: string; hash: string; attachmentId: string },
  profile: DocumentProfile, signal: AbortSignal): Promise<SourceEvidence | undefined> {
  const bytes = await verifiedBytes(object, input.hash, 12 * 1024 * 1024);
  if (!bytes || !acceptable(bytes, input.mime)) return;
  const pdf = input.mime === "application/pdf";
  const { stdout } = await inScratch(bytes, (path, cwd) => execute(pdf ? profile.pdf : profile.ocr,
    pdf ? ["-f", "1", "-l", String(pageLimit), "-enc", "UTF-8", path, "-"] :
      [path, "stdout", "-l", "eng", "quiet"], {
      cwd, signal, env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, OMP_THREAD_LIMIT: "1" },
      timeout: 20_000, killSignal: "SIGKILL", encoding: "utf8", maxBuffer: outputLimit,
    }));
  const body = stdout.replace(/\x00/g, "").trim();
  if (!body) return;
  return {
    adapter: pdf ? "poppler:pdf-text:v1" : "tesseract:eng:v1", body, metadata: {},
    coverage: pdf
      ? { kind: "pdfText", attachmentId: input.attachmentId, pageLimit }
      : { kind: "ocr", attachmentId: input.attachmentId, language: "eng" },
  };
}
