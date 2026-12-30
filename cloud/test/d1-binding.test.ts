import { expect, it } from "vitest";
import { d1Database } from "../src/d1/database.js";

it("does not access D1 or R2 until the Worker receives a request", async () => {
  const db = d1Database({
    get DB(): never { throw new Error("No D1 during validation"); },
    get SETUP(): never { throw new Error("No R2 during validation"); },
  });
  expect(db.d1).toBe(true);
  await expect(db.query("SELECT 1")).rejects.toThrow("No D1 during validation");
  expect(() => db.setupBucket).toThrow("No R2 during validation");
});
