# Run your own UpTodo server

For a new installation, choose [Cloudflare with D1](HOSTING.md#install-from-the-cloudflare-dashboard) or [Vercel with Neon or your own PostgreSQL database](HOSTING.md#install-from-the-vercel-dashboard). Both installers create the tables and generate the keys. On Cloudflare, download `UPTODO-SETUP.txt` from the private R2 bucket connected to `SETUP`. On Vercel, download it from the private Blob store. Keep the file private and [use it to create the first account](HOSTING.md#use-the-setup-file).

The instructions below apply to manual PostgreSQL deployments. Keep your existing database and settings when you update a server. The deployment buttons do not transfer existing data. The Node server requires Node.js 22.20 or later in the 22 series and PostgreSQL 17 or later. The Docker setup keeps the older single-owner mode.

## Docker Compose

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm --filter @uptodo/protocol build
pnpm --filter @uptodo/cloud exec tsx script/setup.ts https://notes.example.com
# Read cloud/access.local.txt privately for the generated owner password.
docker compose --env-file cloud/.env -f cloud/compose.yml up --build -d
```

The setup script refuses to replace an existing `.env`. It writes credentials with owner-only permissions; both files are excluded from Git and Docker images. The Postgres volume persists independently of the containers. The app binds to `127.0.0.1:3000` on the host, and Postgres is accessible only inside the Compose network. Serve it behind your HTTPS reverse proxy. For example, with Caddy on the host:

```caddy
notes.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

Set `TRUST_PROXY=1` when exactly one trusted proxy is the only route to the app. Keep the loopback host binding. For loopback-only testing, omit the origin argument when running setup and open `http://localhost:3000/app`.

Use `https://notes.example.com` in the Apple app's **Settings → Web & MCP access → Your own server → Server password**, and `https://notes.example.com/mcp` in your MCP client. The web app is at `/app`. To connect from `https://app.uptodo.ai`, add that exact origin to comma-separated `WEB_ORIGINS` and restart the app. Browser CORS is denied for other origins; tokens are still required on every data request.

## Existing Postgres

Set these environment variables in your process manager:

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Standard Postgres connection string, including your TLS settings. |
| `DATABASE_DRIVER` | `postgres` (default); `neon` explicitly selects the optional Neon HTTP adapter. |
| `UPTODO_ORIGIN` | Exact public origin used for OAuth issuer and MCP resource identity. |
| `UPTODO_AUTH_MODE` | Select `accounts` for individual users. Older deployments default to `owner`. |
| `UPTODO_REGISTRATION_KEY` | Optional invitation key for creating accounts. The setup command generates this key for each self-hosted installation. |
| `OWNER_PASSWORD_HASH` | Password digest for owner mode only. Remove it before enabling accounts. |
| `CRON_SECRET` | Secret for the cleanup endpoint. |
| `WEB_ORIGINS` | Comma-separated browser origins allowed to call the API; same origin is always allowed. |
| `HOST`, `PORT` | Listener, default `127.0.0.1:3000`. |
| `TRUST_PROXY` | Number of trusted reverse proxies; default zero outside Vercel. |

```sh
pnpm build
pnpm --filter @uptodo/cloud migrate
pnpm cloud
```

Load the environment through your process manager or an owner-readable env file. Never put secrets in a public web build. The schema is idempotent and requires no database extension. The tested SQL uses ordinary Postgres JSONB, sequences and full-text indexes.

## Enrichment worker and attachments

The API and worker must have the same model and endpoint settings. Approve the providers in **Data & connections → External AI processing** for each workspace. A provider change pauses external AI until you approve the new list. For a private Cloudflare bucket use `UPTODO_MEDIA_PROVIDER=r2` and region `auto`. See [bucket setup](../web/public/hosting.html#setup).

Apply the current migration before enabling capture v2 or running the worker. An existing Compose volume runs the initialization SQL only when first created. On an existing Compose deployment, rebuild and start the `app` service, then run the migration inside its container. The container has the database connection string and can reach the `db` service.

```sh
docker compose --env-file cloud/.env -f cloud/compose.yml up --build -d app
docker compose --env-file cloud/.env -f cloud/compose.yml exec app pnpm --filter @uptodo/cloud migrate
```

For a standalone deployment, use the same private Postgres connection for the API and worker. For either deployment, set a stable `UPTODO_CAPTURE_V2_KEY` on the API to identify sources and authenticate capture replays. Run the standalone migration and worker with these commands.

```sh
pnpm --filter @uptodo/cloud migrate
pnpm --filter @uptodo/cloud enrich
```

For Docker Compose, start the optional worker with `docker compose --env-file cloud/.env -f cloud/compose.yml --profile enrichment up --build -d`. A worker run with `--once` processes one available enrichment job and checks one pending attachment. The worker processes public articles and public GitHub sources. It labels social previews as metadata. It publishes evidence only while the sharing grant and source still match. A worker claims a job for a limited period. It can continue from a saved checkpoint after an interruption. Completion checks the claim, the source, and the grant before it writes evidence.

Set `UPTODO_MEDIA_PROVIDER=s3` on both processes to enable a private S3-compatible store. Configure `UPTODO_MEDIA_BUCKET`, `UPTODO_MEDIA_REGION`, optional HTTPS `UPTODO_MEDIA_S3_ENDPOINT`, and the standard AWS credentials. Use a dedicated private prefix with conditional PUT, read, and delete access. Versioned buckets also need permission to delete the uploaded version. [S3 conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html), [S3 version deletion](https://docs.aws.amazon.com/AmazonS3/latest/API/API_DeleteObject.html)

Set `UPTODO_MEDIA_PROVIDER=vercel-blob` for a private Vercel Blob store. The hosted API can use the linked store's OIDC configuration. A worker outside Vercel needs the store's read-write token in its secret environment. Both providers issue short-lived upload URLs for approved item attachments of up to 50 MiB. Files stay in staging until the size, SHA-256 hash, and active grant pass validation. The worker reconciles uploads left unfinished by a client and removes revoked bytes after outstanding upload URLs expire. [Vercel private signed uploads](https://vercel.com/docs/vercel-blob/vercel-signed-urls)

Set `UPTODO_EXTRACT_DOCUMENTS=1` to enable local document extraction with a private media store. For the Compose worker, build with `UPTODO_INSTALL_DOCUMENT_TOOLS=1`. For a standalone worker, install Poppler's `pdftotext` and Tesseract with English data. The worker reads the text layer of the first 25 PDF pages and runs English OCR on PNG and JPEG originals or screenshots. Each file is limited to 12 MiB, each image to 12 megapixels and each decoder invocation to 20 seconds. The Compose worker has a 512 MiB memory limit. [Poppler](https://poppler.freedesktop.org/releases/), [Tesseract command line](https://tesseract-ocr.github.io/tessdoc/Command-Line-Usage.html)

Audio transcription requires a configured private store and FFmpeg. For the Compose worker, set `UPTODO_INSTALL_FFMPEG=1` when building. For a standalone worker, put FFmpeg on its path or set `UPTODO_FFMPEG`. Enable transcription by setting `UPTODO_TRANSCRIPTION_ENDPOINT` to the full HTTPS transcription route and supplying `UPTODO_TRANSCRIPTION_KEY`, `UPTODO_TRANSCRIPTION_MODEL`, `UPTODO_TRANSCRIPTION_PRICE_VERSION`, `UPTODO_TRANSCRIPTION_PRICE_VALID_UNTIL` and a verified upper bound in `UPTODO_TRANSCRIPTION_MAX_MICROS_PER_SEGMENT`. The bound must cover every charge for one request. The worker submits up to 60 seconds of audio per call, checkpoints each searchable time range and stops after 20 minutes per original. It records partial coverage at that limit. The shared monthly ledger stops submissions when the price profile expires or spend admission fails. [OpenAI file transcription API](https://developers.openai.com/api/docs/guides/speech-to-text)

## Optional semantic search

Semantic search requires pgvector on the PostgreSQL server. The stock Compose database image lacks pgvector, and the stock Compose file supplies no embedding settings. For Compose, use an override that selects a PostgreSQL 17 image with pgvector and passes the embedding settings below to both the `app` and `enrichment` services.

Run `pnpm --filter @uptodo/cloud migrate --semantic` with a role that can create the extension. For Compose, run it in the `app` container as shown above, with the override active. The default migration and keyword search work without pgvector.

Set the capture v2 server key on the API and use the same embedding profile on the API and enrichment worker. Set `UPTODO_EMBEDDING_ENDPOINT` to a trusted OpenAI-compatible HTTPS embeddings endpoint. Supply `UPTODO_EMBEDDING_KEY`, `UPTODO_EMBEDDING_MODEL`, `UPTODO_EMBEDDING_REVISION` and `UPTODO_EMBEDDING_DIMENSIONS`. Change the revision when replacing the model weights or embedding behavior so the worker rebuilds the index. The endpoint must accept the `dimensions` parameter and return one float vector per request.

Set `UPTODO_EMBEDDING_PRICE_VERSION`, `UPTODO_EMBEDDING_PRICE_VALID_UNTIL` and a verified `UPTODO_EMBEDDING_MAX_MICROS_PER_REQUEST` that covers every charge for one request of up to 4,000 UTF-8 bytes. The worker indexes the first 16,000 characters of current shared source evidence in chunks. The provider receives those excerpts and queries explicitly submitted for semantic search. The shared monthly ledger reserves the configured maximum before sending. Successful requests count at the upper bound until reconciled, and unknown outcomes keep their holds.

Use **Search by meaning** in the web app or set `semantic: true` on the MCP `search` tool. When the provider is unavailable or admission fails, both return keyword results. The REST endpoint accepts `GET /api/search?q=…&semantic=1` and reports the mode in `X-UpTodo-Search-Mode`.

## Backups, maintenance and moving

Back up Postgres with your usual `pg_dump`/managed backup workflow, and keep the server environment securely. Browser **Data & connections → Export library** exports the portable records in the connected workspace. Restore by connecting the destination and explicitly importing; conflicting IDs are rejected before import. Imported stable IDs preserve task sources and wiki links. Only identical records are skipped on a retry.

Run `GET /api/maintenance` daily with `Authorization: Bearer <CRON_SECRET>` from your scheduler; expired credentials, rate-limit state and old content-free audit rows are removed. Use a private scheduler secret store rather than a public URL parameter. This endpoint never deletes live workspace content.

Do not change the OAuth public origin while clients are using its old resource identity. Reconnect MCP clients after changing hostnames. Disconnect native devices from the old server and explicitly choose items for the new one. Unsharing before disconnecting removes readable cloud copies and revisions, while retaining local content and a content-free remote marker. Provider backups have independent retention.

## Validate your server

Run `pnpm test` for the embedded Postgres suite. For your deployment, check health, login, capture, search, revision updates, and OAuth over the configured HTTPS origin. Restore a test backup to a separate database and check its records before you rely on the backup.

## Bookmark automation and migration

Use the server's Node 22 environment and apply the current database schema first. Set `UPTODO_CAPTURE_V2_KEY` to the same stable secret on the API and automation runner. A different key changes source identities and breaks replay, so back it up along with the database credentials.

```sh
pnpm --filter @uptodo/cloud exec tsx script/automation.ts --help
pnpm --filter @uptodo/cloud exec tsx script/automation.ts grok-inspect archive.json ./originals ./retained-private.json
pnpm --filter @uptodo/cloud exec tsx script/automation.ts grok-import WORKSPACE archive.json REVIEWED_SHA256 ./originals
```

Inspect runs without a database connection. It validates a normalized `grok-bookmarked` manifest, checks optional original-file hashes and reports what is ready for import. The optional retained manifest is created locally with owner-only permissions. An entry needs explicit `"visibility":"cloud"` to be eligible for hosted import. A relationship with a private or unresolved endpoint stays in the retained manifest. Use the exact SHA-256 from the review step to import. Repeat runs reuse the same capture and relationship identities.

Supply `MEDIA_DIRECTORY` and configure private media storage on the runner to upload verified originals for explicitly cloud-classified links. All input files stay in place. The import report counts originals by outcome. `deferred` means the runner lacks the originals directory or storage configuration. `unverified` means the local file is missing or fails the path, size or checksum checks. `unsupported` means the attachment falls outside the media service's supported types or sizes. `blocked` indicates the attachment grant, identity or per-item limit prevented upload. Rerun the same import to resume `retryable` originals. Stored and verified bytes are reused on retries.

A normalized manifest has `version: 1`, `source: "grok-bookmarked"`, an `archiveId` that stays stable across export retries, and `entries` keyed by unique `sourceId`. Link entries include `kind: "link"`, `url`, optional `title`, `capturedAt`, and arrays of `notes`, `analysis`, and `media`. Notes have stable `id` and `text`. Analysis has `text` and optional `createdAt` and `coverage`. Media references include the relative `path`, `sha256`, `byteLength`, and `mediaType`. Topic entries use `kind: "topic"` and a `title`. Relation entries use `kind: "relation"`, `from`, and `to` source IDs, with optional `type`. Preserve unknown timestamps and source visibility as unknown when normalizing the archive.

Configure X with `UPTODO_X_CLIENT_ID`, an optional `UPTODO_X_CLIENT_SECRET` for confidential clients, and an exact registered `UPTODO_X_REDIRECT_URI`. Use a dedicated random 32-byte base64url `UPTODO_X_CREDENTIAL_KEY` and keep it out of the browser build. Set `UPTODO_X_PRICE_VERSION`, `UPTODO_X_PRICE_VALID_UNTIL` as an ISO timestamp, and conservative per-request `UPTODO_X_IDENTITY_MAX_MICROS` and per-post `UPTODO_X_POST_MAX_MICROS` using the verified tariff for the configured app. One US dollar is one million micros. Expired pricing blocks paid requests until updated. Check the current rates against the app’s billing plan. [X API pricing](https://docs.x.com/x-api/getting-started/pricing)

```sh
pnpm --filter @uptodo/cloud exec tsx script/automation.ts x-begin WORKSPACE
pnpm --filter @uptodo/cloud exec tsx script/automation.ts x-finish WORKSPACE
pnpm --filter @uptodo/cloud exec tsx script/automation.ts x-backfill WORKSPACE
pnpm --filter @uptodo/cloud exec tsx script/automation.ts tick WORKSPACE
pnpm --filter @uptodo/cloud exec tsx script/automation.ts history WORKSPACE
pnpm --filter @uptodo/cloud exec tsx script/automation.ts spend WORKSPACE
```

Open the URL printed by `x-begin` and authorize the read-only connection. Pass the resulting full callback URL to `x-finish` through stdin, ending with Control-D. It contains a one-time code and should stay out of shell history. `x-backfill` advances up to ten pages each time and resumes from its saved cursor. `x-disconnect` discards the local credentials and leaves previously saved captures in the library. X also lets you revoke the app from your connected apps settings. [X PKCE and refresh tokens](https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code)

Schedule `tick` periodically under the same operator environment, for example every ten minutes. It coalesces missed runs, deduplicates scheduled dates and uses Asia/Kolkata time. Bookmark polling runs daily from 09:00, weekday maintenance from 10:00, and deeper reconciliation on Sundays from 11:00. Daily polling reads up to three pages. An incomplete scan leaves unseen bookmarks untouched. A completed deeper scan changes membership without removing the library item. Digests and suggestions recheck the active grant before returning resource titles.

The server applies one monthly spend limit across X and enrichment adapters that use the ledger. It counts successful X calls at their reserved upper bound until reconciliation. A request with an unknown outcome keeps its hold across month rollover. Local capture and other free operations require no spend reservation. [Spend limit and reservation logic](../cloud/src/automation/budget.ts)

Use `spend-attempts WORKSPACE` to find outstanding holds and current estimates. Run `settle WORKSPACE ATTEMPT_ID CHARGED_MICROS [PROVIDER_OPERATION_ID]` only with a provider usage receipt or confirmed reconciliation. Expired leases and timeouts provide no evidence that a request was free.
