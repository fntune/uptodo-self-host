import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { CloudItem, Fields, SharedChange, SharedReceipt, sourceIdentity, type SharedCommand } from "@uptodo/protocol";
import type { Connection, Database } from "./db.js";
import { itemRead, itemWrite } from "./d1/item-write.js";
import { d1Json, parseD1Item } from "./d1/items.js";
import { withWorkspaceWrite } from "./items.js";
import { canonicalId, captureHash, enqueueSource, grantFor, nextCursor, recordGrant, type Grant } from "./grants.js";

type Item = z.infer<typeof CloudItem>;
type ItemFields = z.infer<typeof Fields>;
type Edit = Extract<SharedCommand, { op: "edit" }>;
const changeProjection = (db: Connection) => `
  g.change_cursor AS cursor,g.item_id AS "itemId",g.epoch AS "grantEpoch",g.change_cursor AS version,g.state,
  CASE WHEN g.state='active' AND NOT i.deleted
    THEN ${db.d1
      ? "json_object('id',i.id,'kind',i.kind,'fields',json(i.fields),'version',i.version,'deleted',json('false'))"
      : "jsonb_build_object('id',i.id,'kind',i.kind,'fields',i.fields,'version',i.version,'deleted',false)"}
  END AS snapshot
`;
function parseChange(db: Connection, { snapshot, ...change }: Record<string, unknown>): SharedChange {
  return SharedChange.parse(snapshot ? { ...change, snapshot: db.d1 ? d1Json(snapshot) : snapshot } : change);
}

function parseOccurrence(row: Record<string, unknown>) {
  return { ...row, payload: d1Json(row.payload), receivedAt: new Date(z.number().parse(row.receivedAt) * 1000) };
}
const ledgerRow = z.object({
  request_hash: z.string(),
  intent_hash: z.string(),
  base_hash: z.string().nullable(),
  root_intent_id: z.uuid(),
  receipt: SharedReceipt,
});
type LedgerRow = z.infer<typeof ledgerRow>;

export class CommandMismatch extends Error {
  constructor() { super("This command ID or edit lineage already belongs to a different operation."); }
}

export class SharedItems {
  constructor(readonly db: Database, readonly workspace: string, readonly key: string) {}

  async commandReceipts(ids: string[]): Promise<SharedReceipt[]> {
    const rows = await itemRead(this.db, `
      SELECT receipt FROM cloud_shared_commands WHERE workspace=$1 AND command_id ${this.db.d1 ? "IN (SELECT value FROM json_each(?2))" : "=ANY($2::uuid[])"}
    `, [this.workspace, this.db.d1 ? JSON.stringify(ids) : ids]);
    return rows.map(row => SharedReceipt.parse(this.db.d1 ? d1Json(row.receipt) : row.receipt));
  }

  async command(command: SharedCommand): Promise<SharedReceipt> {
    return withWorkspaceWrite(this.db, this.workspace, async tx => {
      const requestHash = this.digest("command:v2", command);
      const replay = await this.receipt(tx, command.commandId);
      if (replay) {
        if (replay.request_hash !== requestHash) throw new CommandMismatch();
        return replay.receipt;
      }

      const itemId = await canonicalId(tx, this.workspace, command.itemId);
      const grant = await grantFor(tx, this.workspace, itemId);
      const item = await this.item(tx, itemId);
      const root = command.op === "edit" ? command.rootIntentId ?? command.recoversCommandId ?? command.commandId : command.commandId;
      const intentHash = this.digest("intent:v2", command.op === "edit" ? [itemId, command.grantEpoch, command.patch] : command);
      let baseHash: string | null = null;
      let result: SharedReceipt;

      if (command.op === "edit" && command.replacesCommandId) {
        const previous = await this.receipt(tx, command.replacesCommandId);
        if (!previous || previous.root_intent_id !== root || previous.intent_hash !== intentHash ||
          previous.receipt.status !== "conflict" || !previous.receipt.safeRebase || !previous.base_hash) {
          throw new CommandMismatch();
        }
        baseHash = previous.base_hash;
      }
      if (command.op === "edit") {
        const original = command.recoversCommandId && await this.receipt(tx, command.recoversCommandId);
        const [accepted] = await tx.query(`
          SELECT receipt FROM cloud_shared_commands WHERE workspace=$1 AND root_intent_id=$2 AND status='accepted'
        `, [this.workspace, root]);
        const previous = original ? original.receipt : accepted ? SharedReceipt.parse(tx.d1 ? d1Json(accepted.receipt) : accepted.receipt) : undefined;
        if (previous) {
          result = this.result(command, itemId, grant, "conflict", {
            replacementId: previous.commandId,
          });
          await this.remember(tx, root, requestHash, intentHash, baseHash, result);
          return result;
        }
      }

      switch (command.op) {
        case "edit": {
          const base = item && await this.baseFields(tx, item, command.baseVersion);
          baseHash ??= base ? this.editBaseHash(command, base) : null;
          const outcome = await this.edit(tx, command, itemId, item, grant, baseHash);
          result = outcome;
          break;
        }
        case "share":
          result = await this.share(tx, command, itemId, item, grant);
          break;
        case "beginPrivate":
          result = await this.beginPrivate(tx, command, itemId, item, grant);
          break;
        case "finalizePrivate":
          result = await this.finalizePrivate(tx, command, itemId, grant);
          break;
        case "delete":
          result = await this.delete(tx, command, itemId, item, grant);
          break;
      }
      await this.remember(tx, root, requestHash, intentHash, baseHash, result);
      return result;
    });
  }

