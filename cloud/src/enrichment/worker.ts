import { setTimeout as delay } from "node:timers/promises";
import type { Retrieval } from "./model.js";
import { EnrichmentJobs } from "./jobs.js";
import { retrieveSource } from "./sources.js";

type Reader = (url: string, signal?: AbortSignal) => Promise<Retrieval>;

export async function processNext(
  jobs: EnrichmentJobs,
  signal?: AbortSignal,
  read: Reader = (url, requestSignal) => retrieveSource(url, undefined, requestSignal),
): Promise<boolean> {
  signal?.throwIfAborted();
  const job = await jobs.claim();
  if (!job) return false;
  if (!await jobs.authorized(job)) return true;
  const result = await read(job.sourceUrl, signal);
  if (!signal?.aborted) await jobs.settle(job, result);
  return true;
}

export async function runWorker(jobs: EnrichmentJobs, signal: AbortSignal, once: boolean, reconcile?: () => Promise<boolean>) {
  while (!signal.aborted) {
    const processed = await processNext(jobs, signal);
    const reconciled = !signal.aborted && await reconcile?.();
    if (once) return;
    if (!processed && !reconciled) await delay(4000, undefined, { signal }).catch(error => {
      if (!signal.aborted) throw error;
    });
  }
}
