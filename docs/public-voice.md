# Public voice

## Public documentation

When a change affects behavior, an environment variable, a feature mode, a host, or privacy, update the public page that owns that fact in the same change. The pages are [README.md](../README.md), [docs/features.md](features.md), [docs/configuration.md](configuration.md), [docs/operations.md](operations.md), [site/lib/llmsKnowledge.ts](../site/lib/llmsKnowledge.ts), and generated `site/public/llms.txt`. `renderLlmsTxt()` must match the committed file. Do not leave the doc update for a later change.

The site's human-facing wording needs approval. See [Non-negotiables](../AGENTS.md#non-negotiables). When development makes that wording outdated, propose the smallest factual correction and wait for explicit approval of those exact words. Keep the tone. README, docs, and `llms.txt` do not wait for that approval. Use the same voice on every public page. Do not write a second voice for the site or for `/llms.txt`.

- Speak to the person who runs the app. "A pull request is opened on your project."
- The README hook stays simple English. Do not use web, worker, database, webhook, queue, Postgres, or an HTTP status in the first paragraphs. Those words belong in Installation and later.
- Lead with what lands on the pull request, then why this App. You run it, there is no per-seat bill, and you pick who reads the code.
- Keep this README order: Features, Installation, Verification, Examples, Recommended hosts, Pratham's way of hosting, Local development, Data privacy, Documentation. Do not add a How it works section or a topology diagram to the README. Topology stays in [docs/topology.md](topology.md).
- The Features table names commands the operator types. State invalid modes next to it. `FEATURE_REVIEW` accepts `manual`, `auto`, or `approval`. `off` crashes. `FEATURE_ASK` and `FEATURE_TRIAGE` accept `off` or `manual`. `auto` aborts.
- Examples is a two-column highlight table. Name and short copy on the left, screenshot on the right. Review first, then Description, then Ask, then Triage. Use `valign="middle"`, `36%` / `64%`, and `width="100%"` on the image. GitHub strips custom font sizes.
- Recommended hosts lists three VPS rows only: Hetzner, Hostinger, DigitalOcean. Do not grow that table. Panels stay Dokploy, Coolify, or a proxy the operator already runs. Do not invent a second production or panel compose file or runtime. Maintainer-local Compose is [docker-compose.dev.yml](../docker-compose.dev.yml).
- Optional extras under Data privacy are separate `<details>` blocks: Logging and PostHog. Do not add a standalone analytics heading.
- Sentence-case headings except `Pratham's way of hosting`. Short sentences. No puffery, no em dashes, no chatbot filler. If a sentence could sit in another project's README unchanged, cut it.
- Long traps stay in `<details>`. The open page stays short.
- After README or docs edits, run `npm run fmt` so `oxfmt --check` stays green.
