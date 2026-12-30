import { randomUUID } from "node:crypto";
import { z } from "zod";
import { CloudLinkCapture, ID } from "@uptodo/protocol";
import type { Database } from "../db.js";
import { CaptureAuthorizationExpired, CaptureConflict, captureLink } from "../capture.js";
import { deterministicId } from "./identity.js";
import { XBookmarks, XFailure, sealXCredentials } from "./x.js";

const scanKind = z.enum(["daily", "backfill", "reconcile"]);
const connectionRow = z.object({ account_id: z.string(), credentials: z.string(), revision: z.uuid() });
const scanRow = z.object({ scan_id: z.uuid(), next_token: z.string().nullable(), pages: z.number().int().nonnegative(),
  state: z.enum(["partial", "complete", "blocked"]), started_at: z.coerce.date() });
const bookmarkRow = z.object({ post_id: z.string(), item_id: ID.nullable() });
const scope = `workspace=$1 AND revision=$2 AND lease=$3 AND lease_expires_at>now()`;

export interface ScanProgress {
  state: "complete" | "partial" | "blocked";
  pages: number;
  reason?: "budget" | "credentials" | "rateLimit" | "source" | "busy";
}

export async function syncBookmarks(input: {
  db: Database;
  x: XBookmarks;
  captureKey: string;
  workspace: string;
  kind: z.infer<typeof scanKind>;
  period: string;
}): Promise<ScanProgress> {
  const { db, x, captureKey } = input;
  const workspace = ID.parse(input.workspace);
  const kind = scanKind.parse(input.kind);
  const period = z.string().min(1).max(32).parse(input.period);
  const lease = randomUUID();
  const [claimed] = await db.query(`UPDATE cloud_x_connections SET lease=$2,lease_expires_at=now()+interval '90 seconds'
    WHERE workspace=$1 AND (lease IS NULL OR lease_expires_at<=now())
    RETURNING account_id,credentials,revision`, [workspace, lease]);
  if (!claimed) {
    const [connection] = await db.query("SELECT 1 FROM cloud_x_connections WHERE workspace=$1", [workspace]);
    return { state: "blocked", pages: 0, reason: connection ? "busy" : "credentials" };
  }
  const connection = connectionRow.parse(claimed);
  const params = [workspace, connection.revision, lease];
  const account = connection.account_id;
  async function refreshLease() {
    const [row] = await db.query(`UPDATE cloud_x_connections SET lease_expires_at=now()+interval '90 seconds'
      WHERE ${scope} RETURNING lease`, params);
    if (!row) throw new XFailure("credentials");
  }

  let pages = 0;
  try {
    await db.query(`INSERT INTO cloud_x_scans(workspace,account_id,kind,period,scan_id,state,started_at,checkpoint_at)
      VALUES ($1,$2,$3,$4,$5,'partial',now(),now()) ON CONFLICT (workspace,account_id,kind) DO UPDATE
      SET period=EXCLUDED.period,scan_id=EXCLUDED.scan_id,next_token=NULL,pages=0,state='partial',
          started_at=now(),checkpoint_at=now()
      WHERE cloud_x_scans.period<>EXCLUDED.period AND
        (cloud_x_scans.kind<>'reconcile' OR cloud_x_scans.state='complete')`, [workspace, account, kind, period, randomUUID()]);
    const key = [workspace, account, kind];
    const [row] = await db.query(`SELECT scan_id,next_token,pages,state,started_at FROM cloud_x_scans
      WHERE workspace=$1 AND account_id=$2 AND kind=$3`, key);
    const scan = scanRow.parse(row);
    pages = scan.pages;
    if (scan.state === "complete") return { state: "complete", pages };
    const limit = kind === "daily" ? Math.max(0, 3 - pages) : 10;
    if (!limit) return { state: "partial", pages };
    let auth = x.read(workspace, account, connection.credentials);
    if (auth.expiresAt < Date.now() + 30_000) {
      auth = await x.refresh(auth);
      const [stored] = await db.query(`UPDATE cloud_x_connections SET credentials=$4 WHERE ${scope} RETURNING lease`,
        [...params, sealXCredentials(auth, x.config.encryptionKey, workspace, account)]);
      if (!stored) throw new XFailure("credentials");
    }
    let cursor = scan.next_token;
    for (let index = 0; index < limit; index++) {
      await refreshLease();
      let page;
      try {
        page = await x.page(workspace, account, auth, cursor);
      } catch (error) {
        if (error instanceof XFailure && error.reason === "invalidCursor" && cursor) {
          await db.query(`UPDATE cloud_x_scans SET next_token=NULL,pages=0,state='partial',scan_id=$5,started_at=now()
            WHERE workspace=$1 AND account_id=$2 AND kind=$3 AND scan_id=$4
              AND EXISTS (SELECT 1 FROM cloud_x_connections WHERE workspace=$1 AND revision=$6 AND lease=$7 AND lease_expires_at>now())`,
          [...key, scan.scan_id, randomUUID(), connection.revision, lease]);
          return { state: "partial", pages, reason: "source" };
        }
        throw error;
      }
      const known = await db.query(`SELECT post_id,item_id FROM cloud_x_bookmarks
        WHERE workspace=$1 AND account_id=$2 AND post_id=ANY($3::text[])`,
      [workspace, account, page.posts.map(post => post.id)]);
      const members = new Map(known.map(raw => { const item = bookmarkRow.parse(raw); return [item.post_id, item.item_id]; }));
      for (const post of page.posts) {
        await refreshLease();
        let item = members.get(post.id);
        if (item === undefined) {
          const requestId = deterministicId("x-bookmark:v1", workspace, account, post.id);
          const [previous] = await db.query(`SELECT item_id FROM cloud_capture_receipts
            WHERE workspace=$1 AND request_id=$2`, [workspace, requestId]);
          if (previous) item = ID.parse(previous.item_id);
          else {
            try {
              const receipt = await captureLink(db, captureKey, CloudLinkCapture.parse({
                version: 2, requestId, workspaceId: workspace, visibility: "cloud", intent: "save",
                input: { type: "link", url: `https://x.com/i/web/status/${post.id}`, suppliedText: post.text ?? "" },
                provenance: { entrypoint: "x-bookmark" },
              }), { text: `SELECT 1 FROM cloud_x_connections WHERE ${scope} FOR UPDATE`, params });
              item = receipt.itemId;
            } catch (error) {
              if (!(error instanceof CaptureConflict) || error.code !== "grantRevoked") throw error;
              item = null;
            }
          }
        }
        const [saved] = await db.query(`INSERT INTO cloud_x_bookmarks
          (workspace,account_id,post_id,item_id,first_seen_at,last_seen_at,reconciliation_id,present)
          SELECT $1,$2,$3,$4,now(),now(),$5,true
          WHERE EXISTS (SELECT 1 FROM cloud_x_connections WHERE workspace=$1 AND revision=$6 AND lease=$7 AND lease_expires_at>now())
          ON CONFLICT (workspace,account_id,post_id) DO UPDATE SET
            last_seen_at=now(),reconciliation_id=COALESCE(EXCLUDED.reconciliation_id,cloud_x_bookmarks.reconciliation_id),present=true
          RETURNING post_id`, [workspace, account, post.id, item, kind === "reconcile" ? scan.scan_id : null, connection.revision, lease]);
        if (!saved) throw new XFailure("credentials");
      }
      await refreshLease();
      const finish = page.nextToken === null;
      const statements = [{
        text: `UPDATE cloud_x_scans SET next_token=$5,pages=pages+1,state=$6,checkpoint_at=now()
          WHERE workspace=$1 AND account_id=$2 AND kind=$3 AND scan_id=$4
            AND EXISTS (SELECT 1 FROM cloud_x_connections WHERE workspace=$1 AND revision=$7 AND lease=$8 AND lease_expires_at>now())
          RETURNING scan_id`,
        params: [...key, scan.scan_id, page.nextToken, finish ? "complete" : "partial", connection.revision, lease],
      }];
      if (finish && kind === "reconcile") {
        statements.push({
          text: `UPDATE cloud_x_bookmarks SET present=false WHERE workspace=$1 AND account_id=$2 AND last_seen_at<$4
            AND reconciliation_id IS DISTINCT FROM $3
            AND EXISTS (SELECT 1 FROM cloud_x_scans WHERE workspace=$1 AND account_id=$2 AND kind='reconcile'
              AND scan_id=$3 AND state='complete')
            AND EXISTS (SELECT 1 FROM cloud_x_connections WHERE workspace=$1 AND revision=$5 AND lease=$6 AND lease_expires_at>now())`,
          params: [workspace, account, scan.scan_id, scan.started_at.toISOString(), connection.revision, lease],
        });
      }
      const [checkpoint] = await db.batch(statements);
      if (!checkpoint?.length) throw new XFailure("credentials");
      pages++;
      if (finish) return { state: "complete", pages };
      cursor = page.nextToken;
    }
    return { state: "partial", pages };
  } catch (error) {
    if (error instanceof CaptureAuthorizationExpired) return { state: "blocked", pages, reason: "credentials" };
    if (!(error instanceof XFailure)) throw error;
    return { state: "blocked", pages, reason: error.reason === "invalidCursor" ? "source" : error.reason };
  } finally {
    await db.query("UPDATE cloud_x_connections SET lease=NULL,lease_expires_at=NULL WHERE workspace=$1 AND revision=$2 AND lease=$3", params);
  }
}