  async commandReceipt(id: string): Promise<SharedReceipt | undefined> {
    return (await this.receipt(this.db, id))?.receipt;
  }

  async changes(after: number, limit = 50) {
    const rows = await itemRead(this.db, `
      SELECT ${changeProjection(this.db)}
      FROM cloud_grants g LEFT JOIN cloud_items i ON i.workspace=g.workspace AND i.id=g.item_id
      WHERE g.workspace=$1 AND g.change_cursor>$2
      ORDER BY g.change_cursor LIMIT $3
    `, [this.workspace, after, limit + 1]);
    const changes: SharedChange[] = [];
    let bytes = 0;
    for (const row of rows.slice(0, limit)) {
      const change = parseChange(this.db, row);
      const size = Buffer.byteLength(JSON.stringify(change));
      if (changes.length && bytes + size > 3_000_000) break;
      changes.push(change);
      bytes += size;
    }
    return { changes, cursor: changes.at(-1)?.cursor ?? after, hasMore: rows.length > changes.length };
  }

  async current(itemId: string): Promise<SharedChange | undefined> {
    const id = await canonicalId(this.db, this.workspace, itemId);
    const [row] = await itemRead(this.db, `
      SELECT ${changeProjection(this.db)}
      FROM cloud_grants g LEFT JOIN cloud_items i ON i.workspace=g.workspace AND i.id=g.item_id
      WHERE g.workspace=$1 AND g.item_id=$2
    `, [this.workspace, id]);
    return row ? parseChange(this.db, row) : undefined;
  }

  async occurrences(itemId: string, after?: string) {
    const id = await canonicalId(this.db, this.workspace, itemId);
    const rows = await itemRead(this.db, `
      SELECT c.id,c.payload,c.received_at AS "receivedAt",r.request_id AS "requestId" FROM cloud_capture_occurrences c
      JOIN cloud_grants g ON g.workspace=c.workspace AND g.item_id=c.item_id AND g.state='active'
      LEFT JOIN cloud_capture_receipts r ON r.workspace=c.workspace AND r.occurrence_id=c.id
      WHERE c.workspace=$1 AND c.item_id=$2 AND (${this.db.d1 ? "?3 IS NULL OR c.id>?3" : "$3::uuid IS NULL OR c.id>$3::uuid"})
      ORDER BY c.id LIMIT 26
    `, [this.workspace, id, after ?? null]);
    const page = rows.slice(0, 25);
    return { occurrences: this.db.d1 ? page.map(parseOccurrence) : page, cursor: page.at(-1)?.id ?? after ?? null, hasMore: rows.length > 25 };
  }

