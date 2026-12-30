import { processingProviders } from "../hosting/processing.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ID } from "@uptodo/protocol";
import type { Database } from "../db.js";
import { SpendLedger } from "../automation/budget.js";
import { currentEvidence, evidenceId, joinedEvidence } from "../enrichment/evidence.js";
import { workspaceWriteLock } from "../items.js";
import { chunkCharacters, embed, embeddingProfileId, type EmbeddingProfile } from "./provider.js";

const chunksPerEvidence = 16;
const maximumAttempts = 4;
const document = `left(concat_ws(E'\n',nullif(e.metadata->>'title',''),nullif(e.metadata->>'description',''),nullif(e.body,'')),${chunkCharacters * chunksPerEvidence})`;
const chunkInput = (position: string) => `btrim(substr(${document},${position}*${chunkCharacters}+1,${chunkCharacters}))`;
const candidate = z.object({
  workspace: ID, evidenceId, chunk: z.number().int().nonnegative(), input: z.string(), inputHash: evidenceId,
});
type Candidate = z.infer<typeof candidate>;
const hit = z.object({ resourceId: ID, version: z.coerce.number().int().positive(), evidenceId, snippet: z.string() });
const eligibleLease = `s.workspace=$1 AND s.evidence_id=$2 AND s.profile=$3 AND s.chunk=$4 AND s.input_hash=$5
  AND s.lease_token=$6 AND s.embedding IS NULL AND s.ready_at>now() AND (${currentEvidence})`;

export class SemanticSearch {
  private readonly ledger: SpendLedger;
  private readonly profileId: string;
  private readonly providers: string[];

  constructor(private readonly db: Database, private readonly profile: EmbeddingProfile, private readonly send = fetch, transcription?: string) {
    this.providers = processingProviders(profile, transcription);
    this.ledger = new SpendLedger(db);
    this.profileId = embeddingProfileId(profile);
  }

  async available(): Promise<boolean> {
    if (this.profile.priceValidUntil <= new Date()) return false;
    const [row] = await this.db.query(`SELECT to_regclass('cloud_evidence_embeddings') IS NOT NULL AND to_regtype('vector') IS NOT NULL AND
      EXISTS(SELECT 1 FROM pg_extension WHERE extname='vector') AS available`);
    return row?.available === true;
  }

  private async claim(): Promise<(Candidate & { token: string }) | undefined> {
    const [row] = await this.db.query(`SELECT e.workspace,e.id AS "evidenceId",part.chunk,part.input,digest.hash AS "inputHash"
      FROM cloud_evidence e ${joinedEvidence}
      CROSS JOIN LATERAL generate_series(0,(char_length(${document})-1)/${chunkCharacters}) AS part_number(chunk)
      CROSS JOIN LATERAL (SELECT part_number.chunk,${chunkInput("part_number.chunk")} AS input) part
      CROSS JOIN LATERAL (SELECT encode(sha256(convert_to(part.input,'UTF8')),'hex') AS hash) digest
      LEFT JOIN cloud_evidence_embeddings s ON s.workspace=e.workspace AND s.evidence_id=e.id
        AND s.profile=$1 AND s.chunk=part.chunk AND s.input_hash=digest.hash
      WHERE EXISTS (SELECT 1 FROM cloud_processing p WHERE p.workspace=e.workspace AND $3::text[]=p.providers)
        AND (${currentEvidence}) AND part.input<>'' AND s.embedding IS NULL
        AND COALESCE(s.attempts,0)<$2 AND COALESCE(s.ready_at,'-infinity')<=now()
      ORDER BY e.fetched_at DESC,e.workspace,e.id,part.chunk LIMIT 1`, [this.profileId, maximumAttempts, this.providers]);
    if (!row) return;
    const work = candidate.parse(row);
    const token = randomUUID();
    const [, claimed] = await this.db.batch([
      { text: workspaceWriteLock, params: [work.workspace] },
      {
        text: `INSERT INTO cloud_evidence_embeddings(workspace,evidence_id,profile,chunk,input_hash,attempts,ready_at,lease_token)
          SELECT e.workspace,e.id,$3,$4,$5,1,now()+interval '90 seconds',$6
          FROM cloud_evidence e ${joinedEvidence}
          WHERE e.workspace=$1 AND e.id=$2 AND (${currentEvidence})
          ON CONFLICT (workspace,evidence_id,profile,chunk,input_hash) DO UPDATE
          SET attempts=cloud_evidence_embeddings.attempts+1,ready_at=excluded.ready_at,lease_token=excluded.lease_token
          WHERE cloud_evidence_embeddings.embedding IS NULL AND cloud_evidence_embeddings.attempts<$7
            AND cloud_evidence_embeddings.ready_at<=now() RETURNING lease_token`,
        params: [work.workspace, work.evidenceId, this.profileId, work.chunk, work.inputHash, token, maximumAttempts],
      },
    ]);
    if (claimed?.length) return { ...work, token };
  }

