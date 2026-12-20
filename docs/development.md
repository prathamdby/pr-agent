# Development

This page is for someone changing the code. Install and first run stay in [README.md](../README.md). The laptop stack is [local-stack.md](local-stack.md). Rules that are not optional, including the site copy gate, are [Non-negotiables](../AGENTS.md#non-negotiables) and [Safety](../AGENTS.md#safety).

## How to change the code

Treat a question as read-only unless you were also asked to change the code. Keep the change to the outcome you were asked for. Do not commit, push, or open a pull request past an explicit stop.

Read the page in [AGENTS.md](../AGENTS.md) that matches the task, then trace the code path from the entry point to the durable write, the queue, the executor, and the external side effect. Do not infer that path from a filename.

One contract has one owner test at its strongest boundary. Do not copy a guard test into another suite. Do not write a unit test after the code. Prefer an end-to-end check, and leave an artifact you can run again. Do not add a new test file unless you were asked to. A request to implement or verify something is not that ask. When you isolate a system in a test, write down how it can fail before you write the code.

Assume a webhook, a queue delivery, a lease renewal, or a publish step can run twice or stop halfway. Make the second run safe at the boundary that owns it.

Parse and validate at the boundary, then trust the internal value. Prefer a narrow type. Do not add a wrapper that hides no policy. Do not add a source comment. Put the constraint in a name, a type, a guard, or a test rather than in prose.

If a repository rule conflicts with the task, say so and wait before you break it.

## Add a setting

`test/settingsInventory.test.ts` checks that env keys reach `.env.example`, `docs/configuration.md`, and `docs/features.md`. It does not check the code wiring:

| Change                       | Also update                                                        |
| ---------------------------- | ------------------------------------------------------------------ |
| New or changed feature       | `envKeys.ts`, `config.ts`, `index.ts`                              |
| New or renamed env var       | `envKeys.ts`, `config.ts`, `index.ts`                              |
| New or changed code constant | `constants.ts` (or `reviewConstants.ts`), rows in configuration.md |

Keep one copy of each default in `src/settings/config.ts`. A named constant with one production owner stays private to that module.

## New external service

Give a new external service a folder of its own (`src/<service>/`) and a seam of its own, shaped like `PrSurface`. Add one import-rule row so the service SDK loads only there. Read credentials through `src/settings/`. Do not add another `process.env` reader. Land a durable work type with its executor and publish record in the same PR, and let `docs/feature-map.md` absorb it (`npm run gen:feature-map`). Update the docs pointers in the same PR. The first bad pattern in the new folder becomes a guard row.

## Prompts

Prove a prompt change with `npm run dump-prompt` and an inspected diff of its output; `check:code` alone does not prove wording. Binding rule: [`.pr-agent/prompt-vs-constants.mdc`](../.pr-agent/prompt-vs-constants.mdc).

## Review rules

Author or refresh the `.pr-agent/*.mdc` rules with [`skills/authoring-pr-agent-rules`](../skills/authoring-pr-agent-rules/SKILL.md). Do not restate their bodies here.

## Landing site

The marketing site (`site/`, package `pr-agent-landing`) is a standalone Bun package, not an npm workspace, and is not required to run the bot. Read [`site/DESIGN.md`](../site/DESIGN.md) before changing its look, and [`site/AGENTS.md`](../site/AGENTS.md) for the agent rules. Install with `bun ci --cwd site` (Bun `1.5.0`) and run `bun run --cwd site build`, `bun run --cwd site test`, `npm run site:dev`, or `npm run check:site-design`. The site uses Vite 8 + Rolldown, React/React DOM 19.3.1, React Compiler 1.0.0, strict TypeScript 7.1.2, TanStack Router, StyleX extracted CSS, and TanStack Redact 0.3.1 by default; `SITE_RENDERER=react-dom bun run --cwd site build:compare` builds the React DOM comparison, and `bun run --cwd site replay` drives cold entry, warm navigation, and interactions with Playwright. The build prerenders static HTML for `/` and `404.html`, emits the machine files, and enforces failing Brotli budgets (150 kB cold entry, 50 kB route startup, 20 kB first-view CSS). Below-the-fold sections stay static HTML and load their client chunks near the viewport or on interaction; the critical entry chunk groups the shell, and the prerenderer preloads the route chunk while loading the entry script asynchronously at low priority. Web-vitals analytics waits for interaction or 2.5 seconds after load. Bun 1.5's built-in linter evaluates the `typeAware` rules in `site/oxlint.json` natively, so the site package does not install `oxlint-tsgolint`. Agent-facing copy lives in [`site/lib/llmsKnowledge.ts`](../site/lib/llmsKnowledge.ts); update it and regenerate `site/public/llms.txt` with relevant README and docs changes. Human-page wording is gated by [Public documentation](public-voice.md#public-documentation).

The canonical site origin is `https://pr-agent-prathamdby.vercel.app`, exported once as `SITE_ORIGIN` in [`site/lib/site.ts`](../site/lib/site.ts). Canonical links, Open Graph and Twitter tags, JSON-LD, `robots.txt`, `sitemap.xml`, and agent document links derive from that constant. A request host never changes those URLs. Favicons and `apple-touch-icon.png` live in [`site/public/`](../site/public); `/site.webmanifest` is emitted by `site/scripts/generate-static.mjs` and the Vercel API functions live in `site/api/`. Site functions export `HEAD` with `GET` status and headers and no body, and prerendered HTML puts `<meta charset>` first.

The landing page's Markdown representations at `/index.md` and `/` both send an HTTP canonical link to `/`. Keep `/index.md` discoverable in `Link` headers and `robots.txt`, but out of the sitemap.

`site/content-revision.json` records hashes and dates for rendered documents. Compute hashes with `revisionHashes()` in `site/lib/contentRevisionCheck.ts` and update only changed entries. Update the sitemap entry after the other entries: the sitemap hash covers its URL list and the document dates it publishes.

## Runtime topology diagram

When a change alters runtime topology, update the Mermaid diagram in [docs/topology.md](topology.md) in the same PR. Binding rule: [`.pr-agent/topology-diagram.mdc`](../.pr-agent/topology-diagram.mdc).

## Migrations

Released migrations `001` through `048` are immutable and pinned by SHA-256 in `scripts/baselines/released-migrations.json`. Never edit, rename, split, or delete them.

Generate a transactional file with `npm run gen:migration -- <slug>` or a concurrent index file with `npm run gen:migration -- --no-transaction <slug>`. Starting at `049`, ordinary migrations run inside one transaction and may create a plain `CREATE INDEX` only on a table created unconditionally (no `IF NOT EXISTS`) earlier in the same file. Existing-table index creation and index removal must live in a separate `-- migration: no-transaction` file (exact line 1, UTF-8 without BOM) using only named `CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS` (ordinary B-tree columns, optional ordering, and `IS [NOT] NULL` predicates) or single-target `DROP INDEX CONCURRENTLY IF EXISTS`. Split drop-and-recreate replacements into separate files. `scripts/check-domain-guards.mjs` enforces both migration rules and an AST check that forbids blocking `CREATE INDEX`, `DROP INDEX`, or `REINDEX` in `src/` (except the single `ON ONLY` parent statement in `src/agentWork/boss.ts`). Update `EXPECTED_MIGRATIONS` in `test/integration/migrations.integration.test.ts` for every real migration.

## Checks

Run `npm run check` before finishing. The Spock check uses `spock-cli` and needs `z3` on `PATH` for the unbounded lease proof. See [formal-verification.md](formal-verification.md) for the Spock specs and `npm run fuzz`. Counts may shrink; they do not grow without the guard-loosening approval.