  async preservation(itemId: string) {
    return withWorkspaceWrite(this.db, this.workspace, async tx => {
      const id = await canonicalId(tx, this.workspace, itemId);
      const grant = await grantFor(tx, this.workspace, id);
      if (grant?.state !== "revoking" || !grant.preservationId || grant.frozenVersion === null) return;
      const item = await this.item(tx, id);
      if (!item) return;
      const occurrences = await tx.query(`
        SELECT c.id,c.payload,c.received_at AS "receivedAt",r.request_id AS "requestId" FROM cloud_capture_occurrences c
        LEFT JOIN cloud_capture_receipts r ON r.workspace=c.workspace AND r.occurrence_id=c.id
        WHERE c.workspace=$1 AND c.item_id=$2 ORDER BY c.received_at,c.id
      `, [this.workspace, id]);
      const evidence = await tx.query(`
        SELECT id,source_url AS "sourceUrl",adapter,fingerprint,body,metadata,coverage,fetched_at AS "fetchedAt"
        FROM cloud_evidence WHERE workspace=$1 AND item_id=$2 ORDER BY fetched_at,id
      `, [this.workspace, id]);
      const attachments = await tx.query(`
        SELECT id,role,media_type AS "mediaType",byte_length AS "byteLength",content_hash AS "contentHash"
        FROM cloud_media WHERE workspace=$1 AND item_id=$2 AND state='ready' ORDER BY id
      `, [this.workspace, id]);
      const analyses = await tx.query(`
        SELECT import_id AS id,payload FROM cloud_grok_analysis WHERE workspace=$1 AND item_id=$2 ORDER BY import_id
      `, [this.workspace, id]);
      return {
        grantEpoch: grant.epoch, version: grant.frozenVersion, preservationId: grant.preservationId,
        snapshot: { ...item, version: grant.frozenVersion, deleted: false },
        occurrences: tx.d1 ? occurrences.map(parseOccurrence) : occurrences,
        evidence: tx.d1 ? evidence.map(row => ({
          ...row, metadata: d1Json(row.metadata), coverage: d1Json(row.coverage),
          fetchedAt: new Date(z.number().parse(row.fetchedAt) * 1000),
        })) : evidence,
        attachments,
        analyses: tx.d1 ? analyses.map(row => ({ ...row, payload: d1Json(row.payload) })) : analyses,
      };
    });
  }

  private digest(domain: string, value: unknown): string {
    return captureHash(this.key, this.workspace, domain, value);
  }

  private async item(tx: Connection, itemId: string): Promise<Item | undefined> {
    const [row] = await tx.query("SELECT id,kind,fields,version,deleted FROM cloud_items WHERE workspace=$1 AND id=$2", [this.workspace, itemId]);
    if (!row) return;
    return tx.d1 ? parseD1Item(row) : CloudItem.parse(row);
  }

  private async baseFields(tx: Connection, item: Item, version: number): Promise<ItemFields | undefined> {
    if (item.version === version) return item.fields;
    const [row] = await tx.query("SELECT fields FROM cloud_revisions WHERE workspace=$1 AND item_id=$2 AND version=$3", [this.workspace, item.id, version]);
    return row ? Fields.parse(tx.d1 ? d1Json(row.fields) : row.fields) : undefined;
  }

  private editBaseHash(command: Edit, fields: ItemFields): string {
    return this.digest("edit-base:v2", Fields.keyof().options
      .filter(key => Object.hasOwn(command.patch, key)).map(key => [key, fields[key] ?? null]));
  }

  private result(command: SharedCommand, itemId: string, grant: Grant | undefined, status: SharedReceipt["status"], detail: Pick<SharedReceipt, "safeRebase" | "replacementId" | "mediaErasurePending"> = {}): SharedReceipt {
    return {
      commandId: command.commandId, itemId, status,
      grantEpoch: grant?.epoch ?? 0, version: grant?.cursor ?? 0, state: grant?.state ?? "revoked",
      ...detail,
    };
  }

  private async remember(tx: Connection, root: string, hash: string, intent: string, base: string | null, receipt: SharedReceipt): Promise<void> {
    await itemWrite(tx, `
      INSERT INTO cloud_shared_commands(workspace,command_id,root_intent_id,request_hash,intent_hash,base_hash,status,receipt)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)
    `, [this.workspace, receipt.commandId, root, hash, intent, base, receipt.status, JSON.stringify(receipt)]);
  }

  private async receipt(tx: Connection, id: string): Promise<LedgerRow | undefined> {
    const [row] = await itemRead(tx, `
      SELECT request_hash,intent_hash,base_hash,root_intent_id,receipt FROM cloud_shared_commands WHERE workspace=$1 AND command_id=$2
    `, [this.workspace, id]);
    return row ? ledgerRow.parse(tx.d1 ? { ...row, receipt: d1Json(row.receipt) } : row) : undefined;
  }

  private async advance(tx: Connection, id: string, epoch: number, state: Exclude<Grant["state"], "revoking">): Promise<Grant> {
    const grant = { epoch, state, cursor: await nextCursor(tx), frozenVersion: null, preservationId: null };
    await recordGrant(tx, this.workspace, id, grant);
    return grant;
  }

