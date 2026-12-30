import type { D1Database, R2Bucket } from "@cloudflare/workers-types/latest/index.js";
import type { Database, Statement } from "../db.js";

export function d1Database(binding: D1Database, setupBucket: R2Bucket): Database {
  function prepare({ text, params = [] }: Statement) {
    const query = binding.prepare(text);
    return params.length ? query.bind(...params) : query;
  }
  return {
    d1: binding,
    setupBucket,
    async query(text, params) {
      return (await prepare({ text, params }).all()).results;
    },
    async batch(statements) {
      if (!statements.length) return [];
      return (await binding.batch<Record<string, unknown>>(statements.map(prepare))).map(result => result.results);
    },
    transaction() {
      throw new Error("D1 requires an atomic batch instead of an interactive transaction.");
    },
  };
}
