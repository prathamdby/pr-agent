# Releasing

PR Agent cuts automated weekly releases from `main` using a single repository-owned engine (`scripts/release.mjs`) and one GitHub Actions workflow (`.github/workflows/release.yml`). There is no release branch, release pull request, personal access token, or separate release GitHub App.

## Architecture

Every Tuesday at `09:17 UTC` (or on manual `workflow_dispatch`), `.github/workflows/release.yml` runs three jobs:

1. **`plan`** (`contents: read`): checks out the triggering commit with full history and tags, checks whether the latest stable tag is missing its GitHub Release (interrupted publication), and runs `scripts/release.mjs --dry-run --output-json`. If no releasable backend changes exist, the run exits cleanly and skips downstream jobs.
2. **`verify`** (`contents: read`): checks out the pinned candidate SHA, writes the three release files (`package.json`, `package-lock.json`, `CHANGELOG.md`), formats them with `oxfmt`, records `git write-tree`, runs `npm run check`, `npm run test:integration` against a disposable `postgres:18.7-alpine` service, `npm run check:site-design`, `npm run site:build`, validates the Docker image layout and packaged version, and uploads the three verified files as a short-lived artifact (skipped in dry-run and resume modes).
3. **`publish`** (`contents: write`, `packages: write`): runs only after `verify` succeeds and `dry_run` is false. It revalidates remote `origin/main` and tags, restores the exact three verified files, confirms the staged tree hash matches `verify`, creates `chore: release vX.Y.Z` and annotated tag `vX.Y.Z`, pushes both atomically without force, builds and pushes multi-architecture container images (`linux/amd64`, `linux/arm64`) with OCI labels, provenance, and SBOM to `ghcr.io/prathamdby/pr-agent`, promotes mutable aliases by digest, and publishes the GitHub Release.

## Trust model and permissions

Release publication uses the built-in `GITHUB_TOKEN` only. `plan` and `verify` hold `contents: read` with `persist-credentials: false`. Only `publish` requests `contents: write` and `packages: write`.

`main` does not require branch protection or a release bypass token. Because the workflow runs trusted release code from `main`, anyone who can push to or merge into `main` can influence release execution and published artifacts.

Before the first release, confirm in repository settings that GitHub Actions is enabled and that workflow jobs are allowed `contents: write` and `packages: write`.

## Schedule and manual dispatch

- Automatic schedule: `cron: "17 9 * * 2"` (Tuesday at 09:17 UTC) with `dry_run=false`, `bump=auto`, `bootstrap=false`.
- Manual dispatch (`workflow_dispatch`) defaults to `dry_run=true`, `bump=auto`, `bootstrap=false`.
- Both triggers are restricted to `prathamdby/pr-agent` on `refs/heads/main`. Runs from other branches, tags, or forks cannot publish.
- Concurrency uses group `release-main` with `cancel-in-progress: false` so only one release runs at a time.

GitHub Actions schedules are best-effort. Runs can be delayed during peak load, and GitHub can disable scheduled workflows on inactive public repositories. If a Tuesday run is missed or disabled, re-enable schedules if needed and trigger `workflow_dispatch` on `main` with `dry_run=false`, `bump=auto`, `bootstrap=false`.

## Versioning rules

The root `package.json` is the single backend runtime version source of truth. Every release updates exactly three JSON version fields:

- `package.json` (`version`)
- `package-lock.json` (`version`)
- `package-lock.json` (`packages[""].version`)

`site/package.json`, `site/lib/seo.ts`, and dependency versions remain unchanged.

Stable versions follow `X.Y.Z` with Git tags `vX.Y.Z`. The highest bump signal across the release range wins:

| Signal                               | Pre-1.0 (`0.x`) | `1.0.0` and later |
| ------------------------------------ | --------------- | ----------------- |
| `- Breaking:` bullet                 | Minor           | Major             |
| `feat:` commit                       | Minor           | Minor             |
| `fix:` or `perf:` commit             | Patch           | Patch             |
| `- Security:` or `- Upgrade:` bullet | At least patch  | At least patch    |
| New SQL migration in `migrations/`   | At least patch  | At least patch    |
| Production dependency maintenance    | Patch           | Patch             |
| No release signal                    | Skip            | Skip              |

Pre-1.0 automation never promotes to `1.0.0` automatically. A manual `bump` (`patch`, `minor`, or `major`) sets a minimum bump without downgrading an automatically detected feature or breaking change, and can release deferred backend changes such as `refactor:`, `chore:`, or operator `docs:` commits. Manual bumps reject an empty release range outside bootstrap mode.

## Promotion to 1.0.0

When PR Agent is ready for `1.0.0`, run a manual `workflow_dispatch` on `main` with `dry_run=true` and `bump=major` to inspect the release plan, then dispatch with `dry_run=false` and `bump=major`. From `1.0.0` onward, `- Breaking:` bullets automatically produce major releases.

## Commit classification and release relevance

Commits are collected with `git rev-list --no-merges --reverse --topo-order <previous-ref>..<candidate-sha>` so individual conventional commits inside GitHub merge commits are preserved without duplicates.

Only commits touching distributed backend or operator paths enter the changelog or trigger releases:

