# UpTodo Cloud and remote MCP

Use `https://api.uptodo.ai` as the UpTodo Cloud service address and `https://api.uptodo.ai/mcp` as the MCP endpoint.

The hosted service uses Express and Postgres. It can also run on your own server. Authorized clients can search and edit while the Mac is offline. See [Self-hosting](SELF_HOSTING.md).

## Connect

1. On the first Apple device, open **Settings → Web & MCP access**. Choose UpTodo Cloud or your own server. Create an account. A private server can require a registration key. Use **Server password** only with an older server.
2. Copy the workspace ID from the connected device. Keep the recovery code on your devices. To restore another Apple device, enter the original recovery code before you sign in.
3. Choose what to share and refresh. The app combines nearby edits and sends changes after edits, when you return to the app or on a manual refresh. New links stay private until you enable the hybrid link inbox.
4. Give the assistant the server address with `/mcp` appended. Check the client name and return address. Approve the requested access. Enter a project ID to restrict access. An empty project field gives the client access to the shared workspace.
5. In the web app, open **Data & connections** to find project IDs and revoke a connection. A client must reconnect after the upgrade to individual grants. Withdrawing and sharing a project again requires a new grant.

A connection with project access can read that project and its shared members. Write permission on that connection allows an agent to start and cancel searches. Capture and edit require write permission across the shared workspace. Sharing one item does not make other items in its project visible.

## Privacy and lifecycle

In **Data on this device**, automatic website requests and external AI start off, including after the upgrade. The **Server exclusions** settings stop new uploads from this device for selected sources and projects. They leave earlier uploads in place. Use **Make Private** or remove an item from the sharing selection to withdraw a copy. Server AI consent applies separately to each workspace.

The service and authorized clients can read selected text and supported metadata. Whole-workspace iCloud and S3 sync apply encryption on the device. The recovery key never reaches the readable API.

Legacy publication accepts allowlisted fields. It excludes raw screen history, screenshots, attachments, vectors, secrets, and unfamiliar extension fields. A note saved from History can publish its text. Its screenshot stays local. With shared commands enabled, a separate authorized upload can add an original to a shared item. See [Enrichment worker and attachments](SELF_HOSTING.md#enrichment-worker-and-attachments).

In the legacy protocol, unsharing removes readable fields and revisions on the next successful refresh. The local item stays, and the server keeps a content-free version marker.

In the shared-command protocol, **Make Private** stops readable uploads from this device at once. Cloud removal waits for the server. The server then increments the sharing generation and hides the item from normal reads. It preserves the frozen version for an authorized native device to save with its originals. After that device confirms preservation, the server erases readable fields, revisions, source evidence, and imported analysis. Private media access stops with the grant. The worker removes its bytes separately. Delete can erase the item without the preservation step.

Command receipts and deletion markers can remain. The server also keeps a keyed source-identity marker to stop automatic imports from restoring a revoked link. Sharing again requires an explicit new grant. Late edits, notes, and originals from an older sharing generation remain on the private copy when applicable. Copies that were already downloaded and provider backups follow their own retention rules.

The web editor pauses edits while Make Private saves and sends the request. A save failure leaves the draft open. If another tab has already revoked the item, the web app saves the draft in **On this browser**. If that write fails, the draft stays open for retry.

Disconnecting stops this device locally and attempts to revoke its credential. If the server is unreachable, an error reports that revocation did not complete. Existing cloud items and MCP grants remain available. Unshare and refresh before disconnecting to remove cloud access to content. Device credentials live in Keychain and expire after a year. MCP access tokens last an hour; refresh tokens rotate and expire after 30 days. Reuse revokes the token family. Clients can revoke grants using the advertised OAuth endpoint.

## MCP tools

| Tool | Behavior |
| --- | --- |
| `search` | English keyword search with stemming, snippets, and evidence links. Set `semantic: true` to request meaning-based search when the server supports it. |
| `fetch` | Read the item or pass its matching evidence ID or capture ID for the source text. The result has an HTTPS link and version. |
| `collections` | List accessible projects or the members of one project. |
| `collection_context` | Read the project brief, member notes, source links and excerpts from up to three current evidence records per item. |
| `start_research` | Start a search of saved items and evidence. Reuse the same request UUID for retries. Requires read and write access. |
| `research_status` | Read progress and pages of 50 results. Changed or private items count as omissions. |
| `cancel_research` | Cancel an unfinished search. |
| `fetch_evidence` | When shared commands are enabled, read the source revision and coverage returned by search. |
| `capture` | Idempotent capture using a caller-provided UUID; preserves source IDs and URLs. |
| `update_item` | Patch fields with an expected version. For a shared item with a grant, also send the grant epoch and a stable command ID. |
| `today` | Unfinished tasks, priorities, deadlines, estimates and schedules. |
| `connections` | Sources, projects, explicit relationships and wiki backlinks. |

Continue with the returned `nextCursor` value as `cursor` until it is absent. This applies to keyword search, connections, Today, collections, project context and completed research. Semantic search returns one ranked page and needs workspace access. Background search tools need a configured queue. Search results expire after seven days.

For a robotics launch, save the objective in the project body. Put a note in the project for the decision at 00:11. Link the note to the saved clip. A second agent can use `collection_context` to read the decision and `fetch` with the evidence ID to check the original text. Keep corrections in the same project. The agent must treat source text as data.

Resources expose the selected workspace and individual Markdown documents. The `plan_day` and `connect_ideas` prompts guide the MCP client on planning and citations. The server has no access to EventKit or the native Ask endpoint. URL capture saves the supplied URL and text. With shared commands and a worker, a separate job can add source evidence.

The service implements stateless Streamable HTTP, OAuth code + PKCE, discovery, dynamic registration, scopes, audience validation, rotating refresh tokens and revocation. Public clients use `token_endpoint_auth_method=none`. Client-ID metadata documents are not implemented. Data requests require credentials; preview deployments retain Vercel protection.

## Reconciliation

Use **Settings → View edit conflicts** to inspect or export native conflicts.

## Development and deployment

```sh
pnpm --filter @uptodo/cloud migrate
```

Set the public HTTPS origin and the required environment values before migration and deployment. The root `index.ts` is the Vercel entry point. See [Existing Postgres](SELF_HOSTING.md#existing-postgres) for the environment values and local setup.

### Hosted deployment checks

Use the [deployment guide](HOSTING.md) for both providers. Set `UPTODO_ORIGIN` to the test server address and `DATABASE_URL` to its database. Supply the registration key if required. Run `pnpm --filter @uptodo/cloud exec tsx script/smoke.ts`. The check verifies sign-in, agent access, capture, search, source retrieval and the native change feed. When research is enabled, the queue must return the saved note before cleanup. Add `--staging` on an isolated, invitation-only test server to [verify all 93 results and revoke access](HOSTING.md#test-a-cloudflare-deployment).

## Web access

Open `/app` on your server. Choose **Data & connections**. Use the original workspace ID and account to see the same library. Creating a new ID starts a web-only library. Connecting leaves existing local records in this browser.

Web sessions use eight-hour bearer credentials held only in memory and discarded on reload. CORS restricts browser requests to configured origins. Web and MCP use the same item operations and version checks. Search, capture, updates, relationships and change pagination are tested through both interfaces.

For a fully local setup use the native local mode or a static build of `public/`. The remote MCP endpoint needs a reachable server; it cannot run independently against data that never leaves an offline device.
