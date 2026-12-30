# UpTodo server

Run the web app, API, remote MCP tools and background searches in your own Cloudflare or Vercel account. The native apps are distributed separately.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2Ffntune%2Fuptodo-self-host)
[![Deploy to Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Ffntune%2Fuptodo-self-host&stores=%5B%7B%22type%22%3A%22integration%22%2C%22integrationSlug%22%3A%22neon%22%2C%22productSlug%22%3A%22neon%22%2C%22protocol%22%3A%22storage%22%2C%22allowConnectExistingProduct%22%3Afalse%7D%2C%7B%22type%22%3A%22blob%22%2C%22access%22%3A%22private%22%7D%5D)

## Cloudflare with D1

1. Enable R2 and Queues in your Cloudflare account. Select **Deploy to Cloudflare**. Choose your Git account, a new repository and a new Worker.
2. Use the default build and deployment commands. Confirm a new D1 database, two separate private R2 buckets and a research queue. Never enable public access to either bucket.
3. Wait for deployment to finish. The installer creates the database tables and generates the keys. It opens `/health` on your Worker to start setup. If necessary, open that path yourself and check for `ok`.
4. Download `UPTODO-SETUP.txt` from the private R2 bucket that the Worker uses for `SETUP`.

## Vercel with Neon

1. Select **Deploy to Vercel**. Choose your personal Git account and a new repository. Use [Vercel Hobby](https://vercel.com/docs/plans/hobby) only for personal, noncommercial projects.
2. Choose a new Neon Free database and a new **private** Vercel Blob store. Keep the default database credentials so the build can create tables. Review the resources and confirm in Vercel.
3. Wait for the production deployment. It creates the tables and generates the keys. You do not need to enter any keys.
4. Download `UPTODO-SETUP.txt` from the private Blob store in your Vercel project.

## Create your account

Keep the setup file private. Anyone with it can create the first account.

- **Web only** — Open the link in the file. Check the server address. Choose **Generate a new workspace ID**. Enter your username and password. Select **Connect workspace**. Save your username, password and workspace ID.
- **Mac, iPhone or iPad** — Create the account on your first device. Open **Settings → Web & MCP access → Your own server**. Enter the server address and select **Create account**. Copy the separate key from the file into **Registration key**. To use the same workspace in a browser, open `/app` on the server. Sign in with the workspace ID from the device.

The link and key work once and expire after 24 hours. Before signup, open `/health` on your server to replace a missing or expired file. If setup stopped during file creation, wait one minute and try again. After signup, the server closes registration and deletes the setup file. Delete your downloaded copy. If the connection stopped after signup, sign in with your saved account details.

## Updates and PostgreSQL

For updates, keep the original database and capture key. On Vercel, keep the same project and private Blob store. On Cloudflare, keep the original buckets and queue. The Worker uses `DB` for D1, `MEDIA` for attachments, `SETUP` for initial registration and `RESEARCH` for queued searches.

Both buttons start with an empty database. They do not transfer existing data. For an existing PostgreSQL server, keep your settings and follow the [terminal instructions](docs/HOSTING.md#install-the-postgresql-server-from-a-terminal). On Cloudflare, use `wrangler.postgres.jsonc`. See [remote MCP](docs/REMOTE_MCP.md) for agent access.

UpTodo charges no self-hosting fee. Your providers can charge for usage.

## License

See [MIT](LICENSE), [Fntune workflow runtime](cloud/vendor/fntune/README.md) and [Rune Icons](icons/NOTICE).