  private async edit(tx: Connection, command: Edit, id: string, item: Item | undefined, grant: Grant | undefined, baseHash: string | null): Promise<SharedReceipt> {
    if (!item || !grant || grant.state !== "active" || grant.epoch !== command.grantEpoch) {
      return this.result(command, id, grant, "grantRevoked");
    }
    const matchesBase = baseHash !== null && baseHash === this.editBaseHash(command, item.fields);
    if (item.version !== command.baseVersion || (command.replacesCommandId && !matchesBase)) {
      return this.result(command, id, grant, "conflict", { safeRebase: matchesBase });
    }
    if (item.kind === "resource" && command.patch.url !== undefined &&
      sourceIdentity(command.patch.url) !== sourceIdentity(item.fields.url ?? "")) {
      return this.result(command, id, grant, "conflict");
    }
    await itemWrite(tx, "INSERT INTO cloud_revisions(workspace,item_id,version,fields) VALUES($1,$2,$3,$4)",
      [this.workspace, id, item.version, JSON.stringify(item.fields)]);
    const next = await this.advance(tx, id, grant.epoch, "active");
    await itemWrite(tx, tx.d1
      ? "UPDATE cloud_items SET fields=json_patch(fields,?3),version=?4,updated_at=unixepoch() WHERE workspace=?1 AND id=?2"
      : "UPDATE cloud_items SET fields=fields || $3::jsonb,version=$4,updated_at=now() WHERE workspace=$1 AND id=$2",
      [this.workspace, id, JSON.stringify(command.patch), next.cursor]);
    if (command.patch.url && command.patch.url !== item.fields.url) {
      await enqueueSource(tx, this.workspace, id, next.epoch, command.patch.url);
    }
    return this.result(command, id, next, "accepted");
  }

  private async share(tx: Connection, command: Extract<SharedCommand, { op: "share" }>, id: string, item: Item | undefined, grant: Grant | undefined): Promise<SharedReceipt> {
    if (grant && (grant.state !== "revoked" || grant.epoch !== command.grantEpoch)) return this.result(command, id, grant, "grantRevoked");
    if ((!grant && command.grantEpoch !== 0) || command.baseVersion !== (grant?.cursor ?? item?.version ?? 0)) {
      return this.result(command, id, grant, "conflict");
    }
    if (item && item.kind !== command.kind) return this.result(command, id, grant, "conflict");
    if (command.kind === "resource" && command.fields.url) {
      const identity = sourceIdentity(command.fields.url);
      if (!identity) return this.result(command, id, grant, "conflict");
      const hash = this.digest("source:v2", identity);
      const [existing] = await tx.query("SELECT item_id FROM cloud_capture_sources WHERE workspace=$1 AND identity_hash=$2", [this.workspace, hash]);
      if (existing && existing.item_id !== id) return this.result(command, id, grant, "conflict");
      await itemWrite(tx, `
        INSERT INTO cloud_capture_sources(workspace,identity_hash,item_id,revoked) VALUES($1,$2,$3,false)
        ON CONFLICT(workspace,identity_hash) DO UPDATE SET revoked=false
      `, [this.workspace, hash, id]);
    }
    const next = await this.advance(tx, id, (grant?.epoch ?? 0) + 1, "active");
    await itemWrite(tx, `
      INSERT INTO cloud_items(workspace,id,kind,fields,version) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(workspace,id) DO UPDATE SET fields=excluded.fields,version=excluded.version,deleted=false,updated_at=${tx.d1 ? "unixepoch()" : "now()"}
    `, [this.workspace, id, command.kind, JSON.stringify(command.fields), next.cursor]);
    if (command.kind === "resource") await enqueueSource(tx, this.workspace, id, next.epoch, command.fields.url);
    return this.result(command, id, next, "accepted");
  }

  private async beginPrivate(tx: Connection, command: SharedCommand, id: string, item: Item | undefined, grant: Grant | undefined): Promise<SharedReceipt> {
    if (!grant && !item) {
      if (command.grantEpoch !== 0 || command.baseVersion !== 0) return this.result(command, id, grant, "conflict");
      return this.result(command, id, await this.advance(tx, id, 1, "revoked"), "accepted");
    }
    if (!item || item.deleted || (grant && grant.state !== "active") || (grant?.epoch ?? 0) !== command.grantEpoch) {
      return this.result(command, id, grant, "grantRevoked");
    }
    if (command.baseVersion !== item.version) return this.result(command, id, grant, "conflict");

    const next: Grant = {
      epoch: (grant?.epoch ?? 0) + 1, state: "revoking", cursor: await nextCursor(tx),
      frozenVersion: item.version, preservationId: randomUUID(),
    };
    await recordGrant(tx, this.workspace, id, next);
    await itemWrite(tx, `UPDATE cloud_items SET deleted=true,version=$3,updated_at=${tx.d1 ? "unixepoch()" : "now()"} WHERE workspace=$1 AND id=$2`, [this.workspace, id, next.cursor]);
    await itemWrite(tx, "UPDATE cloud_capture_sources SET revoked=true WHERE workspace=$1 AND item_id=$2", [this.workspace, id]);
    if (item.kind === "resource" && item.fields.url) {
      const identity = sourceIdentity(item.fields.url);
      if (identity) await itemWrite(tx, `
        INSERT INTO cloud_capture_sources(workspace,identity_hash,item_id,revoked) VALUES($1,$2,$3,true)
        ON CONFLICT(workspace,identity_hash) DO NOTHING
      `, [this.workspace, this.digest("source:v2", identity), id]);
    }
    await itemWrite(tx, "DELETE FROM cloud_enrichment_jobs WHERE workspace=$1 AND item_id=$2", [this.workspace, id]);
    return this.result(command, id, next, "accepted");
  }

