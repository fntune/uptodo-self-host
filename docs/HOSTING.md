# Host UpTodo on Cloudflare or Vercel

Mac, iPhone and iPad users can capture, search and plan before they sign in. When they connect, the app selects UpTodo Cloud by default. A user can choose **Your own server** on the same screen. Each server can read the items shared with it. The client keeps encrypted backup separate.

Self-hosting has no UpTodo license fee. Your hosting, database, storage and AI providers may charge you. Use [Vercel Hobby](https://vercel.com/docs/plans/hobby) only for personal, noncommercial use. Check [Vercel Queues usage](https://vercel.com/docs/queues/pricing) and [Cloudflare CPU limits](https://developers.cloudflare.com/workers/platform/limits/) before launch. Sign-in uses a memory-intensive password check. The local emulator cannot establish whether it fits your Cloudflare plan.

## Install from the Cloudflare dashboard

Select **Deploy to Cloudflare** in the [hosting guide](https://uptodo.ai/hosting) or the [public server template](https://github.com/fntune/uptodo-self-host). Enable R2 and Queues in your account. Choose a new repository, Worker, D1 database, queue and two private buckets. Keep both buckets private. Use the suggested commands. The deployment applies D1 migrations, sets the public Worker address and generates a capture key. Upgrades preserve that key. Only Cloudflare's schedule can run maintenance.

Open the private R2 bucket bound to `SETUP`. Download `UPTODO-SETUP.txt` to [create your account](#use-the-setup-file).

Keep the Worker name, account subdomain, D1 database, private media bucket and capture key together. Deploy the same repository again to apply later migrations. The D1 template supports one account and does not import existing PostgreSQL servers. It supports keyword and phrase search. Optional vector search, external import and spending jobs still require the PostgreSQL deployment. Check [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) before moving large notes. D1 limits a row to 2,000,000 bytes. Store files in R2.

## Install from the Vercel dashboard

Choose a database in the [hosting guide](https://uptodo.ai/hosting#vercel) or the [public server template](https://github.com/fntune/uptodo-self-host).

- **Deploy to Vercel** creates a Neon Free database by default. Keep the [standard credentials](https://neon.com/docs/guides/vercel-managed-integration) so the build can run migrations.
- **Use my PostgreSQL** requests a connection URL in Vercel. Prepare an empty PostgreSQL 17 or 18 database that Vercel can reach. Use a dedicated role with permission to create and update tables. Paste the URL into `DATABASE_URL` in Vercel. Include a username, password, host, database name and `sslmode=require` or stricter for an encrypted connection. Encode any special characters in the credentials. Keep the URL private.

1. Choose your personal Git account and a new private repository. Confirm the **private** Vercel Blob store. Use a new store for each installation.
2. Wait for deployment. UpTodo creates the tables and generates the keys. Neither option requires a terminal.
3. Download `UPTODO-SETUP.txt` from the private store and [create your first account](#use-the-setup-file).

Keep the repository private. Both setup paths can give preview builds and local development access to database settings. Check the environment scopes and storage connections in Vercel before inviting collaborators or building untrusted changes.

Only the production deployment initializes the server. The installer checks that the database is empty on first use and records the Vercel project ID. For updates, deploy the same project with the original database and store. The installer keeps the capture key in the database. If you already configured PostgreSQL manually, keep your settings and use the [terminal instructions](#install-the-postgresql-server-from-a-terminal).

Once a day, [Vercel Schedules](https://vercel.com/docs/schedules/handle-runs) sends a message to the private maintenance queue. The automatic installation needs no public maintenance endpoint or cron secret.

## Use the setup file

Keep the file private. For web use, open its link and create your account. For an Apple workspace, create the account on your first device with the registration key from the file. Both options use the same invitation. It works once and expires after 24 hours. Before registration, open `/health` on your server to replace a missing or expired file. If an upload stopped, wait one minute and open that path again. After registration, the server rejects reuse and removes the file. Delete your downloaded copy.

## Install the PostgreSQL server from a terminal

1. Extract the server source package. Open the directory that contains `pnpm-workspace.yaml`. Use Node.js 22.20 or later in the 22 series and pnpm 10.17.
2. Create a PostgreSQL 17 or 18 database in your own account. Keep its [connection URL](https://neon.com/faqs/find-database-url-neon) private. Use a URL with a database name, username, password and `sslmode=require` or stricter. Use a pooled endpoint for application traffic when possible. Select the final HTTPS address of your server.
3. Run the two commands below. The second command checks the address and database URL format locally. It creates a private file named `secrets.json` under your home directory. Save a secure backup. The command makes no network requests.

```sh
pnpm install --frozen-lockfile
pnpm --filter @uptodo/cloud exec tsx script/hosting.ts
```

4. Check the database target. Back up any existing data. Run the migration command printed by the setup tool. This creates or updates the tables. Keep the original capture key on upgrades. Changing it changes how the server recognizes previously saved sources.
5. Follow the printed instructions for one provider. You can also open [the setup guide](../web/public/hosting.html). It describes optional private file storage and the account steps.

| Provider | What to configure |
| --- | --- |
| Cloudflare | The file `wrangler.postgres.jsonc` describes the Worker, static files, queue and schedule. Create the [queue](https://developers.cloudflare.com/queues/get-started/) named in the printed command. Use the printed commands to build and deploy the Worker with its private settings. Attach your HTTPS address. Create the private bucket named in the configuration. The Worker uses it directly through the `MEDIA` binding. The built-in uploader needs no separate R2 credentials. |
| Vercel | Import your copy at the repository root. Set each private value as a production environment variable. The file `vercel.json` configures the API, [queue consumer](https://vercel.com/docs/queues/quickstart) and [daily schedule](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing). Use a private Blob store for attachments. |

Keep production credentials out of preview environments. Do not use the UpTodo production account for self-hosting. To test the build before deployment, run these commands.

```sh
pnpm build
pnpm --filter @uptodo/cloud build:worker
pnpm --filter @uptodo/cloud check:worker
```

The last command builds a Cloudflare package without deploying it. The public site serves the setup guide at `/hosting`. Self-hosting needs no Fntune credentials.

## Test a Cloudflare deployment

Use a separate database, Worker, queue and set of keys. This is a staging environment. The configuration in `wrangler.postgres.jsonc` reserves `uptodo-staging.<your-subdomain>.workers.dev` for this test. It disables scheduled maintenance and preview URLs. The Worker requires an invitation and binds the separate private bucket `uptodo-media-check`. It rejects extra browser origins, external media providers and external AI providers.

1. Create an empty PostgreSQL database. Run the setup tool with Cloudflare and the exact HTTPS test address. Use only the new database URL. The tool prints commands for the test queue, `uptodo-research-staging`, and selects the test Worker with `--env staging`. Keep the normal deployment and its keys separate.
2. Run the printed migration and deployment commands. For a Neon database, you can add `--var DATABASE_DRIVER:neon` to each Wrangler deployment command. This sends individual queries over HTTP. Transactions that need several dependent queries still use a PostgreSQL connection. Check the queue name in the deployment output. Verify that `/api/capabilities` requires a registration key.
3. Set `SETTINGS` to the absolute path of the test settings file. Run the following command from the repository root. It reads private values from the file without putting them in the command arguments.

```sh
pnpm --filter @uptodo/cloud exec tsx script/smoke.ts --settings "$SETTINGS" --staging
pnpm --filter @uptodo/cloud exec tsx script/smoke-media.ts --settings "$SETTINGS"
```

The test creates a temporary account. It checks that registration needs an invitation and that the browser can sign in. It writes a note through the agent interface and adds 92 synthetic records in the same workspace. A background search must return all 93 records once, in pages of 50 and 43. The test waits 45 seconds for a pending remote job, or 5 seconds on a local server. It then revokes the connection and checks that the next request fails with HTTP 401. It removes the test records in one database transaction, including when a check fails.

The second command tests attachments through the deployed API. It creates two sources and compares the uploaded and downloaded bytes. The Worker rejects each upload token after one use. The test deletes one source, waits for its upload permission to expire and runs maintenance. It verifies that the other source is intact, then removes the test data. Use an isolated database because maintenance applies to the whole server.

## Customize the deployment buttons

All deployment buttons use the public server template. To change their source, set `UPTODO_CLOUDFLARE_TEMPLATE_URL` to the public GitHub or GitLab repository URL before building the site. An empty value hides all deployment buttons. Both [Vercel buttons](https://vercel.com/docs/deploy-button/source) request a private Blob store. Only the default requests Neon. The other button passes the [environment variable name](https://vercel.com/docs/deploy-button/environment-variables) to Vercel. Never put a database URL or credentials in the button link. The [Cloudflare installer](https://developers.cloudflare.com/workers/platform/deploy-buttons/) uses the D1 bindings and the commands in the public repository. Do not add local environment examples to the root of that template. They add manual fields to the installer.

The server stores request counts in PostgreSQL so that all instances apply the same limits. This is distributed rate limiting. Each sign-in and authorization route permits 20 requests per minute per client address. Registration also permits 20 per hour. Authorization permits 100 per 15 minutes. Token exchange and revocation each permit 50 per 15 minutes. Only the Worker uses the client address that Cloudflare provides.

## Check access

Open `/health` and check for status `ok`. Open `/api/capabilities` and check that account access and background searches are enabled. Create a test account before adding private material.

- **Apple users** should create the account on the first device in **Settings → Web & MCP access → Your own server**. Paste the registration key from your private file. Use the workspace ID shown after sign-in to open the same library at `/app`. Restore the original recovery code on another Apple device before signing in. Keep the code out of the browser.
- **Web-only users** can choose **Data & connections → Your own server → Create account**. Generate a new workspace ID and save it. This ID cannot restore an Apple workspace.
- **Agent clients** connect to `/mcp`. Approve one project or the shared workspace. Test with a shared note and a private note. Check that the agent can fetch only the shared note. Then revoke access and check that the next request fails. See [Remote access](REMOTE_MCP.md).

## What runs on each host

Both providers run the API and background searches. PostgreSQL stores the query, permission reference, progress and matching record IDs. The queue receives only job and delivery IDs. The Fntune job runner checks authority before it reads and before it saves. UpTodo controls the search, access rules, data and database transactions. No hosted Fntune service is required.

A search saves up to 50 matches per step. It has three attempts per step. After an interruption another worker can take over after two minutes. This is a lease. The daily schedule targets 07:30 IST. It recovers up to 50 overdue jobs, removes expired jobs and checks up to five pending media records. The provider determines actual delivery time. Results expire after seven days. Removing a connection also removes its jobs. The server checks each source again when the agent reads the results.

The base installation searches supplied text and any evidence already in the database. Fetching articles, extracting documents, transcribing media and building a semantic index require a [separate enrichment process](SELF_HOSTING.md#enrichment-worker-and-attachments). Run it in a cloud environment with the required tools if you need those features. Use the same model settings on the server and worker. Server AI processing stays off until the workspace owner approves the displayed providers. A change to that list requires new consent. The monthly limit of USD 50 per workspace applies to metered operations in the shared spending ledger. It does not cap hosting or storage bills.

### Move an existing owner workspace

The schema reserves each existing library. Signing up with its workspace ID cannot grant access to it. Only an operator with direct database access can assign the library to an individual account. There is no public transfer endpoint.

1. Rehearse on a separate database. Before a live move, stop writes, back up the database and confirm that the backup restores. Keep the original owner settings and capture key.
2. In the destination database, have the verified owner create an account with a new, empty workspace. Confirm the account identity with the owner. Use the original library ID for `WORKSPACE`. Read its current membership ID from `cloud_memberships`, the table that assigns workspaces to accounts. The account and revocation fields must both be empty. Read the destination account ID and username from `cloud_accounts`, the account table. Set `DATABASE_URL` to the destination database privately.
3. Run this check from the repository root. It confirms the IDs and username without changing records. A matching username alone cannot establish ownership.

```sh
pnpm --filter @uptodo/cloud exec tsx script/transfer-owner.ts \
  --workspace "$WORKSPACE" --membership "$MEMBERSHIP" \
  --account "$ACCOUNT" --username "$USERNAME"
```

4. Confirm the source and destination. Run the same command with `--apply` to change the assignment. This ends old device and browser sessions and removes agent connections and their research jobs. It retains items, revisions and sharing records. The server records the transfer in its audit history. If any write fails, PostgreSQL cancels all changes in that transaction. This is a rollback.
5. Enable account mode on the destination. Sign in with the new credentials and the **original** workspace ID. Verify a known item and confirm that an unrelated account cannot open it. Reconnect agents. If verification fails after the transaction commits, keep writes paused and restore the backup and previous server settings. Changing the sign-in mode alone does not restore ownership.

### Verify R2 from an external process

Use this optional check for a separate enrichment process that uses the S3 API. For the native Worker, use the staging media check above. Use a separate private bucket named `uptodo-media-check`. Confirm public access is disabled. Give the check credentials for that bucket only. Keep the credentials outside the repository. The command reads these four environment variables.

| Variable | Value |
| --- | --- |
| `UPTODO_R2_TEST_BUCKET` | `uptodo-media-check` |
| `UPTODO_R2_TEST_ENDPOINT` | The account's HTTPS R2 endpoint without a trailing slash |
| `UPTODO_R2_TEST_ACCESS_KEY_ID` | The test bucket access key ID |
| `UPTODO_R2_TEST_SECRET_ACCESS_KEY` | The matching private key |

Run `pnpm --filter @uptodo/cloud exec tsx script/check-media.ts`. It uploads two synthetic files to random paths, reads them back and checks both hashes. It waits for the one-minute upload links to expire. It then removes one file and verifies that the other still matches. It removes the remaining test file and verifies that neither file can be read. The check does not use the application's bucket settings.
