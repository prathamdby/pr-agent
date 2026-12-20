# Releasing

PR Agent cuts automated weekly releases from `main` with `scripts/release.mjs` and `.github/workflows/release.yml`. This pipeline uses no release branch, release pull request, personal access token, or separate release GitHub App.

## Architecture

Every Tuesday at `09:17 UTC`, or on manual `workflow_dispatch`, `.github/workflows/release.yml` runs three jobs.

1. **Plan with `contents: read`.** The `plan` job checks out the triggering commit with full history and tags. It checks whether the latest stable tag lacks a GitHub Release, then runs `scripts/release.mjs --dry-run --output-json`. When no releasable backend changes exist, the run exits and skips downstream jobs.
2. **Verify with `contents: read`.** The `verify` job checks out the pinned candidate SHA, installs Bun canary `1.5.0-canary.20261219.1` and the site dependencies (`bun ci` in `site/`), and runs `npm ci` for the backend. It writes `package.json`, `package-lock.json`, and `CHANGELOG.md`, formats them with `oxfmt`, and records `git write-tree`. It runs `npm run check` (including the site check, Bun tests, prerender build, and design guard), `npm run test:integration` against a disposable `postgres:18.7-alpine` service, `npm run check:site-design`, and `npm run site:build`. It validates the Docker image layout and packaged version, then uploads the three verified files as a short-lived artifact unless running in dry-run or resume mode.
3. **Publish with `contents: write` and `packages: write`.** The `publish` job runs only after `verify` succeeds and `dry_run` is false. It revalidates remote `origin/main` and tags, restores the three verified files, and checks that the staged tree hash matches `verify`. It creates `chore: release vX.Y.Z` and annotated tag `vX.Y.Z`, then pushes both atomically without force. Next, it builds and pushes `linux/amd64` and `linux/arm64` images with OCI labels, provenance, and SBOM to `ghcr.io/prathamdby/pr-agent`, promotes mutable aliases by digest, and publishes the GitHub Release.

## Trust model and permissions

Release publication uses the built-in `GITHUB_TOKEN` only. Both `plan` and `verify` hold `contents: read` with `persist-credentials: false`. Only `publish` requests `contents: write` and `packages: write`.

`main` does not require branch protection or a release bypass token. Because the workflow runs trusted release code from `main`, anyone who can push to or merge into `main` can influence release execution and published artifacts.

Before the first release, confirm in repository settings that GitHub Actions is enabled and that workflow jobs are allowed `contents: write` and `packages: write`.

## Schedule and manual dispatch

- The weekly schedule runs `cron: "17 9 * * 2"` on Tuesday at `09:17 UTC` with `dry_run=false`, `bump=auto`, and `bootstrap=false`.
- Manual `workflow_dispatch` defaults to `dry_run=true`, `bump=auto`, and `bootstrap=false`.
- Both triggers run only on `prathamdby/pr-agent` against `refs/heads/main`. Runs from other branches, tags, or forks cannot publish.
- Concurrency uses group `release-main` with `cancel-in-progress: false` so only one release runs at a time.

GitHub Actions schedules are best-effort. Runs can lag during peak load, and GitHub can disable scheduled workflows on inactive public repositories. If a Tuesday run is missed or disabled, re-enable schedules if needed and trigger `workflow_dispatch` on `main` with `dry_run=false`, `bump=auto`, and `bootstrap=false`.

## Versioning rules

The root `package.json` is the single backend runtime version source of truth. Every release updates three JSON version fields:

- `version` in `package.json`
- `version` in `package-lock.json`
- `packages[""].version` in `package-lock.json`

`site/package.json`, `site/lib/seo.ts`, and dependency versions stay unchanged.

Stable versions follow `X.Y.Z` with Git tags `vX.Y.Z`. The highest bump signal across the release range wins:

| Signal                               | Pre-1.0 `0.x`  | `1.0.0` and later |
| ------------------------------------ | -------------- | ----------------- |
| `- Breaking:` bullet                 | Minor          | Major             |
| `feat:` commit                       | Minor          | Minor             |
| `fix:` or `perf:` commit             | Patch          | Patch             |
| `- Security:` or `- Upgrade:` bullet | At least patch | At least patch    |
| New SQL migration in `migrations/`   | At least patch | At least patch    |
| Production dependency maintenance    | Patch          | Patch             |
| No release signal                    | Skip           | Skip              |

Pre-1.0 automation never promotes to `1.0.0` on its own. A manual `bump` of `patch`, `minor`, or `major` sets a minimum bump without downgrading a detected feature or breaking change. It can also release deferred backend changes such as `refactor:`, `chore:`, or operator `docs:` commits. Manual bumps reject an empty release range outside bootstrap mode.

## Promotion to 1.0.0

When PR Agent is ready for `1.0.0`, run a manual `workflow_dispatch` on `main` with `dry_run=true` and `bump=major` to inspect the plan. Then dispatch with `dry_run=false` and `bump=major`. From `1.0.0` onward, `- Breaking:` bullets produce major releases on their own.

## Commit classification and release relevance

`scripts/release.mjs` collects commits with `git rev-list --no-merges --reverse --topo-order <previous-ref>..<candidate-sha>`. Individual conventional commits inside GitHub merge commits stay intact without duplicates.

Only commits touching distributed backend or operator paths enter the changelog or trigger releases.

