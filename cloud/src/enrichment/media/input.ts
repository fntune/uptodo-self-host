import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StoredObject } from "./store.js";

export function decoderInput(container: string) {
  return [
    "-max_alloc", "50000000", "-protocol_whitelist", "file,pipe", "-f", container,
    ...(container === "mov" ? ["-enable_drefs", "0"] : []),
  ];
}

export async function verifiedBytes(object: StoredObject, hash: string, maximumBytes: number): Promise<Buffer | undefined> {
  if (!Number.isSafeInteger(object.byteLength) || object.byteLength <= 0 || object.byteLength > maximumBytes) {
    await object.body.cancel();
    return;
  }
  const bytes = Buffer.allocUnsafe(object.byteLength);
  const reader = object.body.getReader();
  let length = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (length + chunk.value.length > bytes.length) {
        await reader.cancel();
        return;
      }
      bytes.set(chunk.value, length);
      length += chunk.value.length;
    }
  } finally {
    reader.releaseLock();
  }
  if (length === bytes.length && createHash("sha256").update(bytes).digest("hex") === hash) return bytes;
}

export async function inScratch<T>(bytes: Buffer, run: (path: string, directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "uptodo-media-"));
  try {
    const path = join(directory, "input");
    await writeFile(path, bytes, { mode: 0o600 });
    return await run(path, directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export class ScratchOriginal {
  private constructor(readonly path: string, readonly byteLength: number, private readonly directory: string) {}

  static async write(bytes: Buffer): Promise<ScratchOriginal> {
    const directory = await mkdtemp(join(tmpdir(), "uptodo-original-"));
    const path = join(directory, "input");
    try {
      await writeFile(path, bytes, { mode: 0o600 });
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
    return new ScratchOriginal(path, bytes.length, directory);
  }

  async remove(): Promise<void> {
    await rm(this.directory, { recursive: true, force: true });
  }
}

export class OriginalCache {
  private readonly entries = new Map<string, ScratchOriginal>();
  private bytes = 0;

  constructor(private readonly maximumBytes: number) {}

  get(key: string): ScratchOriginal | undefined {
    const original = this.entries.get(key);
    if (!original) return;
    this.entries.delete(key);
    this.entries.set(key, original);
    return original;
  }

  async add(key: string, bytes: Buffer): Promise<ScratchOriginal> {
    await this.remove(key);
    for (const [oldest] of this.entries) {
      if (this.bytes + bytes.length <= this.maximumBytes) break;
      await this.remove(oldest);
    }
    const original = await ScratchOriginal.write(bytes);
    this.entries.set(key, original);
    this.bytes += original.byteLength;
    return original;
  }

  async remove(key: string): Promise<void> {
    const original = this.entries.get(key);
    if (!original) return;
    this.entries.delete(key);
    this.bytes -= original.byteLength;
    await original.remove();
  }

  async clear(): Promise<void> {
    for (const key of [...this.entries.keys()]) await this.remove(key);
  }
}
