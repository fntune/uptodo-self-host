import type { EmbeddingProfile } from "../../semantic/provider.js";
import { destination, processingProviders } from "../../hosting/processing.js";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { ID } from "@uptodo/protocol";
import type { Database } from "../../db.js";
import type { SourceEvidence } from "../model.js";
import { SpendLedger } from "../../automation/budget.js";
import { workspaceWriteLock } from "../../items.js";
import { Media } from "./attachments.js";
import { documentTypes, extractDocument, type DocumentProfile } from "./document.js";
import { OriginalCache, verifiedBytes } from "./input.js";
import { audioTypes, extractSegment, maximumAudioBytes, maximumSeconds, segmentSeconds, transcribe, type TranscriptProfile } from "./transcribe.js";

const lease = z.object({
  workspace: ID,
  attachmentId: z.uuid(),
  offset: z.number().int().nonnegative(),
  failures: z.number().int().nonnegative(),
  token: z.uuid(),
  mediaType: z.string(),
  contentHash: z.string(),
});
type MediaLease = z.infer<typeof lease>;
const originalKey = (job: MediaLease) => JSON.stringify([job.workspace, job.attachmentId, job.contentHash]);
const originalStorageBytes = 4 * maximumAudioBytes;

const active = `
  JOIN cloud_media m ON m.workspace=a.workspace AND m.id=a.attachment_id AND m.state='ready'
  JOIN cloud_items i ON i.workspace=m.workspace AND i.id=m.item_id AND NOT i.deleted
  JOIN cloud_grants g ON g.workspace=m.workspace AND g.item_id=m.item_id AND g.epoch=m.epoch AND g.state='active'
`;
const current = `a.workspace=$1 AND a.attachment_id=$2::uuid AND a.lease_token=$3::uuid
  AND a.state='running' AND a.lease_until>now()`;

export class MediaJobs {
  private readonly ledger: SpendLedger;
  private readonly providers: string[];
  private readonly types: string[];
  private readonly originals = new OriginalCache(originalStorageBytes);

  constructor(private readonly db: Database, private readonly media: Media,
    private readonly profiles: { transcription?: TranscriptProfile; documents?: DocumentProfile; embedding?: EmbeddingProfile }, private readonly send = fetch) {
    this.providers = processingProviders(profiles.embedding, profiles.transcription && destination("Transcription", profiles.transcription));
    this.ledger = new SpendLedger(db);
    this.types = [
      ...(profiles.transcription ? audioTypes : []),
      ...(profiles.documents ? documentTypes : []),
    ];
  }

  async processNext(externalSignal: AbortSignal): Promise<boolean> {
    if (externalSignal.aborted || !this.types.length) return false;
    const job = await this.claim();
    if (!job) {
      await this.close();
      return false;
    }
    const signal = AbortSignal.any([externalSignal, AbortSignal.timeout(85_000)]);
    const documents = this.profiles.documents;
    if (documents && documentTypes.includes(job.mediaType)) {
      const object = await this.media.download(job.workspace, job.attachmentId, signal);
      if (!object) {
        await this.update(job, "unavailable", "missingAttachment");
        return true;
      }
      let evidence: SourceEvidence | undefined;
      try {
        evidence = await extractDocument(object, {
          mime: job.mediaType, hash: job.contentHash, attachmentId: job.attachmentId,
        }, documents, signal);
      } catch {
        if (!signal.aborted) await this.update(job, "unavailable", "documentDecoder");
        return true;
      }
      if (signal.aborted) return true;
      if (evidence) await this.commit(job, evidence, "complete", null, 0);
      else await this.update(job, "unavailable", "noDocumentText");
      return true;
    }
    const profile = this.profiles.transcription;
    if (!profile) return true;
    let original = this.originals.get(originalKey(job));
    if (!original) {
      const object = await this.media.download(job.workspace, job.attachmentId, signal);
      if (!object) {
        await this.update(job, "unavailable", "missingAttachment");
        return true;
      }
      const bytes = await verifiedBytes(object, job.contentHash, maximumAudioBytes);
      if (bytes) original = await this.originals.add(originalKey(job), bytes);
    }
    let segment;
    try {
      segment = original && await extractSegment(original.path, job.mediaType, job.offset, profile.ffmpeg, signal);
    } catch {
      if (!signal.aborted) await this.update(job, "unavailable", "audioDecoder");
      return true;
    }
    if (!segment) {
      await this.update(job, job.offset > 0 ? "complete" : "unavailable", job.offset > 0 ? null : "noAudio");
      return true;
    }
    const attempt = { workspace: job.workspace, attemptId: job.token };
    const outcome = await transcribe(this.ledger, profile, attempt, segment, () => this.authorized(job), signal, this.send);
    if (externalSignal.aborted) return true;
    if (outcome.kind === "budget") {
      await this.update(job, "waitingBudget", "budgetOrPrice", 3600);
    } else if (outcome.kind === "unavailable") {
      const retry = job.failures < 2;
      await this.update(job, retry ? "queued" : "unavailable", "provider", retry ? 90 * (job.failures + 1) : 0, 1);
    } else {
      const nextOffset = job.offset + segmentSeconds;
      const limited = nextOffset >= maximumSeconds && segment.durationMs >= segmentSeconds * 1000;
      const complete = limited || segment.durationMs < segmentSeconds * 1000;
      await this.commit(job, {
        adapter: `transcript:${profile.model}:v1`, body: outcome.text, metadata: {},
        coverage: {
          kind: "transcript", attachmentId: job.attachmentId,
          startMs: job.offset * 1000, endMs: job.offset * 1000 + segment.durationMs, limited,
        },
      }, complete ? "complete" : "queued", limited ? "durationLimit" : null, nextOffset);
    }
    return true;
  }

