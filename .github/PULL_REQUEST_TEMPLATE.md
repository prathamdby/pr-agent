## Problem

Describe the concrete problem or gap this pull request addresses.

## Change

Summarize the behavior or contract change introduced by this diff.

## Verification

- [ ] `npm run check`
- [ ] `npm run check:commit-messages -- --base origin/main --head HEAD`
- [ ] `npm run test:integration` (when touching webhooks, durable work, or migrations)
- [ ] `npm run check:site-design` and `npm run site:build` (when touching `site/` or shared manifests)

Record exact commands run and any environment checks that could not run.

## Upgrade or compatibility implications

Describe any breaking changes, migrations, or operator actions required on upgrade, or write `None.`.

- Do not edit `CHANGELOG.md` by hand; the weekly release workflow generates release notes from commits.
- When a commit needs explicit release callouts, add `- Breaking:`, `- Upgrade:`, or `- Security:` bullets to its commit body.
