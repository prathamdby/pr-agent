<div align="center">

<img src="assets/pr-agent-banner.webp" alt="PR Agent. Review pull requests on machines you own." width="100%">

<p>
  <a href="https://deepwiki.com/prathamdby/pr-agent"><img src="assets/badges/deepwiki.png" alt="Ask DeepWiki" height="48"></a>
  <a href="https://opencode.ai/go?ref=AHE1W13AS7"><img src="assets/badges/opencode.png" alt="OpenCode Go" height="48"></a>
  <br>
  <a href="LICENSE"><img src="assets/badges/license.png" alt="MIT license" height="48"></a>
  <a href="#documentation"><img src="assets/badges/docs.png" alt="Documentation" height="48"></a>
  <a href="#installation"><img src="assets/badges/node.png" alt="Node 24.22.1 LTS" height="48"></a>
</p>

</div>

A pull request is opened on your project. PR Agent reads the change and comments next to the lines it flags.

You can have it write the description, answer a question in the thread, dismiss a finding, or look again after you push.

PR Agent is free to install. You pay to run it and use your chosen model, not for a seat per teammate. You pick who reads the code.

This repository (`prathamdby/pr-agent`) is separate from the community-maintained [The-PR-Agent/pr-agent](https://github.com/The-PR-Agent/pr-agent) project (formerly CodiumAI/Qodo) and the PyPI `pr-agent` package. Clone this repository and run Docker Compose.

## Contents

- [Features](#features)
- [Installation](#installation)
- [Verification](#verification)
- [Examples](#examples)
- [Recommended hosts](#recommended-hosts)
- [Pratham's way of hosting](#prathams-way-of-hosting)
- [Local development](#local-development)
- [Data privacy](#data-privacy)
- [Documentation](#documentation)

## Features

| Feature             | When it runs                                                                                                                                                                          | Command                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| Orchestrated review | PR opens in `auto`; trusted opens or maintainer approval for forks in `approval`. `FEATURE_REVIEW_CADENCE=every_push` also reviews each later admitted push                           | `/review` on open PRs           |
| PR description      | PR `opened` for trusted authors when `FEATURE_DESCRIBE=auto`                                                                                                                          | `/describe`                     |
| Verification        | PR `synchronize` for trusted authors, a non-self reply on an inline review thread (human or bot), or `pull_request_review_thread` resolve/unresolve, when `FEATURE_VERIFICATION=auto` | `/verify`                       |
| Ask                 | On demand when `FEATURE_ASK=manual`                                                                                                                                                   | `/ask …` or mention the App bot |
| Dismiss finding     | On demand (authorized maintainers only)                                                                                                                                               | `/dismiss <finding_id>`         |
| Cancel review       | On demand                                                                                                                                                                             | `/cancel`                       |
| Restart review      | On demand (cancels the active run, latest commit)                                                                                                                                     | `/review force`                 |
| Help                | On demand                                                                                                                                                                             | `/help`                         |

Defaults match [`.env.example`](.env.example) and [docs/features.md](docs/features.md). `FEATURE_REVIEW` accepts `manual`, `auto`, or `approval`. `off` crashes startup. `FEATURE_ASK` accepts only `off` or `manual`. `auto` aborts startup. `FEATURE_REVIEW_CADENCE` accepts `once` or `every_push`. `every_push` together with `FEATURE_REVIEW=manual` crashes startup.

If a PR description uses all its workspace reads, the next model request offers only the tool that submits the description. This applies both on open and to `/describe`.

If PR Agent finishes without writing a description, it tries to leave a comment on the pull request. An automatic run stays quiet if the PR already has an agent description. A retry does not report failure if that run already published or might have published.

With no open findings, verification skips the agent. It checks the live head first. An older-head run completes degraded instead of clean and leaves any existing verification failure signal in place.

<details>
<summary>Review rules and slash matching</summary>

A review posts one `## PR Agent Review` summary. Up to four specialists read the change: correctness, security, quality, and tests. Correctness always runs; the brief can skip another lens when the change gives it nothing to check, and the summary names it. They stay separate. A finding is posted only when it names the defect, what triggers it, the impact, and a bounded fix.

Slash commands are case-sensitive. The command must be the first non-empty line of a new comment. Mutating commands and fork approvals require live GitHub collaborator permission (`write`, `maintain`, or `admin`) in addition to `SLASH_ALLOWED_ASSOCIATIONS` (default `OWNER,MEMBER,COLLABORATOR`). Dismissing a finding requires an explicit `/dismiss <finding_id>` from an authorized maintainer. A mention matches the App bot login, not the word `@bot`.

`/review force` cancels the active review and starts a fresh one on the latest commit. `/cancel` stops new review output once the worker sees the cancellation. A request already in flight still finishes. After a close or a merge, `/review` asks you to reopen a closed pull request and refuses a merged one.

Asking the same comment twice does not post twice. Post a new comment to ask again. Set `FEATURE_DESCRIBE=off`, `FEATURE_ASK=off`, and the matching switch when you want that feature to stop calling the model.

The checks, the races, and recovery are in [docs/features.md](docs/features.md) and [docs/operations.md](docs/operations.md).

</details>

## Installation

You need Docker Engine with Compose v2, a GitHub account that can create a GitHub App, one AI provider key, and a host GitHub can reach over HTTPS. A laptop can use a tunnel client instead of public TLS.

Create the GitHub App and paste a real private key before you start Compose. The example key in `.env.example` is not a real key. Both app containers exit if you start them without a generated App key.

### 1. Register the GitHub App

1. Open [Register a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app).
2. Set **Homepage URL** to this repository (`https://github.com/prathamdby/pr-agent`) or your public site. The form requires it. The App does not use it at runtime.
3. Leave **Identifying and authorizing users** off. Do not set a callback URL. This App does not use user login.
4. Set **Webhook URL** to `https://<your-host>/webhooks` once you have HTTPS, or a tunnel URL that forwards to `/webhooks`. You can save the App first and add the URL after the host is up.
5. Set **Webhook secret** now. Copy the same value into `WEBHOOK_SECRET` later.
6. Subscribe to `pull_request`, `issue_comment`, `pull_request_review_comment`, `pull_request_review`, `workflow_run`, `check_suite`, `check_run`, and `status`. Default `FEATURE_REVIEW=approval` ingests maintainer Approve only from `pull_request_review` `submitted`. A `pull_request` workflow starting on an awaiting fork's head is also an approval signal, except a fork author associated as `CONTRIBUTOR`, `NONE`, `FIRST_TIME_CONTRIBUTOR`, or `FIRST_TIMER`.
7. Set repository permissions (table below). Create the App, generate a **private key**, and copy the **App ID**.
8. Install the App on the orgs or repos you want reviewed. Creating the App is not enough. If you pick **Only select repositories**, include the test repo.

| Permission      | Access       | Why                                                                                 |
| --------------- | ------------ | ----------------------------------------------------------------------------------- |
| Issues          | Read & write | PR conversation comments and reactions                                              |
| Pull requests   | Read & write | Reviews, inline threads, PR body for `/describe`                                    |
| Contents        | Read         | Read code (default read-only). Add write only to resolve or reopen finding threads. |
| Metadata        | Read         | Required by GitHub for apps                                                         |
| Checks          | Read & write | Review check run + CI summary inputs                                                |
| Actions         | Read         | Required to subscribe to `workflow_run`. Condensed job logs when CI fails.          |
| Commit statuses | Read         | Legacy `status` events and CI facts. Add write if `FEATURE_COMMIT_STATUS=true`.     |

Before a new review, the App checks its grants on that repository. Missing code or pull request reads, or missing permission to publish the review, stops the run before it reads the checkout or calls the model. Checks, commit statuses, labels, and reactions are optional. Missing access turns only those off and adds one notice. GitHub will not send `workflow_run` without Actions: Read. Skipping that grant drops workflow-start admission and the CI refresh when Actions finish. Conversation comments and labels accept either Issues or Pull requests at the required level. Reviews do not need Contents write. GitHub does require it before an App can resolve or reopen a finding thread. After you add it, accept the updated permissions on each installation.

A timeout or a rate limit is reported as an unavailable access check, not a missing permission. An already-published review can finish from saved receipts. A CI row refresh skips the GitHub comment write when the visible row and action line stay the same and only the hidden projection revision changes. What the review comment says about CI is in [docs/operations.md](docs/operations.md#the-review-comment).

### 2. Create the environment file

```bash
git clone https://github.com/prathamdby/pr-agent.git
cd pr-agent
cp .env.example .env
```

```bash
GITHUB_APP_ID=...
GITHUB_APP_PRIVATE_KEY="-----BEGIN RSA PRIVATE KEY-----\n...\n-----END RSA PRIVATE KEY-----"
WEBHOOK_SECRET=replace-with-a-strong-secret
PI_PROVIDER=openai
PI_MODEL=gpt-4o-mini
OPENAI_API_KEY=sk-...
```

Paste the GitHub App private key as one line with `\n` for newlines, or as base64-encoded PEM. A literal multi-line PEM block is the form most likely to break Compose `env_file`. A placeholder or truncated PEM stops both app containers. Set the provider key before you expect a review to post. An empty `OPENAI_API_KEY` still boots. If a provider rejects requests for billing, credit limits, or invalid credentials, runs fail fast without retry loops and post an operator notice on the pull request; see [docs/agent-work-ops.md](docs/agent-work-ops.md).

<details>
<summary>Environment notes</summary>

- `WEBHOOK_SECRET` must match the secret you set on the GitHub App.
- Compose overrides `ROLE` and `DATABASE_URL` for each service. Web and worker use hostname `postgres` on the compose network. The `DATABASE_URL` in `.env.example` (`localhost:5432`) is for host integration tests and optional host processes. [Local development](#local-development) publishes that port from `docker-compose.dev.yml`. Production Compose does not.
- Default HTTP port is `7224` (Compose and `.env.example`). Maintainer-local Compose also publishes worker `7225`. Bare `node --env-file-if-exists=.env src/index.ts` without `PORT` falls back to `3000`.
- `.env.example` sets `LOG_PRETTY=true` for a laptop. On a public host, set `LOG_PRETTY=false` or drop the line so production defaults apply. Change the default Postgres password if the host is reachable.
- On shutdown the worker stops taking jobs, waits briefly for in-flight work to record its outcome, and exits. Work that outlives that window is recovered by a later worker. Details: [docs/operations.md](docs/operations.md).
- The worker holds one PR actor lease per pull request and work type. A blocked delivery retries through a 15-second watchdog hop until the lease frees. A successful lease release wakes the oldest queued never-attempted waiter that has a pending watchdog hop and no pending retry delivery immediately, while the watchdog hop stays as a crash backstop. Details: [docs/agent-work-ops.md](docs/agent-work-ops.md).
- Security boundaries: `STRICT_ROLE_SECRETS=true` fails startup if a process sees secrets owned by the other role (`false` scrubs unused role secrets at boot). `GIT_SANDBOX_MODE` (`auto`, `strict`, or `off`) controls OS-level sandboxing for local git subprocesses. `POSTHOG_CAPTURE_AI_CONTENT` defaults to `false` so PostHog AI traces stay metadata-only unless you opt in.
- Full env catalog: [docs/configuration.md](docs/configuration.md). Feature switches: [docs/features.md](docs/features.md).

</details>

### 3. Start the stack

```bash
docker compose build
docker compose up -d
```

| Service           | Role          | What it does                                                                                     |
| ----------------- | ------------- | ------------------------------------------------------------------------------------------------ |
| `postgres`        | database      | Durable webhook dedupe, duplicate metadata, work items, pg-boss jobs. Not published to the host. |
| `pr-agent-web`    | `ROLE=web`    | `POST /webhooks`, `GET /health`, `GET /ready` on port `7224`                                     |
| `pr-agent-worker` | `ROLE=worker` | Consumes ack, review, ask, description, verification, CI-projection, and retention queues        |

`postgres`, `pr-agent-web`, and `pr-agent-worker` use `restart: unless-stopped`. A host reboot starts containers that were running, and `docker compose stop` keeps a service down across that reboot. A `postgres` container created before this policy stays down until you run `docker compose up -d` again. That recreate keeps the data volume. Do not run `docker compose down -v`.

Postgres is `postgres:18.7-alpine`. The data volume mounts at `/var/lib/postgresql`. A database created by Postgres 16 does not open on this image. Dump it with the old image and restore it into a new volume.

Migrations and index reconciliation finish when each process opens its Postgres pool, before normal HTTP or worker readiness.

Weekly releases also publish `linux/amd64` and `linux/arm64` images to GitHub Container Registry at `ghcr.io/prathamdby/pr-agent`:

- Pin an exact version tag such as `vX.Y.Z` or a digest such as `@sha256:...` in production.
- `X.Y` tracks the latest release in that minor line. `latest` tracks the latest stable release.
- Source-based `docker compose build` stays the default. See [prebuilt release images](docs/operations.md#prebuilt-release-images) and [upgrades and rollback](docs/operations.md#upgrades-and-rollback) for the Compose override and upgrade steps.

<details>
<summary>Compose overrides and the production overlay</summary>

```bash
PR_AGENT_ENV_FILE=/abs/path/to/.env docker compose up -d
```

If host port `7224` is taken, map another host port and keep the container on `7224`:

```yaml
# under pr-agent-web in a compose override
ports:
  - "7227:7224"
```

Do not start [docker-compose.prod.yml](docker-compose.prod.yml) with the example `DATABASE_URL`. That overlay replaces the in-compose `postgres` hostname with `${DATABASE_URL}`. Inside the container, `localhost` is the app container, not the database. The overlay also requires `POSTGRES_DB`, `POSTGRES_USER`, and `POSTGRES_PASSWORD`. Details: [docs/operations.md](docs/operations.md).

If you change GitHub fields after the first start, recreate the app containers:

```bash
docker compose up -d --force-recreate pr-agent-web pr-agent-worker
```

</details>

### 4. Reach the webhook

GitHub must reach `POST /webhooks` on the web service over HTTPS. Localhost is the documented exception. Production Compose publishes HTTP `7224` only. Laptop Caddy and the Cloudflare quick tunnel are in [docker-compose.dev.yml](docker-compose.dev.yml). Production TLS is still operator-owned.

**Production.** Put TLS in front of `pr-agent-web` (Caddy, nginx, a load balancer, your PaaS). Forward to container port `7224`. A Caddy example lives in [docs/operations.md](docs/operations.md#tls-in-front-of-compose).

**Laptop.** Use [Local development](#local-development). That Compose file starts a Cloudflare quick tunnel to the web process. Print the public webhook URL and paste it on the GitHub App. Do not point the App at Caddy. A hostname with no running `cloudflared` service drops every delivery. GitHub can show 200 from the relay while this process sees nothing.

### 5. Set the model provider

LLM calls run on the **worker** only.

The worker stops a model request if a tool call's arguments exceed its size limit. It logs `tool_call_arguments_exceeded` and retries the turn if its retry budget remains. Before schema validation, a top-level tool argument whose schema declares an array or object is parsed from a JSON string when parsing yields that type. Malformed JSON and mismatched values are left unchanged for existing validation to handle. See [tool call limits](docs/configuration.md#tool-call-argument-limits).

| What                    | Env vars                                            | Used for                                                               |
| ----------------------- | --------------------------------------------------- | ---------------------------------------------------------------------- |
| General primary         | `PI_PROVIDER`, `PI_MODEL`                           | Specialists, ask, describe, verification, CI-summary authoring         |
| Orchestrator (optional) | `PI_ORCHESTRATOR_PROVIDER`, `PI_ORCHESTRATOR_MODEL` | Review orchestrator session; empty means inherit general primary       |
| Fallback (optional)     | `PI_FALLBACK_PROVIDER`, `PI_FALLBACK_MODEL`         | Second attempt onward via retry escalation; both must be set to enable |

```bash
PI_PROVIDER=openai
PI_MODEL=gpt-4o-mini
OPENAI_API_KEY=sk-...
```

```bash
docker compose up -d --force-recreate pr-agent-worker
```

<details>
<summary>Provider catalog and models.json</summary>

- Without a catalog, worker boot only checks that `PI_PROVIDER` is a built-in. An unknown `PI_MODEL` falls through to that provider's first model API type. The first session then throws `provider.model_not_found`. Web never validates the model ID. A present `models.json` does fail worker boot on a missing selection.
- pr-agent loads `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, and `GOOGLE_GENERATIVE_AI_API_KEY` in [`src/settings/config.ts`](src/settings/config.ts). If the Google alias is empty, pi-ai also reads `GEMINI_API_KEY` from the process environment. Other Pi providers use their usual env vars on the worker (for example `DEEPSEEK_API_KEY`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`). Provider catalog: [pi-ai](https://github.com/earendil-works/pi/tree/main/packages/ai).
- Optional custom catalog: copy [`models.json.example`](models.json.example), place `models.json` at the repo root before `docker build` (copied to `/app/models.json` when present), add a runtime mount on **both** web and worker (the committed compose file does not), or set `MODELS_JSON_PATH`. Details: [docs/operations.md](docs/operations.md).
- Custom provider fields, a minimal proxy example, and verification: [docs/configuration.md](docs/configuration.md#custom-model-providers).

</details>

## Verification

```bash
curl -sS http://127.0.0.1:7224/health   # ok
curl -sS http://127.0.0.1:7224/ready    # ready (web: Postgres up)
```

Then open a small PR on an **installed** repo. Comment `/help` as an owner, member, or collaborator (`SLASH_ALLOWED_ASSOCIATIONS`, default `OWNER,MEMBER,COLLABORATOR`).

| Expect                                      | Where                                      |
| ------------------------------------------- | ------------------------------------------ |
| Eyes reaction when a review is admitted     | PR or triggering comment                   |
| One notice and no eyes reaction             | A fork still waiting for approval          |
| `## PR Agent Review` progress comment       | PR conversation (auto review or `/review`) |
| Inline findings on the Files tab            | When the bot can anchor them               |
| Final summary replaces the progress comment | Same conversation comment                  |

Default `FEATURE_VERIFICATION=auto` spends tokens on pushes that still have open or unreceipted findings, on non-self replies in an inline review thread (human or bot), and on review-thread resolve/unresolve events (with a per-PR rate cap). Switch it to `manual` or `off` if that bill is too high. What the probes miss, and what a quiet pull request usually means, is below.

<details>
<summary>What the probes do not prove</summary>

Those probes do not prove GitHub can reach `/webhooks`, that the worker has a provider key, or that App permissions match what publish code calls. An empty `OPENAI_API_KEY` still boots.

Worker readiness (consumers registered + Postgres/pg-boss) is checked inside the Compose healthcheck on the worker container (`GET /ready`). The image `HEALTHCHECK` hits `/health`, which is process liveness only. Compose overrides the worker check. From the host you only published the web port by default.

A contributor or outside commenter gets webhook `200` and no reply. That looks like a dead worker.

If webhooks return 200 but the PR stays quiet, check the worker logs, the provider key, App install (not just App create), slash allowlist, and the queue runbook: [docs/agent-work-ops.md](docs/agent-work-ops.md). `docker compose logs -f pr-agent-worker`.

</details>

## Examples

<table>
  <tr>
    <td width="36%" valign="middle">
      <h3>Review on the pull request</h3>
      <p>Flags problems on the change and comments next to the lines. The summary stays in the conversation.</p>
    </td>
    <td width="64%">
      <img src="site/public/screenshots/review.example.webp" alt="PR Agent review summary on a pull request" width="100%" />
    </td>
  </tr>
  <tr>
    <td width="36%" valign="middle">
      <h3>Description in the PR body</h3>
      <p>Turns a blank pull request body into a readable summary. Bullets and optional visual sketches land on the PR when the diff proves them.</p>
    </td>
    <td width="64%">
      <img src="site/public/screenshots/describe.example.webp" alt="PR Agent description block in a pull request body" width="100%" />
    </td>
  </tr>
  <tr>
    <td width="36%" valign="middle">
      <h3>Ask in the thread</h3>
      <p>Answers a question about the change in the same conversation. You stay on GitHub.</p>
    </td>
    <td width="64%">
      <img src="site/public/screenshots/ask.example.webp" alt="PR Agent answer on a pull request" width="100%" />
    </td>
  </tr>
</table>

## Recommended hosts

Production hosting still ships one stack: Compose `postgres`, `pr-agent-web`, and `pr-agent-worker`. A panel or reverse proxy only terminates TLS and forwards to web. Do not add another production or panel compose file, publish Postgres, or expose the worker. Maintainer-local work uses [docker-compose.dev.yml](docker-compose.dev.yml).

Start the VPS at about 2 vCPU and 4 GB RAM. Web, worker, Postgres, and a panel will not fit well on 1 GB.

| VPS                                                    | Why pick it                                                                                         |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| [Hetzner Cloud](https://www.hetzner.com/cloud)         | Usually the cheapest 4 GB plan. NVMe, 20 TB traffic, sites in EU and the US.                        |
| [Hostinger VPS](https://www.hostinger.com/vps-hosting) | Simple checkout. Their Docker Manager can start a Compose file if you do not want a separate panel. |
| [DigitalOcean](https://www.digitalocean.com)           | Clear docs and a large marketplace. More regions. You pay more per GB of RAM.                       |

Hetzner is the default pick for this App. Hostinger is the default pick if you want a control panel from the VPS vendor. DigitalOcean is fine when you already have an account.

| Panel                            | What it gives you                                                                                                                          |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| [Dokploy](https://dokploy.com)   | Native Compose deploy. Built-in Traefik. Let's Encrypt. A domain you paste into the GitHub App.                                            |
| [Coolify](https://coolify.io)    | Same idea. Traefik by default. Caddy is an option. Set the domain on the web service.                                                      |
| Caddy, nginx, or a load balancer | Fine if you already run one. Point it at container port `7224`. Example: [docs/operations.md](docs/operations.md#tls-in-front-of-compose). |

[CapRover](https://caprover.com) can sit in front of HTTP, but its Compose import is a subset. Prefer Dokploy, Coolify, or a proxy you already know.

On the panel, route only `pr-agent-web`. The public URL is `https://<your-domain>/webhooks`. Leave Compose Postgres unpublished. Keep `DATABASE_URL` on hostname `postgres` inside the compose network. If the panel asks for an internal port, use `7224`.

## Pratham's way of hosting

[Pratham](https://github.com/prathamdby) runs this App on all of his repositories, with every feature left on.

He runs it on a VPS with [Dokploy](https://dokploy.com). Dokploy's Traefik publishes the web service on a domain and issues the certificate. That HTTPS URL is what he puts on the GitHub App (`https://<domain>/webhooks`). The worker stays private. Postgres stays on the compose network.

Primary provider is [OpenCode Go](https://opencode.ai/go?ref=AHE1W13AS7) ($10 AI subscription). Model is Meta Muse Spark 1.3 Contributor.

That is his operator setup. The install path above still uses this repo's Compose file and the Pi provider env vars (`PI_PROVIDER`, `PI_MODEL`, and the matching API key). This repo does not add a Dokploy file or a second runtime.

## Local development

Use this when you are changing the code. For production hosting, use [Installation](#installation).

```bash
docker compose -f docker-compose.dev.yml up -d --build
node dev/print-public-webhook-url.cjs
```

That one file starts Postgres, Caddy, web, worker, and a Cloudflare quick tunnel to the web process. [`dev/mock.env`](dev/mock.env) has a fake App ID and webhook secret. The boot script generates a throwaway PEM at process start. Those values are not a real App.

The print script writes the public webhook URL (`https://<id>.trycloudflare.com/webhooks`). Paste that on the GitHub App. The hostname changes when you recreate `cloudflared`. Update the App field after a restart.

| URL                               | Role                                          |
| --------------------------------- | --------------------------------------------- |
| printed trycloudflare `/webhooks` | GitHub App webhook (public HTTPS)             |
| printed trycloudflare `/health`   | Web liveness through the tunnel               |
| `https://web.localhost/health`    | Web liveness on the laptop                    |
| `https://web.localhost/ready`     | Web Postgres ping on the laptop               |
| `https://web.localhost/webhooks`  | Durable intake on the laptop (not for GitHub) |
| `https://worker.localhost/health` | Worker liveness                               |
| `https://worker.localhost/ready`  | Worker consumers plus Postgres                |

```bash
curl -k https://web.localhost/health
curl -k https://web.localhost/ready
curl -k https://worker.localhost/health
curl -k https://worker.localhost/ready
```

If `web.localhost` does not resolve, add `127.0.0.1 web.localhost worker.localhost` to `/etc/hosts`, or pass `--resolve web.localhost:443:127.0.0.1` to `curl`.

Caddy uses an internal certificate. GitHub will not trust it. The Compose `cloudflared` service is the public path. Do not add a host smee or `cloudflared` process unless that service cannot reach Cloudflare.

Published ports bind `127.0.0.1`. Binding `80` and `443` on all interfaces exposes the laptop on the LAN.

If you already run `docker compose up -d postgres` or a published `docker run` Postgres on `5432`, stop that container first so host port `5432` is free. This file uses its own `postgres-data-dev` volume. `docker compose -f docker-compose.dev.yml down` keeps that volume.

For live App deliveries, put real GitHub fields in `.env` and start with `PR_AGENT_ENV_FILE=.env docker compose -f docker-compose.dev.yml up -d --build`.

Do not start [docker-compose.yml](docker-compose.yml) at the same time. That file is the self-host path. It has no Caddy, no tunnel, and does not publish Postgres.

<details>
<summary>Tests, Node and npm, and the landing site</summary>

`docker-compose.dev.yml` publishes Postgres at `localhost:5432`. Integration tests use that URL. Unit tests do not need the database, Caddy, or the tunnel.

```bash
npm run test
DATABASE_URL=postgres://pr_agent:pr_agent@localhost:5432/pr_agent npm run test:integration
npm run check:code
```

Vitest does not load `.env` for you. Export `DATABASE_URL` in the shell for integration runs. Inventory-only suite that may skip DB cases and the Docker-dependent compose suite when those dependencies are absent: `npm run test:integration:inventory`.

For host development, use Node `^22.22.0 || >=24.11.0` with npm 11.19.1 or a newer npm 11 release, then run `npm ci`. CI checks Node 22.22.0 and the pinned Node 24.22.1 LTS release. Docker uses Node 24.22.1 LTS. `npm run dev` watches imported TypeScript and loads `.env` when present. Restart after environment or configuration changes. Give web and worker distinct `PORT` values.

One root `package-lock.json` covers the backend. Use `npm ci --workspaces=false` for backend build dependencies or `npm ci --omit=dev --workspaces=false` for backend production. `.npmrc` owns the seven-day release-age policy, disabled dependency lifecycle scripts, legacy peer resolution, and strict engines. The release-age exclusions are `@tanstack/redact`, `@interfere/landmines`, `spock-cli`, `tear-spock`, and `@anomaly/tear*`. The landing site is a standalone Bun package with its own `site/bun.lock`: install it with `bun ci --cwd site` (Bun `1.5.0`), then run `bun run --cwd site build` or `npm run site:dev`. The site uses Bun 1.5's built-in `check`, `lint`, `fmt`, and `test` commands with `site/oxlint.json` and `site/.oxfmtrc.json`. Its Vite/React/StyleX/TanStack stack and failing Brotli budgets are documented in [`site/DESIGN.md`](site/DESIGN.md) and [`site/AGENTS.md`](site/AGENTS.md).

More scripts and edge cases: [docs/operations.md](docs/operations.md#development).

The hosted site is <https://pr-agent-prathamdby.vercel.app>. The marketing site under `site/` is a standalone Bun package (`pr-agent-landing`). It is not required to run the bot. `SITE_ORIGIN` in [`site/lib/site.ts`](site/lib/site.ts) owns the origin; canonical links, social metadata, JSON-LD, `robots.txt`, `sitemap.xml`, and agent document links derive from it. Agents should read `/llms.txt` or `/agents.md`, query `GET /llms?query=` / `GET /llms/json?query=`, and can fetch the page as markdown from `/index.md` or by sending `Accept: text/markdown` to `/`. Every endpoint is described in `/openapi.json`. The site answers `HEAD` on its HTML and document routes and serves long-lived caches for hashed assets, fonts, screenshots, and brand icons.

</details>

## Data privacy

Agent sessions keep computation in memory. Retries start fresh sessions; saved
work and publication evidence still protect recovery. Unused encrypted session
snapshots and phase checkpoints are removed by migration 036.

Agent sessions keep computation in memory and reconcile GitHub writes from
publish records and operation intents. Postgres does not keep review briefs,
specialist reports, or session transcripts. Before GitHub delivery, `ask`,
`description`, `verification`, and `review` temporarily persist their validated,
secret-redacted publication payload in `work_output_artifacts` (migration 048,
bound to work item, head SHA, input fingerprint, and lease epoch, capped at
1 MiB) so transient pre-acceptance delivery failures resend without rerunning
the model. Rows are deleted after publication completes, and any leftover rows
cascade with `agent_work_items` retention. Workers do not read or write the
historical `review_run_artifacts` table from migration 037; work-item retention
still cascades leftover rows. Disabling scheduled retention leaves those rows.
When `POSTHOG_PROJECT_TOKEN` is set, AI traces send metadata only by default;
set `POSTHOG_CAPTURE_AI_CONTENT=true` to opt into credential-redacted prompts
and tool arguments. Leave `POSTHOG_PROJECT_TOKEN` empty and nothing is sent.

| Topic           | Rule                                                                                                                                                                                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Self-hosted     | Postgres, pg-boss, webhook bodies, and work-item state stay on your infrastructure. You own the GitHub App credentials.                                                                                                                                       |
| LLM providers   | Review text leaves your network only when the worker calls `PI_PROVIDER` / `PI_MODEL`. Read that provider's data policy.                                                                                                                                      |
| Outbound safety | Every GitHub comment and title passes through `EgressGateway`, stripping raw HTML, image beacons, HTML comments, live mentions, issue-closing keywords, and registered secrets. Questions aimed at bot internals can get a short refusal without an LLM call. |
| Retention       | Agent event rows older than 30 days are deleted with the other cleanup. Set `AGENT_EVENTS_RETENTION_SECONDS` to `0` to keep them.                                                                                                                             |

Repository searches share a bounded output budget. A truncated search is incomplete, not proof that code is absent. Sensitive-path gates still apply. See [workspace search diagnostics](docs/agent-work-ops.md#workspace-search-diagnostics).

Duplicate deliveries retain local metadata only: incoming delivery ID, body fingerprint, and dedupe guard reason, not another body copy. `WEBHOOK_EVENTS_RETENTION_SECONDS` deletes this evidence by its own arrival age (30 days by default). `RETENTION_ENABLED=false` leaves it unpurged. These patterns do not prove malicious intent. See [duplicate-delivery inspection](docs/agent-work-ops.md#duplicate-delivery-evidence).

<details>
<summary>Logging</summary>

Coalesced CI deliveries keep their identities on your retained projection job. Worker logs still name the original delivery. See [the queue runbook](docs/agent-work-ops.md#ci-projection-delivery-attribution) to trace an absorbed delivery.

If a replacement review owns the progress comment, late specialist ticks from the earlier run are skipped or rejected with an ownership warning.

Structured logs use [evlog](https://www.evlog.dev) on your hosts. A configured PostHog project also receives a copy. Every structured JSON event includes `service: "pr-agent"` and the packaged application `version` from the root `package.json`, without overwriting event-specific `version` fields such as migration filenames. Both web and worker also log `appVersion` on their `boot` event so the installed version stays visible in pretty logs. `LOG_REDACT` defaults to true and gates PII pattern redaction (emails, phone numbers, credit cards, non-loopback IPv4 addresses, and IBANs) across `evlog`, PostHog events, exceptions, and logs, and PostHog AI traces, while secret-shaped strings are always scrubbed. `agent_events` stays metadata-only via explicit field allowlisting and `sanitizeLogMessage` on reason text. AppError messages, contexts, raw values, causes, arrays, objects, and circular references are recursively sanitized at log and analytics boundaries; safe codes and identifiers remain available. See [the telemetry redaction policy](docs/operations.md#security).

</details>

<details>
<summary>PostHog</summary>

PR Agent can send work and webhook events, AI traces, and its own logs to [PostHog](https://posthog.com). Set `POSTHOG_PROJECT_TOKEN` in `.env`. Leave it empty and nothing is sent. Use `POSTHOG_HOST` only if your project is not on the default host.

A configured project also receives one AI trace per worker execution. By default (`POSTHOG_CAPTURE_AI_CONTENT=false`), traces send metadata only (model, tokens, latency, span names, and hashes). Set `POSTHOG_CAPTURE_AI_CONTENT=true` to include credential-redacted prompts, reasoning, and tool arguments and results (bounded, with cuts marked, plus last turns and partial findings on cancelled or failed sessions). Repository text can still be sensitive when content capture is enabled. Removing `POSTHOG_PROJECT_TOKEN` disables all PostHog traffic. Ordinary work and webhook events stay metadata. They do not include prompts or tool payloads. Work events can include how the pull request checkout was fetched, with Git exit codes but no Git output. Classified failures can include sanitized, bounded error messages. Raw error payloads are not sent.

The web and worker logs go to [PostHog Logs](https://posthog.com/docs/logs). PostHog receives the lines your hosts print, after the same redaction, with `processRole` set to `web` or `worker`. Those lines hold no prompts, but they can hold error messages, causes, and Git output that the events leave out. `LOG_LEVEL` sets what is printed and what is sent. PostHog bills logs by volume. If PostHog is slow or down, reviews continue and the lines stay on your hosts.

The work item is the session. The execution is the trace. Query `posthog.ai_events` for content. PostHog keeps that content for 30 days. Model, tokens, latency, and IDs remain after the content drop. AI events are billed. Set a billing limit. They do not update person profiles.

Env catalog: [docs/configuration.md](docs/configuration.md).

</details>

## Documentation

| Document                                             | What it covers                         |
| ---------------------------------------------------- | -------------------------------------- |
| [DeepWiki](https://deepwiki.com/prathamdby/pr-agent) | Ask questions against this repository  |
| [Features](docs/features.md)                         | `FEATURE_*` modes and slash commands   |
| [Configuration](docs/configuration.md)               | Env vars, defaults, and code constants |
| [Operations](docs/operations.md)                     | What the app does on a pull request    |
| [Topology](docs/topology.md)                         | Web, worker, and Postgres              |
| [Queue runbook](docs/agent-work-ops.md)              | Inspect and recover a stuck run        |
| [Development](docs/development.md)                   | Where to change the code               |
| [Formal verification](docs/formal-verification.md)   | Spock specs and the fuzz harness       |
| [Feature map](docs/feature-map.md)                   | Generated queue and executor map       |
| [Domain terms](CONTEXT.md)                           | Product vocabulary                     |
| [Changelog](CHANGELOG.md)                            | Generated release notes                |
| [Releasing](docs/releasing.md)                       | Weekly release workflow and recovery   |
| [Contributing](CONTRIBUTING.md)                      | Local setup, checks, and commit rules  |
| [Security policy](SECURITY.md)                       | Supported releases and private reports |
