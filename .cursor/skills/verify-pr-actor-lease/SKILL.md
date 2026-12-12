---
name: verify-pr-actor-lease
description: >
  Check the pr_actor_leases protocol (acquire, renew, release, cancel,
  supersede), the pre-HTTP lease check, publishOnce, and operation intent
  identity. Use when a change touches any of them.
---

# Verify the PR actor lease

Run `npm run check:spock`. It checks the code anchors in `scripts/spock/check.mjs`, verifies formatting, and runs all Spock models in `spec/` (including `spec/pr_actor_lease.spock` and the unbounded Z3 proof `spec/pr_actor_lease_proof.spock`).

Run `npm run fuzz` to exercise the property-based trace-conformance fuzzer under `fuzz/` against the specs.

When the protocol changes, change the model in the same change. A counterexample is a finding about the code, not the model. Never weaken an invariant to pass.
