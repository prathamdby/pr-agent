# Ship

## Verify the real path

Run `npm run check` before you push. Read the output and the diff. A passing typecheck alone does not prove webhook intake, queue recovery, or GitHub publishing.

When the change touches durable work, webhooks, or the database, run `npm run test:integration` with `DATABASE_URL` set. When it touches a prompt, a policy file, or published text, inspect the generated prompt, the published record, or another repeatable runtime output. A fault-injection test waits on the failing connection's error event inside the test deadline. A poll that lasts as long as the database timeout races the failure it is supposed to see.

If an external dependency is missing, write down that you could not run the check. An unrun check is not a pass. A failing check is a finding about the change: do not weaken a rule, delete a lock, or raise a guard count to make it pass.

## Feedback loop and meta-loop

For bug reproduction, evidence capture, and turning recurring failures into permanent guards or fuzz targets, follow [docs/sdlc-feedback-loop.md](sdlc-feedback-loop.md) and run `npm run audit:sdlc`.

## Pull requests

Keep one concern in the pull request. Check whether the branch already has an open pull request. Fetch `origin` and read the full diff against `origin/main`. Write the title and the body from that diff. Start with the problem a person hits and the change that fixes it. Name the contracts you touched and the checks that actually ran. Use the product words in [CONTEXT.md](../CONTEXT.md).
