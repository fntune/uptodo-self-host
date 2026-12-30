import { z } from "zod";
import { hash, secret } from "../credentials.js";
import type { Database } from "../db.js";

const file = "UPTODO-SETUP.txt";
const setup = z.object({
  digest: z.string().nullable(),
  etag: z.string().nullable(),
  current: z.number(),
  claimed_at: z.number().nullable(),
  purged_at: z.number().nullable(),
  has_account: z.number(),
});

function bucket(db: Database) {
  if (!db.setupBucket) throw new Error("Bind a private R2 bucket for setup.");
  return db.setupBucket;
}

async function purge(db: Database) {
  await bucket(db).delete(file);
  await db.query("UPDATE setup SET purged_at=unixepoch() WHERE id=1 AND claimed_at IS NOT NULL");
}

export async function ensureSetup(db: Database, origin?: string): Promise<void> {
  if (!db.d1) return;
  const [row] = await db.query(`
    SELECT digest,etag,expires>unixepoch() AS current,claimed_at,purged_at,
      EXISTS(SELECT 1 FROM cloud_accounts) AS has_account FROM setup WHERE id=1`);
  const state = setup.parse(row);
  if (state.claimed_at !== null) {
    if (state.purged_at === null) await purge(db);
    return;
  }
  if (state.has_account) throw new Error("Setup is inconsistent with the existing account.");
  // The writer has one minute to publish. An interruption leaves no usable token.
  if (state.current && !state.etag) return;
  const store = bucket(db);
  const previous = await store.head(file);
  if (state.current && previous?.etag === state.etag) return;
  const token = secret();
  const digest = hash(token);
  const [reserved] = await db.query(`
    UPDATE setup SET digest=?1,etag=NULL,expires=unixepoch()+60
    WHERE id=1 AND digest IS ?2 AND etag IS ?3 AND claimed_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM cloud_accounts)
    RETURNING id`, [digest, state.digest, state.etag]);
  if (!reserved) return;

  const instructions = [
    "Create your first UpTodo account on your own server.",
    "Keep this file private. The registration key works once and expires in 24 hours.",
    ...(origin ? ["", "For a web account, open the link below.", `${origin}/app#setup/${token}`] : []),
    "",
    "To use the Apple app, create the account there first. Select Your own server, then Create account.",
    "Copy the next line into Registration key.",
    token,
    "Open /health on your server to replace an expired key.",
    "",
  ].join("\n");
  const saved = await store.put(file, instructions, {
    onlyIf: previous ? { etagMatches: previous.etag } : { etagDoesNotMatch: "*" },
    httpMetadata: { contentType: "text/plain; charset=utf-8", cacheControl: "no-store" },
  });
  if (!saved) throw new Error("Setup file changed. Open /health again in one minute.");
  const [ready] = await db.query(`
    UPDATE setup SET etag=?1,expires=unixepoch()+86400
    WHERE id=1 AND digest=?2 AND claimed_at IS NULL AND expires>unixepoch()
    RETURNING id`, [saved.etag, digest]);
  if (!ready) throw new Error("Setup expired. Open /health to retry.");
}

const available = `id=1 AND digest=?1 AND etag IS NOT NULL AND expires>unixepoch()
  AND claimed_at IS NULL AND NOT EXISTS(SELECT 1 FROM cloud_accounts)`;

export async function checkSetup(db: Database, key: string): Promise<boolean> {
  const [row] = await db.query(`SELECT etag FROM setup WHERE ${available}`, [hash(key)]);
  return !!row && (await bucket(db).head(file))?.etag === row.etag;
}

interface Signup {
  accountId: string;
  membershipId: string;
  workspace: string;
  username: string;
  passwordHash: string;
  key: string;
}

export async function claimSetup(db: Database, input: Signup): Promise<boolean> {
  // Check again after the password calculation. All three writes share one D1 transaction.
  const [accounts] = await db.batch([
    {
      text: `INSERT INTO cloud_accounts(id,username,password_hash)
        SELECT ?2,?3,?4 FROM setup WHERE ${available} RETURNING id`,
      params: [hash(input.key), input.accountId, input.username, input.passwordHash],
    },
    {
      text: `INSERT INTO cloud_memberships(id,workspace,account_id)
        SELECT ?1,?2,id FROM cloud_accounts WHERE id=?3`,
      params: [input.membershipId, input.workspace, input.accountId],
    },
    {
      text: `UPDATE setup SET digest=NULL,etag=NULL,expires=0,claimed_at=unixepoch()
        WHERE id=1 AND EXISTS(SELECT 1 FROM cloud_memberships WHERE id=?1)`,
      params: [input.membershipId],
    },
  ]);
  if (!accounts.length) return false;
  try {
    await purge(db);
  } catch {
    // Registration is closed. The next health check or scheduled run retries deletion.
    console.warn("UpTodo setup file cleanup is pending.");
  }
  return true;
}
