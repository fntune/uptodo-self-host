# UpTodo server

Run the UpTodo web workspace, API, remote MCP tools and background searches in your own account. This repository contains the server and its browser client. The native apps are distributed separately.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https%3A%2F%2Fgithub.com%2Ffntune%2Fuptodo-self-host)

## Before you deploy

1. Enable R2 and Queues in your Cloudflare account. Choose a new Worker name. Use a separate private bucket and queue for each installation.
2. Create an empty PostgreSQL 17 or 18 database. Run [schema.sql](schema.sql) in the database provider's SQL editor. Use a TLS connection URL with a username, password and database name.
3. Choose the exact public address, for example `https://uptodo-self-host.example.workers.dev`. Use your own Worker name and Workers subdomain. Omit the trailing slash.
4. Generate three separate private keys. Run the command below three times. Save the results in a password manager. Give one key to each of the last three fields in the table.

```sh
node -p "require('node:crypto').randomBytes(32).toString('base64url')"
```

## Deploy

Open **Deploy to Cloudflare**. Select your Git account and a new repository. Check the Worker address, bucket and queue. Use the detected build and deployment commands. Enter these values as **Worker secrets**. Keep them out of Git and build logs.

| Secret | Value |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection URL with `sslmode=require` or stricter |
| `UPTODO_ORIGIN` | Exact public HTTPS address |
| `UPTODO_REGISTRATION_KEY` | Invitation key for signup |
| `UPTODO_CAPTURE_V2_KEY` | Stable key for recognizing saved sources. Keep the original for upgrades |
| `CRON_SECRET` | Private key for maintenance |

Wait for the build to finish. Attach your domain if you specified a custom address. Open `/health` and check for `ok`. Confirm that `/api/capabilities` reports required registration keys, research and attachments. Check that the private R2 bucket, queue consumer and daily schedule are present.

Open `/app` and choose **On this browser → Your own server → Create account**. Use your registration key. To share a workspace with an Apple device, create the account there first and use the same workspace ID on the web.

See the [hosting guide](docs/HOSTING.md) for installation from a terminal, Vercel, tests and upgrades. See [remote MCP](docs/REMOTE_MCP.md) for agent access. UpTodo charges no self-hosting fee. Your providers can charge for usage.

## License

See [MIT](LICENSE), [Fntune workflow runtime](cloud/vendor/fntune/README.md) and [Rune Icons](icons/NOTICE).
