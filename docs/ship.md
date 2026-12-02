# Ship

## Verify the real path

Prove the change you made, then run the repository check before you push. Read the command output and look at the diff. A passing typecheck alone does not prove webhook intake, queue recovery, or GitHub publishing.

Use an end-to-end or integration run that leaves something you can look at again. When the change touches durable work, webhooks, or the database, run `npm run test:integration` with `DATABASE_URL` set, as well as the check below. When the change touches a prompt, a policy file, or published text, inspect the generated prompt, the published record, or another repeatable runtime output. Do not add a unit test after the fact to stand in for that. If an external dependency is missing, write down that you could not run the check. An unrun check is not a pass.

Run this before you push:

```bash
npm run check:effect-versions
npm run check:prod-deps
npm run check:code
npm run check:guards
npm run test
npm run build
```

`npm run check:commit-messages` checks the commit subjects on the branch. A failing check is a finding about the change. Do not weaken a rule or delete a lock to make it pass. A guard count may shrink. It may not grow without the guard-loosening approval.

If `npm run fmt:check` fails, run `npm run fmt`. `npm run verify` runs the durable path on a disposable stack and leaves an artifact. Use it when the change needs that proof.

Installed packages must match the lockfile. If they do not, run `npm ci` before you treat a typecheck failure as real, and before you change a fixture that depends on package shape.

When a test change is already part of the work, keep it about the behavior you changed. Follow the testing rules in [Development](development.md#how-to-change-the-code). A fault-injection test that waits for a connection failure should wait on that connection's error event inside the test deadline. A poll that lasts as long as the database timeout races the failure it is supposed to see.

## Pull requests

Keep one concern in the pull request. Leave unrelated cleanup out.

Before you open it, fetch `origin`, see whether the branch already has an open pull request, and read the full diff against `origin/main`. Write the title and the body from that diff. Start with the problem a person hits and the change that fixes it. Name the contracts you touched and the checks that actually ran. Use the product words in [CONTEXT.md](../CONTEXT.md).
