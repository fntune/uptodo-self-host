import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ID, Kind, Fields, CloudItem, Mutation } from "@uptodo/protocol";
import type { Connection, Database } from "./db.js";
import { recordGrant } from "./grants.js";
import { d1WorkspaceWrite, itemRead } from "./d1/item-write.js";
import { parseD1Item, putD1Item } from "./d1/items.js";
import { searchItems } from "./d1/search.js";

import { workspaceProtocol } from "./workspace.js";

export const workspaceWriteLock = "SELECT pg_advisory_xact_lock(hashtextextended($1, 450287))";
export function withWorkspaceWrite<T>(db: Database, workspace: string, operation: (tx: Connection) => Promise<T>) {
  if (db.d1) return d1WorkspaceWrite(db, workspace, operation);
  // Hold the lock from before nextval() through commit so a feed cursor cannot skip a late write.
  return db.transaction(async tx => {
    await tx.query(workspaceWriteLock, [workspace]);
    return operation(tx);
  });
}

export const plainExcerptOptions = 'StartSel="",StopSel="",MaxWords=40,MinWords=12';
export { ID, Kind, Fields, CloudItem, Mutation };
export class Conflict extends Error {
  constructor(readonly current: CloudItem | undefined) { super("This item changed. Read its current version before updating it."); }
}
export class ManagedItem extends Error {
  constructor(message = "This item uses shared commands. Update UpTodo to edit it.") { super(message); }
}
const visible = `NOT deleted AND NOT EXISTS (SELECT 1 FROM cloud_grants g
  WHERE g.workspace=cloud_items.workspace AND g.item_id=cloud_items.id AND g.state<>'active')`;
