---
name: verify-pr-actor-lease
description: >
  Check the pr_actor_leases protocol (acquire, renew, release, cancel,
  supersede), the pre-HTTP lease check, publishOnce, and operation intent
  identity. Use when a change touches any of them.
---

# Verify the PR actor lease

Run `npm run check:lease-model`. It checks the code anchors and runs the TLC model in `scripts/lease-model/`.

When the protocol changes, change the model in the same change. A counterexample is a finding about the code, not the model. Never weaken an invariant to pass.
