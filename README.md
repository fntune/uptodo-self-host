# UpTodo server

Run the web app, API, remote MCP tools and background searches in your own Cloudflare account. The native apps are distributed separately.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2Ffntune%2Fuptodo-self-host)

## Install a new server

1. Enable R2 and Queues in your Cloudflare account. Select **Deploy to Cloudflare**. Choose your Git account, a new repository and a new Worker.
2. Use the default build and deployment commands. Confirm a new D1 database, two separate private R2 buckets and a research queue. Never enable public access to either bucket.
3. Wait for deployment to finish. The installer creates the database tables and generates the keys. It opens `/health` on your Worker to start setup. If necessary, open that path yourself and check for `ok`.

## Create your account

In Cloudflare, check which R2 bucket the Worker uses for `SETUP`. Open that private bucket and download `UPTODO-SETUP.txt`. Keep this file private. Anyone with it can create the first account.

- **Web only** — Open the link in the file. Check the server address. Choose **Generate a new workspace ID**. Enter your username and password. Select **Connect workspace**. Save your username, password and workspace ID.
- **Mac, iPhone or iPad** — Create the account on your first device. Open **Settings → Web & MCP access → Your own server**. Enter the Worker address and select **Create account**. Copy the separate key from the file into **Registration key**. To use the same workspace in a browser, open `/app` on the Worker. Sign in with the workspace ID from the device.

The link and key work once and expire after 24 hours. Before signup, open `/health` to replace a missing or expired file. If setup stopped during file creation, wait one minute and try again. After signup, the Worker closes registration and deletes the setup file. Delete your downloaded copy. If the connection stopped after signup, sign in with your saved account details.

## Updates and PostgreSQL

Keep the original database, buckets, queue and capture key when you update this server. The Worker uses `DB` for D1, `MEDIA` for attachments, `SETUP` for initial registration and `RESEARCH` for queued searches.

Keep existing PostgreSQL installations on PostgreSQL. The button creates a new D1 installation and does not transfer your data. For a manual Cloudflare deployment with PostgreSQL, use `wrangler.postgres.jsonc`. Vercel also uses PostgreSQL. See the [hosting guide](docs/HOSTING.md) for terminal commands and [remote MCP](docs/REMOTE_MCP.md) for agent access.

UpTodo charges no self-hosting fee. Your providers can charge for usage.

## License

See [MIT](LICENSE), [Fntune workflow runtime](cloud/vendor/fntune/README.md) and [Rune Icons](icons/NOTICE).
