import { CloudItem, type Mutation } from "@uptodo/protocol";
import { z } from "zod";
import type { Connection } from "../db.js";
import { allocateCursors, itemWrite } from "./item-write.js";

export function d1Json(value: unknown): unknown {
  return JSON.parse(z.string().parse(value));
}

const flag = z.union([z.literal(0), z.literal(1)]);

export function d1Boolean(value: unknown): boolean {
  return flag.parse(value) === 1;
}

export function parseD1Item(row: Record<string, unknown>): CloudItem {
  return CloudItem.parse({ ...row, fields: d1Json(row.fields), deleted: d1Boolean(row.deleted) });
}

export async function putD1Item(tx: Connection, workspace: string, id: string, mutation: Mutation, previous?: CloudItem) {
  const version = allocateCursors(tx);
  const fields = mutation.deleted ? {} : { ...previous?.fields, ...mutation.fields };
  const item = CloudItem.parse({ id, kind: previous?.kind ?? mutation.kind, fields, version, deleted: mutation.deleted });
  if (previous && !mutation.deleted) {
    await itemWrite(tx, `INSERT INTO cloud_revisions(workspace,item_id,version,fields)
      SELECT workspace,id,version,fields FROM cloud_items WHERE workspace=?1 AND id=?2`, [workspace, id]);
  }
  await itemWrite(tx, `INSERT INTO cloud_items(workspace,id,kind,fields,version,deleted) VALUES(?1,?2,?3,?4,?5,?6)
    ON CONFLICT(workspace,id) DO UPDATE SET fields=excluded.fields,version=excluded.version,
    deleted=excluded.deleted,updated_at=unixepoch()`, [workspace, id, item.kind, JSON.stringify(fields), version, Number(mutation.deleted)]);
  if (mutation.deleted) {
    await itemWrite(tx, "DELETE FROM cloud_revisions WHERE workspace=?1 AND item_id=?2", [workspace, id]);
    await itemWrite(tx, "DELETE FROM cloud_capture_occurrences WHERE workspace=?1 AND item_id=?2", [workspace, id]);
    await itemWrite(tx, "UPDATE cloud_capture_sources SET revoked=1 WHERE workspace=?1 AND item_id=?2", [workspace, id]);
  }
  return item;
}
