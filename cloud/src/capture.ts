import { randomUUID } from "node:crypto";
import { z } from "zod";
import { CloudCaptureReceipt, CloudLinkCapture } from "@uptodo/protocol";
import type { Connection, Database, Statement } from "./db.js";
import { Fields, Items, type Kind, withWorkspaceWrite } from "./items.js";
import { canonicalId, captureHash, enqueueSource, grantFor, nextCursor, recordGrant } from "./grants.js";
import { itemWrite } from "./d1/item-write.js";
import { d1Boolean, d1Json } from "./d1/items.js";
import { workspaceProtocol } from "./workspace.js";

const receiptRow = CloudCaptureReceipt.omit({ durability: true, delivery: true }).extend({ requestHash: z.string() });
const sourceRow = z.object({ item_id: z.string(), revoked: z.boolean(), deleted: z.boolean().nullable() });

export class CaptureConflict extends Error {
  constructor(readonly code: "requestMismatch" | "grantRevoked") {
    super(code === "requestMismatch"
      ? "This request ID or provisional item belongs to a different capture."
      : "This link is no longer available for cloud capture.");
  }
}

export class CaptureAuthorizationExpired extends Error {
  constructor() { super("The capture authorization changed before the source was saved."); }
}

export function captureTitle(title: string, url: string): string {
  return title.trim() ? title : url.slice(0, 1000).replace(/[\ud800-\udbff]$/u, "");
}

function linkPayload(request: CloudLinkCapture) {
  const { input, title, userNote, provenance, tags, sourceId } = request;
  return { url: input.url.original, suppliedText: input.suppliedText, title, userNote, provenance, tags, sourceId };
}

function linkHash(key: string, request: CloudLinkCapture, grantEpoch: CloudLinkCapture["grantEpoch"]) {
  return captureHash(key, request.workspaceId, "request:v2", { ...linkPayload(request), provisionalItemId: request.provisionalItemId, grantEpoch });
}

async function replayLink(tx: Connection, workspace: string, requestId: string, key?: string, parseRequest?: () => CloudLinkCapture): Promise<CloudCaptureReceipt | undefined> {
  const [saved] = await tx.query(`
      SELECT request_id AS "requestId", occurrence_id AS "occurrenceId", item_id AS "itemId",
        request_hash AS "requestHash", disposition, grant_epoch AS "grantEpoch",version
      FROM cloud_capture_receipts WHERE workspace=$1 AND request_id=$2
  `, [workspace, requestId]);
  if (!saved) return undefined;
  const { requestHash, ...receipt } = receiptRow.parse(saved);
  if (!key || !parseRequest) throw new CaptureConflict("requestMismatch");
  const request = parseRequest();
  if (typeof request.grantEpoch === "number" && request.grantEpoch !== receipt.grantEpoch) {
    throw new CaptureConflict("requestMismatch");
  }
  const selectors = [undefined, "current", receipt.grantEpoch] as const;
  if (!selectors.some(selector => linkHash(key, request, selector) === requestHash)) throw new CaptureConflict("requestMismatch");
  return { ...receipt, durability: "server", delivery: [] };
}

export async function captureLink(db: Database, key: string, request: CloudLinkCapture, guard?: Statement): Promise<CloudCaptureReceipt> {
  const { workspaceId, requestId } = request;
  return withWorkspaceWrite(db, workspaceId, async tx => {
    if (guard && !(await tx.query(guard.text, guard.params)).length) throw new CaptureAuthorizationExpired();
    const saved = await replayLink(tx, workspaceId, requestId, key, () => request);
    if (saved) return saved;
    if (await new Items(db, workspaceId).get(requestId, tx)) throw new CaptureConflict("requestMismatch");
    return writeLink(tx, key, request);
  });
}

interface ClientCapture {
  requestId: string;
  kind: z.infer<typeof Kind>;
  fields: z.infer<typeof Fields>;
  link?: z.input<typeof CloudLinkCapture>;
}

function itemContent(kind: ClientCapture["kind"], fields: ClientCapture["fields"], title?: string) {
  return [kind, fields, title];
}

const originalItem = z.object({ hash: z.string().nullable(), fields: Fields.nullable() });

export async function captureClient(db: Database, workspace: string, key: string | undefined, capture: ClientCapture) {
  const { requestId: originalId, kind, fields, link } = capture;
  const requestId = originalId.toLowerCase();
  const items = new Items(db, workspace);
  return withWorkspaceWrite(db, workspace, async tx => {
    const protocol = await workspaceProtocol(tx, workspace);
    const exact = await items.get(originalId, tx);
    const previous = exact ?? (originalId === requestId ? undefined : await items.get(requestId, tx));
    const hash = key && captureHash(key, workspace, "request:item", itemContent(kind, fields, link?.title));
    if (previous) {
      if (previous.deleted) throw new CaptureConflict("grantRevoked");
      const [row] = await tx.query(`
        SELECT capture_request_hash AS hash, CASE WHEN capture_request_hash IS NULL THEN (
          SELECT fields FROM cloud_revisions WHERE workspace=$1 AND item_id=$2 ORDER BY version LIMIT 1
        ) END AS fields FROM cloud_items WHERE workspace=$1 AND id=$2
      `, [workspace, previous.id]);
      const original = originalItem.parse(tx.d1 && row?.fields != null ? { ...row, fields: d1Json(row.fields) } : row);
      // Captures made before the digest retain only the original item projection in their oldest revision.
      const matches = original.hash === null
        ? JSON.stringify(itemContent(previous.kind, original.fields ?? previous.fields)) === JSON.stringify(itemContent(kind, fields))
        : original.hash === hash;
      if (!matches) throw new CaptureConflict("requestMismatch");
      return { item: previous, protocol, reused: true };
    }
    const receipt = await replayLink(tx, workspace, requestId, key, link && (() => CloudLinkCapture.parse(link)));
    if (receipt) return { receipt, protocol, reused: true };
    if (key && link && protocol === 2) {
      return { receipt: await writeLink(tx, key, CloudLinkCapture.parse(link)), protocol, reused: false };
    }
    const item = await items.putLocked(tx, requestId, { kind, fields, expectedVersion: 0, deleted: false });
    if (hash) await itemWrite(tx, "UPDATE cloud_items SET capture_request_hash=$3 WHERE workspace=$1 AND id=$2", [workspace, requestId, hash]);
    return { item, protocol, reused: false };
  });
}

