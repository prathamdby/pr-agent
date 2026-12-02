# Local stack

Use this when you are changing the code or proving a webhook on a laptop. The production install is [README.md](../README.md#installation). The commands, the tunnel, and the laptop URLs are in [Local development](../README.md#local-development). Edge cases are in [Operations](operations.md#local-development-edge-cases).

Both processes need `DATABASE_URL`. Maintainer-local Compose publishes Postgres on `127.0.0.1:5432` and rewrites the app containers onto the compose network. The URL in `.env.example`, `postgres://pr_agent:pr_agent@localhost:5432/pr_agent`, is for a process you run on the host, including `npm run test:integration`. Production Compose does not publish that port.

The web process owns `POST /webhooks` and exposes intake health and readiness probes. The worker owns queue consumers and agent execution, with separate readiness for consumer and Postgres health. Web-only runs accept work but do not publish reviews.

Start the dev file, not the production file, when you want Caddy and the tunnel:

```bash
docker compose -f docker-compose.dev.yml up -d --build
node dev/print-public-webhook-url.cjs
```

Paste the printed `https://<id>.trycloudflare.com/webhooks` URL on the GitHub App. The hostname changes when `cloudflared` is recreated. GitHub will not trust the Caddy certificate on `web.localhost`.

## Test data and external systems

Use a test GitHub App installation and a disposable pull request repository. Use a dedicated local Postgres database. Do not reuse an operator database, and do not delete a shared schema.

Keep provider calls on the test pull request, and use the smallest model operation that proves the change. Read a real repository fixture when it improves the check. Do not copy secrets out of it, and do not change the source checkout.
