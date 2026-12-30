import { createHash, randomBytes } from "node:crypto";

export function secret(): string { return randomBytes(32).toString("base64url"); }
export function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