async function writeLink(tx: Connection, key: string, request: CloudLinkCapture): Promise<CloudCaptureReceipt> {
  const { workspaceId, requestId, provisionalItemId, input, userNote, title, tags, sourceId } = request;
  const { original, identity } = input.url;
  const sourceHash = captureHash(key, workspaceId, "source:v2", identity);

  const [row] = await tx.query(`
    SELECT source.item_id,source.revoked,item.deleted FROM cloud_capture_sources source
    LEFT JOIN cloud_items item ON item.workspace=source.workspace AND item.id=source.item_id
    WHERE source.workspace=$1 AND source.identity_hash=$2
  `, [workspaceId, sourceHash]);
  const source = row && sourceRow.parse(tx.d1
    ? { ...row, revoked: d1Boolean(row.revoked), deleted: row.deleted === null ? null : d1Boolean(row.deleted) }
    : row);
  const itemId = source?.item_id ?? provisionalItemId ?? randomUUID();
  const grant = await grantFor(tx, workspaceId, itemId);
  if (source && (source.revoked || source.deleted !== false || grant?.state !== "active")) {
    throw new CaptureConflict("grantRevoked");
  }
  const current = request.grantEpoch === "current";
  if (grant && !current && (request.grantEpoch ?? 1) !== grant.epoch) throw new CaptureConflict("grantRevoked");
  if (!grant && !current && request.grantEpoch !== undefined) throw new CaptureConflict("grantRevoked");

  if (provisionalItemId) {
    const canonical = await canonicalId(tx, workspaceId, provisionalItemId);
    const provisionalGrant = await grantFor(tx, workspaceId, canonical);
    if (provisionalGrant && provisionalGrant.state !== "active") throw new CaptureConflict("grantRevoked");
    if (canonical !== provisionalItemId && canonical !== itemId) throw new CaptureConflict("requestMismatch");
    if (!source || provisionalItemId !== itemId) {
      const [occupied] = await tx.query("SELECT 1 FROM cloud_items WHERE workspace=$1 AND id=$2", [workspaceId, provisionalItemId]);
      if (occupied || (provisionalGrant && canonical !== itemId)) throw new CaptureConflict("requestMismatch");
    }
    if (itemId !== provisionalItemId) await itemWrite(tx, `
      INSERT INTO cloud_capture_aliases(workspace,id,item_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING
    `, [workspaceId, provisionalItemId, itemId]);
  }
  if (!source && grant) throw new CaptureConflict("grantRevoked");

  const version = await nextCursor(tx);
  const grantEpoch = grant?.epoch ?? 1;
  const disposition = source ? "addedCapture" : "created";
  if (source) {
    await itemWrite(tx, `
      INSERT INTO cloud_revisions(workspace,item_id,version,fields)
      SELECT workspace,id,version,fields FROM cloud_items WHERE workspace=$1 AND id=$2
    `, [workspaceId, itemId]);
    await itemWrite(tx, `UPDATE cloud_items SET version=$3,updated_at=${tx.d1 ? "unixepoch()" : "now()"} WHERE workspace=$1 AND id=$2`, [workspaceId, itemId, version]);
  } else {
    const fields = { title: captureTitle(title, original), body: userNote, url: original, inbox: true, tags, sourceId };
    await itemWrite(tx, `
      INSERT INTO cloud_items(workspace,id,kind,fields,version) VALUES($1,$2,'resource',$3,$4)
    `, [workspaceId, itemId, JSON.stringify(fields), version]);
    await itemWrite(tx, "INSERT INTO cloud_capture_sources(workspace,identity_hash,item_id) VALUES($1,$2,$3)", [workspaceId, sourceHash, itemId]);
    await enqueueSource(tx, workspaceId, itemId, grantEpoch, original);
  }
  await recordGrant(tx, workspaceId, itemId, { epoch: grantEpoch, state: "active", cursor: version, frozenVersion: null, preservationId: null });

  const occurrenceId = randomUUID();
  await itemWrite(tx, `
    INSERT INTO cloud_capture_occurrences(workspace,id,item_id,payload) VALUES($1,$2,$3,$4)
  `, [workspaceId, occurrenceId, itemId, JSON.stringify(linkPayload(request))]);
  await itemWrite(tx, `
    INSERT INTO cloud_capture_receipts(workspace,request_id,request_hash,occurrence_id,item_id,disposition,grant_epoch,version)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)
  `, [workspaceId, requestId, linkHash(key, request, request.grantEpoch), occurrenceId, itemId, disposition, grantEpoch, version]);
  return { requestId, occurrenceId, itemId, disposition, grantEpoch, version, durability: "server", delivery: [] };
}