- **Relevant:** `src/**`, `migrations/**`, `Dockerfile`, `.dockerignore`, `docker-compose.yml`, `docker-compose.prod.yml`, `.env.example`, `models.json.example`, `.node-version`, `.npmrc`, `tsconfig.base.json`, `tsconfig.build.json`, `README.md`, operator docs (`docs/configuration.md`, `docs/features.md`, `docs/operations.md`, `docs/topology.md`, `docs/agent-work-ops.md`), `LICENSE`, `NOTICES.md`, and runtime/production changes in root `package.json` and `package-lock.json`.
- **Excluded:** `site/**`, `.github/**`, `.pr-agent/**`, `scripts/**`, `test/**`, `fuzz/**`, `spec/**`, `skills/**`, `dev/**`, `docker-compose.dev.yml`, root policy/context files (`AGENTS.md`, `CLAUDE.md`, `CODEOWNERS`, `CONTEXT.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`), development/verification/generated docs, and site-only or dev-only manifest/lockfile edits.

Renamed and deleted paths are evaluated on both sides. Mixed commits touching both `site/` and `src/` remain eligible.

Designated commit body bullets are parsed with two-space continuations:

- `- Breaking: <note>` enters `Breaking changes`.
- `- Security: <note>` enters `Security`.
- `- Upgrade: <note>` enters `Upgrade notes`.

Empty designated bullets fail planning instead of publishing blank entries. Nonconforming direct-push subjects affecting relevant paths are placed under `Changed` and listed in the workflow summary without crashing the pipeline.

## Changelog generation

[CHANGELOG.md](../CHANGELOG.md) is maintained automatically in UTC dates. Sections always render in fixed order (`Breaking changes`, `Security`, `Upgrade notes`, `Added`, `Fixed`, `Performance`, `Changed`, `Maintenance`, `Documentation`), omitting empty sections. Previous release sections and comparison links are preserved byte-for-byte.

Commit text is sanitized before insertion to escape Markdown links, raw HTML, control characters, and `@mentions`. GitHub Release notes reuse the exact committed section from `CHANGELOG.md` plus a container distribution footer.

## Dry runs

Preview the next release locally without modifying files:

```bash
npm run release:dry-run
npm run release:dry-run -- --bootstrap 0.2.0
npm run release:dry-run -- --bump minor
```

In GitHub Actions, trigger `workflow_dispatch` with `dry_run=true`. Dry runs execute `plan` and `verify` (including the full test, integration, site, and container build checks) without pushing Git refs, authenticating to GHCR, or creating a GitHub Release.

## Bootstrap procedure for v0.2.0

The permanent exclusive bootstrap anchor is `357f07cb5073219196c1f6846ecf83387f23c711`. Pre-anchor history is never backfilled and no `v0.1.0` tag is created. Scheduled runs before bootstrap exit cleanly with a pending-bootstrap notice.

1. Run a dry-run preview from Actions -> Release -> Run workflow on `main`:
   - `dry_run`: `true`
   - `bump`: `auto`
   - `bootstrap`: `true`
2. Inspect the workflow summary for version `0.2.0`, anchor `357f07cb5073219196c1f6846ecf83387f23c711`, and rendered notes.
3. Publish `v0.2.0` from Actions -> Release -> Run workflow on `main`:
   - `dry_run`: `false`
   - `bump`: `auto`
   - `bootstrap`: `true`

Bootstrap cannot be combined with a manual bump and is rejected once a stable release tag exists.

## GHCR ownership, visibility, and image verification

Images publish to `ghcr.io/prathamdby/pr-agent` for `linux/amd64` and `linux/arm64` with Buildx OCI provenance (`mode=max`) and SBOM attestations.

For `v0.2.3`, published tags are:

- `ghcr.io/prathamdby/pr-agent:v0.2.3` (immutable release tag)
- `ghcr.io/prathamdby/pr-agent:0.2` (minor line alias promoted by digest)
- `ghcr.io/prathamdby/pr-agent:latest` (latest stable alias promoted by digest)

No floating `0` alias is published. New GHCR packages default to private visibility. After the first `v0.2.0` image push, confirm ownership of the package in GitHub Packages settings and make it public (public visibility is irreversible). Verify unauthenticated pulls from a clean Docker config:

```bash
docker buildx imagetools inspect ghcr.io/prathamdby/pr-agent:v0.2.0
```

## Interrupted releases and recovery

If a run stops after Git push or GHCR push but before GitHub Release creation:

- Rerun the failed workflow job or trigger a new scheduled or manual run on `main`.
- `plan` detects that the latest stable tag on `main` lacks a published GitHub Release, validates the tagged commit, and enters `resume` mode using that tagged commit (never newer commits merged afterward).
- `publish` reuses a matching existing versioned image after verifying its platforms and OCI labels, repairs missing aliases only when the tag is still the newest release in its scope, and publishes the missing GitHub Release.
- Conflicting tags, conflicting images, or GitHub API errors fail loudly without overwriting existing releases or assuming absence.
- Never delete published tags or force-push `main` to repair a broken release. Fix the underlying issue on `main` and publish a subsequent corrective version.

## Database migrations and rollback

`scripts/release.mjs` compares the effective `migrations/` tree between the previous release ref and candidate SHA. New numbered SQL files trigger at least a patch release and are listed in execution order under `Upgrade notes`. Reverted additions disappear automatically. Modifying, deleting, or renaming any previously released migration file fails the release.

Application rollback means redeploying a known-compatible previous image tag or digest. Rolling back the container does not reverse applied SQL migrations. See [docs/operations.md#upgrades-and-rollback](operations.md#upgrades-and-rollback) for operator upgrade and rollback procedures.