  private async finalizePrivate(tx: Connection, command: Extract<SharedCommand, { op: "finalizePrivate" }>, id: string, grant: Grant | undefined): Promise<SharedReceipt> {
    if (grant?.state !== "revoking" || grant.epoch !== command.grantEpoch) return this.result(command, id, grant, "grantRevoked");
    if (grant.frozenVersion !== command.baseVersion || grant.preservationId !== command.preservationId) {
      return this.result(command, id, grant, "conflict");
    }
    const ready = await tx.query("SELECT id FROM cloud_media WHERE workspace=$1 AND item_id=$2 AND state='ready' ORDER BY id", [this.workspace, id]);
    if (!isDeepStrictEqual(ready.map(row => row.id), [...(command.attachmentIds ?? [])].sort())) {
      return this.result(command, id, grant, "conflict");
    }
    const next = await this.advance(tx, id, grant.epoch, "revoked");
    const mediaErasurePending = await this.erase(tx, id, next.cursor);
    return this.result(command, id, next, "accepted", { mediaErasurePending });
  }

  private async delete(tx: Connection, command: SharedCommand, id: string, item: Item | undefined, grant: Grant | undefined): Promise<SharedReceipt> {
    if (grant?.state === "deleted" || command.grantEpoch !== (grant?.epoch ?? 0)) return this.result(command, id, grant, "grantRevoked");
    if ((!grant && item) || command.baseVersion !== (grant?.cursor ?? 0)) return this.result(command, id, grant, "conflict");
    const next = await this.advance(tx, id, (grant?.epoch ?? 0) + 1, "deleted");
    const mediaErasurePending = await this.erase(tx, id, next.cursor);
    return this.result(command, id, next, "accepted", { mediaErasurePending });
  }

  private async erase(tx: Connection, id: string, cursor: number): Promise<boolean> {
    await itemWrite(tx, `UPDATE cloud_items SET deleted=true,fields='{}',version=$3,updated_at=${tx.d1 ? "unixepoch()" : "now()"} WHERE workspace=$1 AND id=$2`, [this.workspace, id, cursor]);
    await itemWrite(tx, "UPDATE cloud_capture_sources SET revoked=true WHERE workspace=$1 AND item_id=$2", [this.workspace, id]);
    await itemWrite(tx, "DELETE FROM cloud_revisions WHERE workspace=$1 AND item_id=$2", [this.workspace, id]);
    await itemWrite(tx, "DELETE FROM cloud_capture_occurrences WHERE workspace=$1 AND item_id=$2", [this.workspace, id]);
    await itemWrite(tx, "DELETE FROM cloud_enrichment_jobs WHERE workspace=$1 AND item_id=$2", [this.workspace, id]);
    await itemWrite(tx, "DELETE FROM cloud_evidence WHERE workspace=$1 AND item_id=$2", [this.workspace, id]);
    await itemWrite(tx, "DELETE FROM cloud_grok_analysis WHERE workspace=$1 AND item_id=$2", [this.workspace, id]);
    if (tx.d1) {
      const [media] = await tx.query("SELECT 1 FROM cloud_media WHERE workspace=?1 AND item_id=?2 LIMIT 1", [this.workspace, id]);
      if (media) await itemWrite(tx, "UPDATE cloud_media SET state='erasing',next_check_at=unixepoch() WHERE workspace=?1 AND item_id=?2", [this.workspace, id]);
      return !!media;
    }
    const erasing = await tx.query(`
      UPDATE cloud_media SET state='erasing',next_check_at=now() WHERE workspace=$1 AND item_id=$2 RETURNING id
    `, [this.workspace, id]);
    return erasing.length > 0;
  }
}