  async processNext(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || !await this.available()) return false;
    const work = await this.claim();
    if (!work) return false;
    const params = [work.workspace, work.evidenceId, this.profileId, work.chunk, work.inputHash, work.token];
    const authorize = async () => (await this.db.query(`SELECT 1 FROM cloud_evidence e ${joinedEvidence}
      JOIN cloud_evidence_embeddings s ON s.workspace=e.workspace AND s.evidence_id=e.id
      WHERE ${eligibleLease} AND EXISTS (SELECT 1 FROM cloud_processing p WHERE p.workspace=e.workspace AND $7::text[]=p.providers)`,
    [...params, this.providers])).length === 1;
    const result = await embed(this.ledger, this.profile, work.workspace, work.input, authorize, signal, this.send, work.token);
    await this.db.batch([
      { text: workspaceWriteLock, params: [work.workspace] },
      result.kind === "vector" ? {
        text: `UPDATE cloud_evidence_embeddings s SET embedding=$7::vector,lease_token=NULL
          FROM cloud_evidence e ${joinedEvidence}
          WHERE s.workspace=e.workspace AND s.evidence_id=e.id AND ${eligibleLease}`,
        params: [...params, JSON.stringify(result.value)],
      } : {
        text: `UPDATE cloud_evidence_embeddings s SET lease_token=NULL,ready_at=now()+$7*interval '1 second',
          attempts=attempts-$8::integer FROM cloud_evidence e ${joinedEvidence}
          WHERE s.workspace=e.workspace AND s.evidence_id=e.id AND ${eligibleLease}`,
        params: [...params, result.kind === "budget" ? 1800 : 300, result.kind === "unavailable" ? 0 : 1],
      },
    ]);
    return true;
  }

  async search(workspace: string, query: string, limit: number, signal = AbortSignal.timeout(15_000)) {
    if (!await this.available()) return;
    const params = [workspace, this.profileId];
    const matching = `FROM cloud_evidence_embeddings s JOIN cloud_evidence e ON e.workspace=s.workspace AND e.id=s.evidence_id
      ${joinedEvidence} WHERE s.workspace=$1 AND s.profile=$2 AND s.embedding IS NOT NULL AND (${currentEvidence})`;
    const authorize = async () => (await this.db.query(`SELECT 1 ${matching}
      AND EXISTS (SELECT 1 FROM cloud_processing p WHERE p.workspace=e.workspace AND $3::text[]=p.providers) LIMIT 1`,
    [...params, this.providers])).length === 1;
    const result = await embed(this.ledger, this.profile, workspace, query, authorize, signal, this.send);
    if (result.kind !== "vector") return;
    const rows = await this.db.query(`WITH scored AS MATERIALIZED (
        SELECT e.item_id AS "resourceId",i.version,e.id AS "evidenceId",s.chunk,
          left(${chunkInput("s.chunk")},280) AS snippet,s.embedding <=> $3::vector AS distance ${matching}
      ), ranked AS (
        SELECT DISTINCT ON ("resourceId") * FROM scored WHERE distance<=0.7
        ORDER BY "resourceId",distance,"evidenceId",chunk
      ) SELECT "resourceId",version,"evidenceId",snippet FROM ranked ORDER BY distance,"resourceId" LIMIT $4`,
    [...params, JSON.stringify(result.value), limit]);
    return z.array(hit).parse(rows);
  }
}
