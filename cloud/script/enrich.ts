import { destination } from "../src/hosting/processing.js";
import { z } from "zod";
import { database } from "../src/db.js";
import { EnrichmentJobs } from "../src/enrichment/jobs.js";
import { runWorker } from "../src/enrichment/worker.js";
import { Media } from "../src/enrichment/media/attachments.js";
import { configuredMedia } from "../src/enrichment/media/store.js";
import { MediaJobs } from "../src/enrichment/media/analysis.js";
import { configuredDocuments } from "../src/enrichment/media/document.js";
import { configuredTranscript } from "../src/enrichment/media/transcribe.js";
import { configuredEmbedding } from "../src/semantic/provider.js";
import { SemanticSearch } from "../src/semantic/search.js";

const controller = new AbortController();
process.once("SIGTERM", () => controller.abort());
process.once("SIGINT", () => controller.abort());
try {
  const url = z.url().parse(process.env.DATABASE_URL);
  const db = database(url);
  const store = configuredMedia();
  const media = store ? new Media(db, store) : undefined;
  const transcription = configuredTranscript();
  const documents = configuredDocuments();
  if ((transcription || documents) && !media) throw new Error("Media extraction requires a private media provider");
  const embedding = configuredEmbedding();
  const analysis = media && new MediaJobs(db, media, { transcription, documents, embedding });
  const semantic = embedding ? new SemanticSearch(db, embedding, fetch, transcription && destination("Transcription", transcription)) : undefined;
  if (semantic && !await semantic.available()) console.error("Semantic indexing is paused. Check the pgvector migration and price profile.");
  await runWorker(new EnrichmentJobs(db), controller.signal, process.argv.includes("--once"), media || semantic ? async () => {
    const reconciled = await media?.reconcile();
    const analyzed = await analysis?.processNext(controller.signal);
    const embedded = await semantic?.processNext(controller.signal);
    return !!(reconciled || analyzed || embedded);
  } : undefined).finally(() => analysis?.close());
} catch (error) {
  if (!controller.signal.aborted) {
    console.error("Enrichment worker stopped", error instanceof Error ? error.name : "UnknownError");
    process.exitCode = 1;
  }
}