- **Relevant paths.** These include `src/**`, `migrations/**`, `Dockerfile`, `.dockerignore`, `docker-compose.yml`, `docker-compose.prod.yml`, `.env.example`, `models.json.example`, `.node-version`, `.npmrc`, `tsconfig.base.json`, `tsconfig.build.json`, `README.md`, `docs/configuration.md`, `docs/features.md`, `docs/operations.md`, `docs/topology.md`, `docs/agent-work-ops.md`, `LICENSE`, `NOTICES.md`, and runtime or production changes in root `package.json` and `package-lock.json`.
- **Excluded paths.** These include `site/**`, `.github/**`, `.pr-agent/**`, `scripts/**`, `test/**`, `fuzz/**`, `spec/**`, `skills/**`, `dev/**`, `docker-compose.dev.yml`, `AGENTS.md`, `CLAUDE.md`, `CODEOWNERS`, `CONTEXT.md`, `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`, development and verification docs, and site-only or dev-only manifest and lockfile edits.

The classifier inspects both the old and new paths on renames and deletions. Mixed commits touching both `site/` and `src/` remain eligible.

The parser reads designated commit body bullets with two-space continuations:

- `- Breaking: <note>` enters `Breaking changes`.
- `- Security: <note>` enters `Security`.
- `- Upgrade: <note>` enters `Upgrade notes`.

Empty designated bullets fail planning instead of publishing blank entries. Nonconforming direct-push subjects on relevant paths land under `Changed` and appear in the workflow summary without crashing the run.

## Changelog generation

The release engine updates [CHANGELOG.md](../CHANGELOG.md) with UTC dates. Sections render in fixed order: `Breaking changes`, `Security`, `Upgrade notes`, `Added`, `Fixed`, `Performance`, `Changed`, `Maintenance`, and `Documentation`. Empty sections are skipped. Previous release sections and comparison links stay byte-for-byte identical.

`scripts/release.mjs` sanitizes commit text before insertion to escape Markdown links, raw HTML, control characters, smart quotes, dashes, and `@mentions`. GitHub Release notes reuse the committed section from `CHANGELOG.md` and append a container distribution footer.

## Dry runs

Preview the next release locally without modifying files:

```bash
npm run release:dry-run
npm run release:dry-run -- --bootstrap 0.2.0
npm run release:dry-run -- --bump minor
```

In GitHub Actions, trigger `workflow_dispatch` with `dry_run=true`. Dry runs execute `plan` and `verify`, including the full test, integration, site, and container build checks. They do not push Git refs, authenticate to GHCR, or create a GitHub Release.

## Bootstrap procedure for v0.2.0

The permanent exclusive bootstrap anchor is `357f07cb5073219196c1f6846ecf83387f23c711`. The release engine never backfills pre-anchor history and never creates a `v0.1.0` tag. Scheduled runs before bootstrap exit with a pending-bootstrap notice.

1. Open the Actions tab, select the Release workflow, and click Run workflow on `main` with `dry_run=true`, `bump=auto`, and `bootstrap=true`.
2. Inspect the workflow summary for version `0.2.0`, anchor `357f07cb5073219196c1f6846ecf83387f23c711`, and rendered notes.
3. Publish `v0.2.0` from the same workflow form on `main` with `dry_run=false`, `bump=auto`, and `bootstrap=true`.

Bootstrap cannot be combined with a manual bump. The script rejects bootstrap once a stable release tag exists.

## GHCR ownership, visibility, and image verification

The workflow publishes `linux/amd64` and `linux/arm64` images to `ghcr.io/prathamdby/pr-agent` with Buildx OCI provenance in `mode=max` and SBOM attestations.

For `v0.2.3`, the workflow publishes three tags:

- `ghcr.io/prathamdby/pr-agent:v0.2.3`, the immutable release tag.
- `ghcr.io/prathamdby/pr-agent:0.2`, the minor line alias promoted by digest.
- `ghcr.io/prathamdby/pr-agent:latest`, the latest stable alias promoted by digest.

The workflow does not publish a floating `0` alias. New GHCR packages default to private visibility. After the first `v0.2.0` image push, confirm package ownership in GitHub Packages settings and make it public. Public visibility is irreversible. Verify unauthenticated pulls from a clean Docker config:

```bash
docker buildx imagetools inspect ghcr.io/prathamdby/pr-agent:v0.2.0
```

## Interrupted releases and recovery

If a run stops after Git push or GHCR push but before GitHub Release creation:

- Rerun the failed workflow job or trigger a new scheduled or manual run on `main`.
- `plan` detects that the latest stable tag on `main` lacks a published GitHub Release, validates the tagged commit, and enters `resume` mode using that tagged commit. Newer commits merged afterward stay out of the resumed release.
- `publish` reuses a matching existing versioned image after verifying its platforms and OCI labels, repairs missing aliases only when the tag is still the newest release in its scope, and publishes the missing GitHub Release.
- Conflicting tags, conflicting images, or GitHub API errors fail without overwriting existing releases or assuming absence.
- Never delete published tags or force-push `main` to repair a broken release. Fix the underlying issue on `main` and publish a later corrective version.

## Database migrations and rollback

`scripts/release.mjs` compares the effective `migrations/` tree between the previous release ref and candidate SHA. New numbered SQL files trigger at least a patch release and appear in execution order under `Upgrade notes`. Reverted additions drop out on their own. Modifying, deleting, or renaming a previously released migration file fails the release.

To roll back an application upgrade, redeploy a compatible previous image tag or digest. Rolling back the container does not reverse applied SQL migrations. Read [docs/operations.md#upgrades-and-rollback](operations.md#upgrades-and-rollback) for operator upgrade and rollback steps.
