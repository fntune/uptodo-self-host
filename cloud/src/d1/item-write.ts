import { z } from "zod";
import type { Connection, Database, Statement } from "../db.js";

const clock = z.object({ revision: z.number().int().nonnegative(), cursor: z.number().int().nonnegative() });

async function readClock(db: Database, workspace: string) {
  const [row] = await db.query("SELECT revision,cursor FROM cloud_item_clocks WHERE workspace=?1", [workspace]);
  return row ? clock.parse(row) : { revision: 0, cursor: 0 };
}

// Shared queries use numbered parameters. D1 requires ?1 even when the same
// parameter occurs twice or the first reference is out of order.
function numbered(text: string) {
  return text.replace(/\$(\d+)/g, "?$1");
}

class ItemPlan implements Connection {
  readonly writes: Statement[] = [];
  readonly d1;
  constructor(private readonly db: Database, public cursor: number) {
    this.d1 = db.d1;
  }
  query(text: string, params?: unknown[]) {
    return this.db.query(numbered(text), params);
  }
}

// Reads in the operation see the state before the batch. A later decision that
// depends on a pending write must use the value that the operation computed.
export async function itemWrite(tx: Connection, text: string, params: (string | number | null)[]) {
  if (tx instanceof ItemPlan) {
    tx.writes.push({ text: numbered(text), params });
    return;
  }
  if (tx.d1) throw new Error("A D1 item write requires a workspace batch");
  await tx.query(text, params);
}

export function itemRead(db: Connection, text: string, params: unknown[]) {
  return db.query(db.d1 && !(db instanceof ItemPlan) ? numbered(text) : text, params);
}

export function allocateCursors(tx: Connection, count = 1): number {
  if (!(tx instanceof ItemPlan)) throw new Error("Missing D1 workspace batch");
  tx.cursor += count;
  return tx.cursor;
}

export async function d1WorkspaceWrite<T>(db: Database, workspace: string, operation: (tx: Connection) => Promise<T>): Promise<T> {
  const attempts = 8;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const { revision, cursor } = await readClock(db, workspace);
    const plan = new ItemPlan(db, cursor);
    let result: T;
    try {
      result = await operation(plan);
    } catch (error) {
      // An intervening commit can also invalidate a decision to reject a command.
      if ((await readClock(db, workspace)).revision === revision) throw error;
      continue;
    }
    if (!plan.writes.length) {
      if ((await readClock(db, workspace)).revision === revision) return result;
      continue;
    }
    try {
      // A stale revision violates the CHECK constraint and rolls back the entire
      // batch, including its receipts. Recompute the result from the new state.
      await db.batch([{
        text: `INSERT INTO cloud_item_clocks(workspace,revision,cursor) VALUES(?1,1,?3)
          ON CONFLICT(workspace) DO UPDATE SET
            revision=CASE WHEN revision=?2 THEN revision+1 ELSE -1 END,cursor=excluded.cursor`,
        params: [workspace, revision, plan.cursor],
      }, ...plan.writes]);
      return result;
    } catch (error) {
      // A transport error does not prove rollback. Retry only a known stale batch.
      if (!(error instanceof Error && error.message.includes("current_workspace_revision"))) throw error;
    }
  }
  throw new Error("The workspace changed repeatedly. Please retry the operation.");
}
