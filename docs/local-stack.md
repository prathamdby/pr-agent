# Local stack

Use this when you are changing the code or proving a webhook on a laptop. The production install is [README.md](../README.md#installation). The commands, the tunnel, and the laptop URLs are in [Local development](../README.md#local-development). Edge cases are in [Operations](operations.md#local-development-edge-cases).

Both processes need `DATABASE_URL`. Use the `.env.example` host URL, `postgres://pr_agent:pr_agent@localhost:5432/pr_agent`, for a process you run on the host, including `npm run test:integration`. Maintainer-local Compose publishes that port; production Compose does not. Keep one production Compose file and one maintainer-local Compose file. Do not add a second production or panel compose file or runtime.

Start the dev file, not the production file, when you want Caddy and the tunnel:

```bash
docker compose -f docker-compose.dev.yml up -d --build
node dev/print-public-webhook-url.cjs
```

Paste the printed `https://<id>.trycloudflare.com/webhooks` URL on the GitHub App. The hostname changes when `cloudflared` is recreated. GitHub will not trust the Caddy certificate on `web.localhost`.

## Replay webhooks without a tunnel

Sign and replay built-in GitHub webhook fixtures (`ping`, `pull_request`, `slash-review`, `slash-ask`, `slash-describe`, `slash-triage`, `check_run`) or a captured JSON file directly against a local server:

```bash
npm run replay:webhook -- --probe --scenario pull_request --json
npm run replay:webhook -- --scenario slash-review --delivery dedupe-1 --secret "$WEBHOOK_SECRET"
npm run replay:webhook -- --scenario ping --bad-signature --json
```

Pass `--list` to inspect built-in scenarios, `--comment-id <id>` to reuse a comment id, or `--payload <file.json> --event <github_event>` to replay a captured delivery. By default the CLI targets `http://127.0.0.1:7224` (matching `docker-compose.dev.yml`). For signing, an explicit `--secret` wins; otherwise the CLI reads `--env-file`, `PR_AGENT_ENV_FILE`, `dev/mock.env` on loopback targets, and finally `WEBHOOK_SECRET` or `.env` without printing the secret.

## Test data and external systems

Use a test GitHub App installation and a disposable pull request repository. Use a dedicated local Postgres database. Do not reuse an operator database, and do not delete a shared schema.

Keep provider calls on the test pull request, and use the smallest model operation that proves the change. Read a real repository fixture when it improves the check. Do not copy secrets out of it, and do not change the source checkout.
