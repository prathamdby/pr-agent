# Runtime surfaces

## Hit every runtime surface

A behavior change is done when you have checked every place that can show it.

- **Roles.** Web intake and worker execution fail in different ways. A change that works in one role can still be missing from the other.
- **Triggers.** A webhook, a slash command, an `@bot` ask, a CI refresh, a retry, and a manual recovery can enter different paths.
- **Boundaries.** A change that crosses Postgres, pg-boss, GitHub, the Pi runtime, or the local pull request workspace needs an explicit contract and a check aimed at that contract.
- **The reverse path.** If a command starts, cancels, supersedes, or retries work, also check the terminal state and the recovery path.
- **Review verdict text.** Check approval, blocking findings, incomplete coverage or inventory, and the GitHub self-review fallback. Check summary links for a full review, a lightweight review, a recovered summary, and verification with and without an existing summary. The review event, the check, and the commit status do not change because the wording did.
- **Verification verdict.** Check fresh, stale, cancelled, incomplete, truncated, narrowed, and retry-recovery inventories; a known or reopened blocker; an open copy of the same finding id; ordered publication with a full review; a lock timeout; the self-review fallback; the latest standing bot verdict; a human review; and check run plus commit status refresh (gated on failure or complete review coverage, with cross-head carry only in `manual` review or `once` cadence).
- **Untrusted pull request content.** A head copy of a policy file is a proposed change, not a trusted instruction. Do not weaken that boundary.
- **Documentation.** Update the matching page in the same change. The index is [AGENTS.md](../AGENTS.md).
- **Landing site.** The header, hero, footer, and scroll bar hydrate on the initial route entry; sections below the fold stay static HTML islands driven by native controls (radio tabs and `<details name="faq">`) plus document-delegated progressive enhancements (clipboard copy, overflow tooltips, overlay scrollbars). The production landing route downloads no section chunk. On other routes, link intent prefetches each section chunk once without click replay, and client navigation from 404 mounts sections on demand. The footer hydrates with the page so the mobile menu can mark it inert. The insights script starts on the window load event, and sampled web-vitals analytics waits for an interaction or 2.5 seconds after load.