const projected = "id,kind,CASE WHEN deleted THEN '{}' ELSE fields END AS fields,version,deleted";
export class Items {
  constructor(readonly db: Database, readonly workspace: string) {}
  async get(id: string, connection: Connection = this.db): Promise<CloudItem | undefined> {
    const rows = await itemRead(connection, `SELECT ${projected} FROM cloud_items WHERE workspace=$1 AND id=$2`, [this.workspace, id]);
    if (!rows[0]) return;
    return connection.d1 ? parseD1Item(rows[0]) : CloudItem.parse(rows[0]);
  }
  private async readItems(text: string, params: unknown[]): Promise<CloudItem[]> {
    const rows = await itemRead(this.db, text, params);
    return this.db.d1 ? rows.map(parseD1Item) : z.array(CloudItem).parse(rows);
  }
  private get idSelection() {
    return this.db.d1 ? "IN (SELECT value FROM json_each(?2))" : "=ANY($2::text[])";
  }
  async getVisible(ids: string[]): Promise<CloudItem[]> {
    if (!ids.length) return [];
    return this.readItems(`
      SELECT id,kind,fields,version,deleted FROM cloud_items WHERE workspace=$1 AND id ${this.idSelection} AND ${visible}
    `, [this.workspace, this.db.d1 ? JSON.stringify(ids) : ids]);
  }
  async sharingState(ids: string[]) {
    return z.array(z.object({
      itemId: ID, grantEpoch: z.coerce.number().int().nonnegative(), version: z.coerce.number().int().positive(),
    })).parse(await itemRead(this.db, `
      SELECT i.id AS "itemId", coalesce(g.epoch, 0) AS "grantEpoch", i.version
      FROM cloud_items i LEFT JOIN cloud_grants g ON g.workspace=i.workspace AND g.item_id=i.id
      WHERE i.workspace=$1 AND i.id ${this.idSelection} AND NOT i.deleted
        AND (g.state='active' OR g.item_id IS NULL)
      ORDER BY i.id
    `, [this.workspace, this.db.d1 ? JSON.stringify(ids) : ids]));
  }
  async changes(after: number, limit = 100): Promise<CloudItem[]> {
    return this.readItems(`SELECT ${projected} FROM cloud_items WHERE workspace=$1 AND version>$2 ORDER BY version LIMIT $3`, [this.workspace, after, limit]);
  }
  async list(kind?: string, limit = 100): Promise<CloudItem[]> {
    return this.readItems("SELECT id,kind,fields,version,deleted FROM cloud_items WHERE workspace=$1 AND NOT deleted AND (CAST($2 AS TEXT) IS NULL OR kind=$2) ORDER BY version DESC LIMIT $3", [this.workspace, kind ?? null, limit]);
  }
  async search(query: string, limit = 20): Promise<(CloudItem & { snippet: string })[]> {
    if (this.db.d1) return searchItems(this.db, this.workspace, query, limit);
    const rows = await this.db.query(`SELECT id,kind,fields,version,deleted,
      ts_headline('english',coalesce(fields->>'body',''),websearch_to_tsquery('english',$2),
        '${plainExcerptOptions}') AS snippet
      FROM cloud_items WHERE workspace=$1 AND ${visible} AND search @@ websearch_to_tsquery('english',$2)
      ORDER BY ts_rank_cd(search,websearch_to_tsquery('english',$2)) DESC,version DESC LIMIT $3`, [this.workspace, query, limit]);
    return z.array(CloudItem.extend({ snippet: z.string() })).parse(rows);
  }
  async put(id: string, mutation: Mutation): Promise<CloudItem> {
    return withWorkspaceWrite(this.db, this.workspace, tx => this.putLocked(tx, id, mutation));
  }
  async putLocked(tx: Connection, id: string, mutation: Mutation): Promise<CloudItem> {
    const { expectedVersion, deleted } = mutation;
    const [managed] = await tx.query(`
      SELECT 1 FROM cloud_grants WHERE workspace=$1 AND item_id=$2
      UNION ALL SELECT 1 FROM cloud_capture_aliases WHERE workspace=$1 AND id=$2
    `, [this.workspace, id]);
    if (managed && expectedVersion !== 0) throw new ManagedItem();
    if (managed) throw new Conflict(await this.get(id, tx));
    const upgraded = await workspaceProtocol(tx, this.workspace) === 2;
    if (upgraded && (expectedVersion !== 0 || deleted)) {
      throw new ManagedItem("Share this item again from the UpTodo app before editing it here.");
    }
    const item = tx.d1
      ? await this.putD1(tx, id, mutation)
      : await this.putPostgres(tx, id, mutation);
    if (upgraded) {
      await recordGrant(tx, this.workspace, id, { epoch: 1, state: "active", cursor: item.version, frozenVersion: null, preservationId: null });
    }
    return item;
  }
  private async putD1(tx: Connection, id: string, mutation: Mutation) {
    const previous = await this.get(id, tx);
    if ((previous?.version ?? 0) !== mutation.expectedVersion || (previous?.deleted && !mutation.republish)) {
      throw new Conflict(previous);
    }
    return putD1Item(tx, this.workspace, id, mutation, previous);
  }
  private async putPostgres(tx: Connection, id: string, mutation: Mutation) {
    const { fields, kind, expectedVersion, deleted, republish } = mutation;
    const payload = JSON.stringify(deleted ? {} : fields);
    const write = expectedVersion === 0
      ? {
          text: "INSERT INTO cloud_items(workspace,id,kind,fields,deleted) VALUES($1,$2,$3,$4::jsonb,$5) ON CONFLICT(workspace,id) DO NOTHING RETURNING id,kind,fields,version,deleted",
          params: [this.workspace, id, kind, payload, deleted],
        }
      : {
          text: `
            WITH previous AS MATERIALIZED (
              SELECT * FROM cloud_items WHERE workspace=$1 AND id=$2 AND version=$3 AND (NOT deleted OR $6) FOR UPDATE
            ), revision AS (
              INSERT INTO cloud_revisions(workspace,item_id,version,fields)
              SELECT workspace,id,version,fields FROM previous WHERE NOT $5 ON CONFLICT DO NOTHING
            ), changed AS (
              UPDATE cloud_items i SET fields=CASE WHEN $5 THEN '{}'::jsonb ELSE i.fields || $4::jsonb END,
                deleted=$5,version=nextval('item_version'),updated_at=now()
              FROM previous p WHERE i.workspace=p.workspace AND i.id=p.id RETURNING i.id,i.kind,i.fields,i.version,i.deleted
            ), revisions_erased AS (
              DELETE FROM cloud_revisions WHERE workspace=$1 AND item_id=$2 AND $5 AND EXISTS (SELECT 1 FROM changed)
            ), captures_erased AS (
              DELETE FROM cloud_capture_occurrences WHERE workspace=$1 AND item_id=$2 AND $5 AND EXISTS (SELECT 1 FROM changed)
            ), sources_revoked AS (
              UPDATE cloud_capture_sources SET revoked=true WHERE workspace=$1 AND item_id=$2 AND $5 AND EXISTS (SELECT 1 FROM changed)
            )
            SELECT * FROM changed
          `,
          params: [this.workspace, id, expectedVersion, payload, deleted, republish ?? false],
        };
    const [row] = await tx.query(write.text, write.params);
    if (!row) throw new Conflict(await this.get(id, tx));
    return CloudItem.parse(row);
  }
  async capture(kind: z.infer<typeof Kind>, fields: z.infer<typeof Fields>, id: string = randomUUID()): Promise<CloudItem> {
    return this.put(id, { kind, fields: { inbox: true, ...fields }, expectedVersion: 0, deleted: false });
  }
  link(id: string): string { return `uptodo://item/${encodeURIComponent(id)}?workspace=${encodeURIComponent(this.workspace)}`; }
}
