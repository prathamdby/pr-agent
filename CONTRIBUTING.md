# Contributing

Read [docs/development.md](docs/development.md) before changing code and [docs/ship.md](docs/ship.md) before opening a pull request.

## Prerequisites

- Node.js `^22.22.0 || >=24.11.0`. CI tests Node `22.22.0` and the pinned `.node-version` release `24.22.1`.
- npm `>=11.19.1 <12`.
- Docker Engine with Compose v2 for the local stack and database integration tests.
- Z3 on `PATH` for unbounded Spock verification.

## Local setup

Install dependencies from the repository root with the locked install policy in `.npmrc`:

```bash
npm ci
```

Follow [docs/local-stack.md](docs/local-stack.md) to run the local Compose stack, webhook tunnel, and disposable Postgres database. Never point a local run or integration test at a production database or a live repository.

## Checks and tests

Run the repository check suite before pushing:

```bash
npm run check
```

Run database-backed integration tests against a disposable Postgres `18.7` instance whenever a change touches webhooks, durable work, or migrations:

```bash
DATABASE_URL=postgres://pr_agent:pr_agent@localhost:5432/pr_agent npm run test:integration
```

One contract has one owner test. Write failing owner tests before implementing behavior, and do not add unsolicited `.test.ts` files. Keep `scripts/guards/` baselines non-increasing.

## Commit messages and releases

`scripts/check-commit-messages.mjs` validates every commit on a pull request. Follow these rules:

- Format subjects as `type: description` with no scope notation. Allowed types are `feat`, `fix`, `refactor`, `docs`, `test`, `chore`, `style`, and `perf`.
- Keep subjects at most 50 characters, imperative, lowercase after the type except for proper names and all-caps initialisms, and without a trailing period.
- Add a body only when needed. Write 1 to 5 capitalized `- ` bullets wrapped at 72 characters with two-space continuations and no blank lines between bullets.
- Do not add `Co-authored-by`, `Signed-off-by`, or `Made-with` trailers.

The weekly release workflow computes version bumps and writes [CHANGELOG.md](CHANGELOG.md) entries from commits that touch distributed backend paths:

- `feat:` triggers a minor release and appears under `Added`.
- `fix:` and `perf:` trigger a patch release and appear under `Fixed` and `Performance`.
- `refactor:`, `chore:`, and `docs:` ride along in the next release without triggering one on their own. Production dependency edits trigger a patch release.
- New numbered migrations under `migrations/` trigger at least a patch release and appear under `Upgrade notes`.

Add designated body bullets when operators need release callouts:

```text
feat: replace worker configuration format

- Breaking: Remove the previous worker configuration
- Upgrade: Restart web and worker processes together
  after changing the configuration
- Security: Redact nested credentials in worker logs
```

Do not edit `CHANGELOG.md` by hand in feature or bug-fix pull requests. The weekly release workflow updates `CHANGELOG.md`. Read [docs/releasing.md](docs/releasing.md) for the release contract.

## Pull requests

Keep one concern per pull request. Run `npm run check:commit-messages -- --base origin/main --head HEAD` and `npm run check` before pushing. Fill in [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md) using the `Why the change`, `Special things to note`, and `Change outline` sections.
