# Runtime surfaces

## Hit every runtime surface

A behavior change is done when you have checked every place that can show it.

- **Roles.** Web intake and worker execution fail in different ways. A change that works in one role can still be missing from the other.
- **Triggers.** A webhook, a slash command, an `@bot` ask, a CI refresh, a retry, and a manual recovery can enter different paths.
- **Durable work.** `review`, `ask`, `description`, `triage`, and `verification` each write an `agent_work_items` row and run on their own queue.
- **Auxiliary lanes.** Acknowledgement and CI refresh are fire-and-forget jobs. Retention uses a separate worker queue and is not a durable work type.
- **Boundaries.** A change that crosses Postgres, pg-boss, GitHub, the Pi runtime, or the local pull request workspace needs an explicit contract and a check aimed at that contract.
- **Workspace reads.** A byte-budget resume moves past lines that were fully delivered, before or after a newline, and retries a line that was cut. A single-line read that exceeds the budget skips the unreachable tail and offers the next line only when that line exists. A partial line is not citation evidence.
- **The reverse path.** If a command starts, cancels, supersedes, or retries work, also check the terminal state and the recovery path.
- **Review verdict text.** Check approval, blocking findings, incomplete coverage or inventory, and the GitHub self-review fallback. Check summary links for a full review, a lightweight review, a recovered summary, and verification with and without an existing summary. The review event, the check, and the commit status do not change because the wording did.
- **Verification verdict.** Automatic verification and `/verify` both reconcile a changed standing app review after thread publication, and after the already-resolved shortcut. Treat these as separate cases: a fresh inventory, stale or cancelled work, an incomplete read with no blocker, a known blocker in an incomplete read, compare truncation, a narrowed inventory, an objection limit with every owned thread resolved, every other degradation, a remaining or reopened blocker, an open copy of the same finding id, ordered concurrent publication with a full review, a lock timeout, retry recovery bound to the event and the head, the self-review fallback, the latest standing bot verdict, and a human review. Check runs and commit statuses are not refreshed.
- **Repository policy.** A review binds `.pr-agent/*.mdc`, `AGENTS.md`, `CLAUDE.md`, and `REVIEW.md` from the pull request's recorded base commit, including on a fork. A copy of those files on the head is an untrusted proposed change. An absent base file is not cited. A failed base read binds nothing and the summary says so. A forged trusted header in a head copy is neutralized. Do not weaken this boundary.
- **Documentation.** Update the matching page in the same change. The index is [AGENTS.md](../AGENTS.md).