  async close(): Promise<void> {
    await this.originals.clear();
  }

  private async claim(): Promise<MediaLease | undefined> {
    const [, rows] = await this.db.batch([
      {
        text: `INSERT INTO cloud_media_jobs(workspace,attachment_id)
          SELECT m.workspace,m.id FROM cloud_media m
          JOIN cloud_items i ON i.workspace=m.workspace AND i.id=m.item_id AND NOT i.deleted
          JOIN cloud_grants g ON g.workspace=m.workspace AND g.item_id=m.item_id AND g.epoch=m.epoch AND g.state='active'
          WHERE m.state='ready' AND m.media_type=ANY($1::text[])
            AND (m.media_type=ANY($2::text[]) OR EXISTS (SELECT 1 FROM cloud_processing p WHERE p.workspace=m.workspace AND $3::text[]=p.providers))
            AND (m.role='original' OR (m.role='screenshot' AND m.media_type=ANY($2::text[])))
            AND NOT EXISTS (SELECT 1 FROM cloud_media_jobs a WHERE a.workspace=m.workspace AND a.attachment_id=m.id)
          ORDER BY m.next_check_at,m.id LIMIT 1 ON CONFLICT DO NOTHING`,
        params: [this.types, documentTypes, this.providers],
      },
      {
        text: `WITH candidate AS (
          SELECT a.workspace,a.attachment_id,m.media_type,m.content_hash
          FROM cloud_media_jobs a ${active}
          WHERE m.media_type=ANY($2::text[])
            AND (m.media_type=ANY($3::text[]) OR EXISTS (SELECT 1 FROM cloud_processing p WHERE p.workspace=m.workspace AND $4::text[]=p.providers)) AND (
            (a.state IN ('queued','waitingBudget') AND a.available_at<=now()) OR
            (a.state='running' AND a.lease_until<=now())
          )
          ORDER BY a.available_at,a.attachment_id LIMIT 1 FOR UPDATE OF a SKIP LOCKED
        )
        UPDATE cloud_media_jobs a SET state='running',lease_token=$1::uuid,lease_until=now()+interval '2 minutes'
        FROM candidate c WHERE c.workspace=a.workspace AND c.attachment_id=a.attachment_id
        RETURNING a.workspace,a.attachment_id AS "attachmentId",a.offset_seconds AS offset,a.failures,
          a.lease_token AS token,c.media_type AS "mediaType",c.content_hash AS "contentHash"`,
        params: [randomUUID(), this.types, documentTypes, this.providers],
      },
    ]);
    return rows?.[0] ? lease.parse(rows[0]) : undefined;
  }

  private async authorized(job: MediaLease): Promise<boolean> {
    return (await this.db.query(`SELECT a.attachment_id FROM cloud_media_jobs a ${active} WHERE ${current}
      AND EXISTS (SELECT 1 FROM cloud_processing p WHERE p.workspace=a.workspace AND $4::text[]=p.providers)`,
      [job.workspace, job.attachmentId, job.token, this.providers])).length === 1;
  }

  private async update(job: MediaLease, state: "queued" | "waitingBudget" | "complete" | "unavailable",
    reason: string | null, delaySeconds = 0, failures = 0) {
    if (state === "complete" || state === "unavailable") await this.originals.remove(originalKey(job));
    await this.db.batch([
      { text: workspaceWriteLock, params: [job.workspace] },
      {
        text: `WITH allowed AS (
          SELECT a.workspace,a.attachment_id FROM cloud_media_jobs a ${active} WHERE ${current} FOR UPDATE OF a
        )
        UPDATE cloud_media_jobs a SET state=$4,reason=$5,available_at=now()+$6::int*interval '1 second',
          failures=failures+$7,lease_token=NULL,lease_until=NULL
        FROM allowed WHERE a.workspace=allowed.workspace AND a.attachment_id=allowed.attachment_id`,
        params: [job.workspace, job.attachmentId, job.token, state, reason, delaySeconds, failures],
      },
    ]);
  }

  private async commit(job: MediaLease, { adapter, body, metadata, coverage }: SourceEvidence,
    state: "complete" | "queued", reason: string | null, nextOffset: number) {
    if (state === "complete") await this.originals.remove(originalKey(job));
    const fingerprint = createHash("sha256").update(JSON.stringify([adapter, body, metadata, coverage])).digest("hex");
    const id = createHash("sha256").update(JSON.stringify([job.workspace, job.contentHash, fingerprint])).digest("hex");
    await this.db.batch([
      { text: workspaceWriteLock, params: [job.workspace] },
      {
        text: `WITH allowed AS MATERIALIZED (
          SELECT a.workspace,a.attachment_id,m.item_id,m.epoch,coalesce(i.fields->>'url','') AS source_url
          FROM cloud_media_jobs a ${active} WHERE ${current} FOR UPDATE OF a
        ), stored AS (
          INSERT INTO cloud_evidence(workspace,item_id,epoch,source_url,id,adapter,fingerprint,body,metadata,coverage)
          SELECT workspace,item_id,epoch,source_url,$4,$5,$6,$7,$8::jsonb,$9::jsonb FROM allowed
          ON CONFLICT DO NOTHING
        )
        UPDATE cloud_media_jobs a SET state=$10,reason=$11,offset_seconds=$12,failures=0,available_at=now(),
          lease_token=NULL,lease_until=NULL
        FROM allowed WHERE a.workspace=allowed.workspace AND a.attachment_id=allowed.attachment_id`,
        params: [job.workspace, job.attachmentId, job.token, id, adapter, fingerprint, body,
          JSON.stringify(metadata), JSON.stringify(coverage), state, reason, nextOffset],
      },
    ]);
  }
}
