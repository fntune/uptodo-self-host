import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { Credentials } from "../src/accounts.js";
import { database, type Database } from "../src/db.js";
import { workspaceWriteLock } from "../src/items.js";

const transfer = Credentials.pick({ workspace: true, username: true }).required().extend({
  membership: z.uuid(), account: z.uuid(),
});

class TransferError extends Error {}

// Offline operation. The operator verifies identity before choosing the destination account.
export function transferOwner(db: Database, input: z.infer<typeof transfer>, mode: "preview" | "apply") {
  const { workspace, membership, account, username } = input;
  return db.transaction(async tx => {
    await tx.query(workspaceWriteLock, [workspace]);
    const selected = await tx.query(`
      SELECT m.id FROM cloud_memberships m CROSS JOIN cloud_accounts a
      WHERE m.workspace=$1 AND m.id=$2 AND m.account_id IS NULL AND m.revoked_at IS NULL
        AND a.id=$3 AND a.username=$4
      FOR UPDATE OF m FOR SHARE OF a`, [workspace, membership, account, username]);
    if (!selected.length) throw new TransferError("The active owner membership and destination account must match the supplied IDs and names.");
    if (mode === "preview") return;

    // Retire earlier grants before replacing the membership. Keep the original library and its history.
    await tx.query("DELETE FROM cloud_connections WHERE membership_id=$1", [membership]);
    await tx.query(`DELETE FROM oauth_state WHERE value->>'workspace'=$1
      AND split_part(key,':',1) IN ('device','web','code','access','refresh','used')`, [workspace]);
    const updated = await tx.query(`UPDATE cloud_memberships SET id=$1,account_id=$2
      WHERE workspace=$3 AND id=$4 AND account_id IS NULL AND revoked_at IS NULL RETURNING id`,
    [randomUUID(), account, workspace, membership]);
    if (updated.length !== 1) throw new TransferError("Workspace ownership changed. No data was transferred.");
    await tx.query("INSERT INTO audit(client_id,workspace,operation) VALUES($1,$2,'transfer_owner')", [account, workspace]);
  });
}

async function main() {
  const { values } = parseArgs({ options: {
    workspace: { type: "string" }, membership: { type: "string" }, account: { type: "string" },
    username: { type: "string" }, apply: { type: "boolean" },
  } });
  const input = transfer.safeParse(values);
  if (!input.success) throw new TransferError("Supply --workspace, --membership, --account and --username.");
  const url = z.url({ protocol: /^postgres(ql)?$/ }).parse(process.env.DATABASE_URL);
  await transferOwner(database(url), input.data, values.apply ? "apply" : "preview");
  console.log(values.apply ? "Transferred one workspace. Sign in again and reconnect agents."
    : "Verified the owner membership and destination account. No changes made.");
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error: unknown) => {
    console.error(error instanceof TransferError ? error.message : "Cannot transfer the workspace. Check the database and command arguments.");
    process.exitCode = 1;
  });
}
