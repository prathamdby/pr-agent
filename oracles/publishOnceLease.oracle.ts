/**
 * The leased PR surface owes a final cancellation gate at transport entry.
 * This oracle owns the gate in `withPrSurfaceMutationBoundary`.
 *
 * ```ts
 * await leasedSurface.setLabels(["reviewed"]) // → no GitHub call when cancellation is visible
 * ```
 *
 * A lease read can succeed after a cancellation observer has already aborted
 * the signal. A live lease is not permission to ignore that signal.
 *
 * For every call to a leased label mutation, cancellation visible before
 * transport entry prevents the call. Cancellation after entry cannot retract
 * an existing call. Authority: docs/topology.md, "A visible cancellation
 * blocks new output. A request in flight cannot be withdrawn."
 *
 * The plan supplies when cancellation becomes visible. The model compares
 * that event to transport entry, independently of the wrapper's gate order.
 * The driver records the actual confirmation and send counters before returning;
 * the check uses the send count and caller outcome after settlement.
 * This law does not cover a durable cancel request that has not aborted the
 * local signal, or provider behavior after entering the transport.
 *
 * The SQL histories below own the lease generation and single-effect
 * publication guarantees. For every exercise of one lease key, only one
 * generation is current, and a handoff strictly increases its epoch.
 * For every replay of one logical effect, the transport runs at most once
 * and every transport entry has a durable armed intent.
 * For every completion write whose lease expired at the write checkpoint,
 * the caller sees lease loss and no durable completion appears.
 * For every unleased verdict close, only a terminal item can send,
 * and a previously accepted close remains authoritative. A non-terminal item
 * sends nothing; it may decline silently or refuse with a typed error.
 * A retained intent blocks only a caller on the same resource and work type.
 * Once its unknown outcome is resolved terminally it blocks only the exact
 * operation key, and an intent that carries a result never blocks.
 * A leased mutation refused before transport entry leaves its intent
 * retryable, never outcome unknown, because no effect can exist.
 * Decision by Pratham (GitHub prathamdby), 2026-12-07: keep terminal
 * outcome_unknown as a durable barrier for the exact same operation key
 * across lease handoffs, while allowing unrelated operation keys after
 * resolution. A deferred response keeps
 * the first send outstanding through recovery and reassignment. PostgreSQL
 * executes the deployed predicates against migrated tables. These histories
 * do not assert PostgreSQL multi-client locking or GitHub response behavior.
 * The SQL harness supplies only `query`, `options`, and `connect` from `Pool`;
 * a history that needs another member fails until the harness adds it.
 */

import { differs, oracleProperty, pass, violation } from "@tanstack/oracles";
import fc from "fast-check";
import { withPrSurfaceMutationBoundary } from "../src/github/prSurfaceMutation.ts";
import type { PrSurface } from "../src/github/prSurfaceTypes.ts";
import {
  leaseWorkers,
  observeBlockingScope,
  observeInFlightHandoff,
  observeLeaseHandoff,
  observePreTransportRefusal,
  observeStaleWrite,
  observeTerminalClose,
} from "./leaseHistories.ts";

const cancellationTiming = fc.constantFrom("never", "before", "confirming", "sent");
const cancellationHistory = fc.record({
  cancellation: cancellationTiming,
  label: fc.string({ minLength: 1, maxLength: 20, unit: "grapheme-ascii" }),
});

const terminalCloseLaw = "terminal cleanup does not repeat a close";
const closeHistory = fc.record({
  mode: fc.constantFrom("running", "terminal", "already closed"),
  checkId: fc.integer({ min: 1 }),
});

/**
 * A running item has no authority. The contract fixes that it sends nothing and
 * applies no receipt, but it does not choose between a silent return and a
 * typed refusal, so both are allowed here and a crash is not.
 */
function nonTerminalCloseRefusedSilently(result: unknown) {
  const outcome = result as { readonly value?: unknown; readonly error?: unknown } | null;
  if (
    outcome != null &&
    typeof outcome === "object" &&
    ("value" in outcome || typeof outcome.error === "string")
  )
    return undefined;
  return violation(
    "close result",
    "a non-terminal close must decline silently or refuse with a typed error",
    terminalCloseLaw,
    { actual: result, expected: "a silent return or a typed error code" },
  );
}

oracleProperty({
  id: "pr-actor-terminal-verdict-close",
  owns: ["src/agentWork/reviewVerdict.ts#reviewVerdict"],
  law: {
    statement:
      "For every unleased attempt to close a known check, a terminal work item may send once, and no attempt replaces a previously accepted close. A non-terminal item sends nothing and either declines silently or refuses with a typed error.",
    authority:
      "docs/oracles.md: an unleased verdict close requires a terminal item and cannot replace an accepted close.",
    limits:
      "One work item and one GitHub check; no commit status, provider rejection, or concurrently held sibling lease. The law does not name the refusal code.",
  },
  histories: {
    arbitrary: closeHistory,
    runs: 25,
    fixedSeeds: [725443],
    bases: 2,
    states: ["running", "terminal", "already closed"],
    constructed: [
      {
        name: "unleased close cannot close a running check",
        enters: ["running"],
        build: (base) => ({ ...base, mode: "running" }),
      },
      {
        name: "terminal cleanup closes an untouched check",
        enters: ["terminal"],
        build: (base) => ({ ...base, mode: "terminal" }),
      },
      {
        name: "cancellation cannot replace an accepted success",
        enters: ["already closed"],
        build: (base) => ({ ...base, mode: "already closed" }),
      },
    ],
  },
  // Terminal cleanup may keep the accepted decision or choose a new
  // conclusion for an untouched check. A running item has no authority.
  model: ({ mode, checkId }) => {
    const conclusion =
      mode === "terminal" ? "cancelled" : mode === "already closed" ? "success" : undefined;
    return {
      sends: conclusion === undefined ? [] : [{ checkRunId: checkId, conclusion }],
      receipt: { accepted: conclusion !== undefined, conclusion },
    };
  },
  driver: observeTerminalClose,
  check: (plan, trace, expected) => {
    const find = (name: string) => trace.find((entry) => entry.checkpoint === name)?.value;
    return (
      differs("close sends", terminalCloseLaw, find("close sends"), expected.sends) ??
      differs("receipt", terminalCloseLaw, find("receipt"), expected.receipt) ??
      (plan.mode === "running"
        ? nonTerminalCloseRefusedSilently(find("close result"))
        : differs("close result", terminalCloseLaw, find("close result"), { value: undefined })) ??
      pass
    );
  },
  calibrations: [
    {
      name: "terminal repair sends after an accepted close",
      law: terminalCloseLaw,
      history: { constructed: "cancellation cannot replace an accepted success" },
      corrupt: (trace, { checkId }) =>
        trace.map((entry) =>
          entry.checkpoint === "close sends"
            ? {
                ...entry,
                value: [
                  { checkRunId: checkId, conclusion: "success" },
                  { checkRunId: checkId, conclusion: "cancelled" },
                ],
              }
            : entry,
        ),
    },
  ],
});

const leaseGenerationLaw = "one current lease generation";
const leaseHistory = fc.record({
  clear: fc.constantFrom("expire", "release", "cancel"),
  sameWorkItem: fc.boolean(),
});

oracleProperty({
  id: "pr-actor-lease-generation",
  owns: [
    "src/agentWork/prActorLease.ts#acquirePrActorLease",
    "src/agentWork/prActorLease.ts#isPrActorLeaseHeld",
    "src/agentWork/prActorLease.ts#renewPrActorLease",
    "src/agentWork/prActorLease.ts#releasePrActorLease",
    "src/agentWork/prActorLease.ts#releasePrActorLeaseHeldByWorkItems",
  ],
  law: {
    statement:
      "For every one-key lease history, only the current unexpired generation can be held, and reassignment increases the epoch.",
    authority: "docs/oracles.md: lease holders, epochs, and stale generation protection.",
    limits: "Two contenders on one key, including the same work item; no multi-client lock races.",
  },
  histories: {
    arbitrary: leaseHistory,
    runs: 25,
    fixedSeeds: [725443],
    bases: 2,
    states: [
      "held lease contended",
      "expire",
      "release",
      "cancel",
      "same item re-acquires",
      "stale actor keeps the epoch",
    ],
    constructed: [
      {
        name: "expired generation can renew until reassigned",
        enters: ["held lease contended", "expire", "stale actor keeps the epoch"],
        build: () => ({ clear: "expire", sameWorkItem: false }),
      },
      {
        name: "same item re-acquires with a new epoch and the old one cannot renew",
        enters: ["held lease contended", "release", "same item re-acquires"],
        build: () => ({ clear: "release", sameWorkItem: true }),
      },
      {
        name: "cancel clears the original exact pair",
        enters: ["held lease contended", "cancel"],
        build: (base) => ({ ...base, clear: "cancel" }),
      },
    ],
  },
  // The first grant owns generation 1. Only reassignment allocates generation 2.
  // Neither renewing an expired row nor releasing a stale actor can allocate it.
  // The last renewal belongs to the original item at the replacement epoch: only
  // that item can renew it, so it succeeds exactly when the item re-acquired.
  model: ({ clear, sameWorkItem }) => ({
    initial: [
      { acquired: true, leaseEpoch: 1 },
      { acquired: false, leaseEpoch: 1, heldByWorkItemId: leaseWorkers.original },
    ],
    expired: clear === "expire" ? false : undefined,
    renewed: clear === "expire" ? true : undefined,
    renewedHeld: clear === "expire" ? true : undefined,
    replacement: { acquired: true, leaseEpoch: 2 },
    heldAfterStaleRelease: [false, true, false, sameWorkItem],
  }),
  driver: observeLeaseHandoff,
  check: (_plan, trace, expected) => {
    const find = (name: string) => trace.find((entry) => entry.checkpoint === name)?.value;
    return (
      differs("initial epochs", leaseGenerationLaw, find("initial epochs"), expected.initial) ??
      differs("expired", leaseGenerationLaw, find("expired"), expected.expired) ??
      differs(
        "renew before reassignment",
        leaseGenerationLaw,
        find("renew before reassignment"),
        expected.renewed,
      ) ??
      differs("renewed lease", leaseGenerationLaw, find("renewed lease"), expected.renewedHeld) ??
      differs("replacement", leaseGenerationLaw, find("replacement"), expected.replacement) ??
      differs(
        "after stale release",
        leaseGenerationLaw,
        find("after stale release"),
        expected.heldAfterStaleRelease,
      ) ??
      pass
    );
  },
  calibrations: [
    {
      name: "same item reacquires with the old epoch",
      law: leaseGenerationLaw,
      history: {
        constructed: "same item re-acquires with a new epoch and the old one cannot renew",
      },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "replacement"
            ? { ...entry, value: { acquired: true, leaseEpoch: 1 } }
            : entry,
        ),
    },
    {
      name: "stale generation remains live beside replacement",
      law: leaseGenerationLaw,
      history: { constructed: "expired generation can renew until reassigned" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "after stale release"
            ? { ...entry, value: [true, true, false, false] }
            : entry,
        ),
    },
    {
      name: "renewal reports success without extending the lease",
      law: leaseGenerationLaw,
      history: { constructed: "expired generation can renew until reassigned" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "renewed lease" ? { ...entry, value: false } : entry,
        ),
    },
    {
      name: "stale actor renews the replacement epoch",
      law: leaseGenerationLaw,
      history: { constructed: "expired generation can renew until reassigned" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "after stale release"
            ? { ...entry, value: [false, true, false, true] }
            : entry,
        ),
    },
  ],
});

const onceLaw = "one send of a logical effect";
const publishHistory = fc.record({
  mode: fc.constantFrom("replay", "handoff", "third", "unrelated"),
  label: fc.string({ minLength: 1, maxLength: 20, unit: "grapheme-ascii" }),
});

oracleProperty({
  id: "pr-actor-publish-once",
  owns: [
    "src/agentWork/publishOnce.ts#publishOnce",
    "src/agentWork/leasedExecution.ts#createLeaseMutationBoundary",
    "src/agentWork/operationIntentRepository.ts#findBlockingMutationIntent",
  ],
  law: {
    statement:
      "For every replay of one effect, a retained intent on the same resource and work type prevents a second send of the exact key while its acceptance is unresolved, but does not block unrelated keys after a terminal resolution or an intent that already carries a result; each send starts with an armed durable intent.",
    authority:
      "Decision by Pratham (GitHub prathamdby), 2026-12-07: keep terminal outcome_unknown as a durable barrier for the exact same operation key across lease handoffs, while allowing unrelated operation keys after resolution. docs/agent-work-ops.md: terminal unknown acceptance blocks the exact operation key on the same resource and work type while the intent is retained; GitHub publish recovery must not blindly retry.",
    limits:
      "One to three lease actors, a stashed result or an unavailable receipt, and at most one unrelated operation. One lease key; no multi-client database locks. The fake intents used by unit tests judge only the exact-key barrier on one work item; resource, work-type, and live-lease scope are judged here and by the Postgres integration suite.",
  },
  histories: {
    arbitrary: publishHistory,
    runs: 25,
    fixedSeeds: [725443],
    bases: 2,
    states: [
      "same work retries",
      "transport pending at handoff",
      "third owner before first response",
      "unrelated operation after resolution",
    ],
    constructed: [
      {
        name: "same work retries a stashed result",
        enters: ["same work retries"],
        build: (base) => ({ ...base, mode: "replay" }),
      },
      {
        name: "one successor finds unresolved acceptance",
        enters: ["transport pending at handoff"],
        build: (base) => ({ ...base, mode: "handoff" }),
      },
      {
        name: "a second successor arrives before the response",
        enters: ["transport pending at handoff", "third owner before first response"],
        build: (base) => ({ ...base, mode: "third" }),
      },
      {
        name: "an unrelated operation can send after resolution",
        enters: ["transport pending at handoff", "unrelated operation after resolution"],
        build: (base) => ({ ...base, mode: "unrelated" }),
      },
    ],
  },
  // The history sends the effect once. Replaying a known result gives the
  // first value; when the result is unavailable the successor cannot send.
  model: ({ mode, label }) => {
    const value = { label, attempt: 1 };
    return {
      replay: mode === "replay" ? [{ value }, { value }, 1] : undefined,
      transports:
        mode === "replay"
          ? undefined
          : [
              { owner: leaseWorkers.original, intent: true },
              ...(mode === "unrelated" ? [{ owner: leaseWorkers.third, intent: true }] : []),
            ],
      successor:
        mode === "replay" ? undefined : { error: "operation_intent.mutation_outcome_unknown" },
      third:
        mode === "third"
          ? { error: "operation_intent.mutation_outcome_unknown" }
          : mode === "unrelated"
            ? { value: undefined }
            : undefined,
      original: mode === "replay" ? undefined : { error: "agent_work.pr_actor_lease_lost" },
    };
  },
  driver: observeInFlightHandoff,
  check: (_plan, trace, expected) => {
    const find = (name: string) => trace.find((entry) => entry.checkpoint === name)?.value;
    return (
      differs("transports", onceLaw, find("transports"), expected.transports) ??
      differs("replay", onceLaw, find("replay"), expected.replay) ??
      differs("successor result", onceLaw, find("successor result"), expected.successor) ??
      differs("third result", onceLaw, find("third result"), expected.third) ??
      differs("original result", onceLaw, find("original result"), expected.original) ??
      pass
    );
  },
  calibrations: [
    {
      name: "successor also sends the same effect",
      law: onceLaw,
      history: { constructed: "one successor finds unresolved acceptance" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "transports"
            ? {
                ...entry,
                value: [
                  { owner: leaseWorkers.original, intent: true },
                  { owner: leaseWorkers.successor, intent: true },
                ],
              }
            : entry,
        ),
    },
    {
      name: "transport begins before the intent exists",
      law: onceLaw,
      history: { constructed: "one successor finds unresolved acceptance" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "transports"
            ? { ...entry, value: [{ owner: leaseWorkers.original, intent: false }] }
            : entry,
        ),
    },
  ],
});

const blockingScopeLaw = "retained intents block only their scope";
const blockingScopeHistory = fc.record({
  scenario: fc.constantFrom(
    "different work type",
    "same type pending",
    "retained result",
    "non-terminal resolution",
    "terminal resolution",
  ),
});

oracleProperty({
  id: "pr-actor-blocking-scope",
  owns: [
    "src/agentWork/operationIntentRepository.ts#findBlockingMutationIntent",
    "src/agentWork/publishOnce.ts#publishOnce",
  ],
  law: {
    statement:
      "For every publish, a foreign intent blocks the caller only when it shares the resource key and work type, carries no retained result, and either started a send or resolved its unknown outcome terminally on the exact operation key.",
    authority:
      "docs/agent-work-ops.md: terminal unknown acceptance blocks the exact operation key across lease handoffs on the same resource and work type while the intent is retained; an unrelated key is not blocked after resolution.",
    limits:
      "One caller work item and one foreign work item on one resource key, with a live caller lease; no multi-client lock races.",
  },
  histories: {
    arbitrary: blockingScopeHistory,
    runs: 25,
    fixedSeeds: [725443],
    bases: 2,
    states: [
      "different work type",
      "same type pending",
      "retained result",
      "non-terminal resolution",
      "terminal resolution",
    ],
    constructed: [
      {
        name: "a description intent on the same resource",
        enters: ["different work type"],
        build: (base) => ({ ...base, scenario: "different work type" }),
      },
      {
        name: "a same-type pending intent under a live caller lease",
        enters: ["same type pending"],
        build: (base) => ({ ...base, scenario: "same type pending" }),
      },
      {
        name: "a sibling intent that already holds a result",
        enters: ["retained result"],
        build: (base) => ({ ...base, scenario: "retained result" }),
      },
      {
        name: "an unknown outcome without a terminal resolution",
        enters: ["non-terminal resolution"],
        build: (base) => ({ ...base, scenario: "non-terminal resolution" }),
      },
      {
        name: "a terminal unknown on the exact key",
        enters: ["terminal resolution"],
        build: (base) => ({ ...base, scenario: "terminal resolution" }),
      },
    ],
  },
  // Only a same-type retained intent stops the caller: a pending mutating send,
  // or a terminal unknown on the caller's own operation key. A stashed result
  // makes the intent recoverable, and a non-terminal resolution is not a
  // barrier. A blocked pending intent is itself resolved to terminal unknown.
  model: ({ scenario }) => {
    const blocked = scenario === "same type pending" || scenario === "terminal resolution";
    return {
      caller: blocked ? { error: "operation_intent.mutation_outcome_unknown" } : { value: "sent" },
      transports: blocked ? 0 : 1,
      foreign:
        scenario === "non-terminal resolution"
          ? { status: "outcome_unknown", resolution: "deferred" }
          : blocked
            ? { status: "outcome_unknown", resolution: "terminal" }
            : { status: "pending", resolution: null },
    };
  },
  driver: observeBlockingScope,
  check: (_plan, trace, expected) => {
    const find = (name: string) => trace.find((entry) => entry.checkpoint === name)?.value;
    return (
      differs("caller", blockingScopeLaw, find("caller"), expected.caller) ??
      differs("transports", blockingScopeLaw, find("transports"), expected.transports) ??
      differs("foreign intent", blockingScopeLaw, find("foreign intent"), expected.foreign) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a foreign work type still blocks the caller",
      law: blockingScopeLaw,
      history: { constructed: "a description intent on the same resource" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "caller"
            ? { ...entry, value: { error: "operation_intent.mutation_outcome_unknown" } }
            : entry,
        ),
    },
    {
      name: "a retained result still blocks its retry",
      law: blockingScopeLaw,
      history: { constructed: "a sibling intent that already holds a result" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "caller"
            ? { ...entry, value: { error: "operation_intent.mutation_outcome_unknown" } }
            : entry,
        ),
    },
    {
      name: "a non-terminal resolution blocks the exact key",
      law: blockingScopeLaw,
      history: { constructed: "an unknown outcome without a terminal resolution" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "caller"
            ? { ...entry, value: { error: "operation_intent.mutation_outcome_unknown" } }
            : entry,
        ),
    },
  ],
});

const refusalLaw = "a pre-transport refusal keeps the intent retryable";
const refusalHistory = fc.record({
  scenario: fc.constantFrom(
    "cancel after intent armed",
    "cancel after send armed",
    "lease lost at confirmation",
  ),
});

oracleProperty({
  id: "pr-actor-pre-transport-refusal",
  owns: [
    "src/github/prSurfaceMutation.ts#withPrSurfaceMutationBoundary",
    "src/agentWork/leasedExecution.ts#createLeaseMutationBoundary",
    "src/agentWork/publishOnce.ts#publishOnce",
  ],
  law: {
    statement:
      "For every leased mutation refused before transport entry, the durable intent ends retryable as failed, never outcome unknown, and a later attempt can send the effect once.",
    authority:
      "docs/topology.md: a visible cancellation blocks new output, and a request in flight cannot be withdrawn. docs/agent-work-ops.md: a local gate failure before delegation may return an intent to the retryable failed state; terminal unknown blocks the exact key across handoffs.",
    limits:
      "An abort after the mutating marker and after the send marker, and a lease lost at the final confirmation; no in-flight transport or provider response.",
  },
  histories: {
    arbitrary: refusalHistory,
    runs: 25,
    fixedSeeds: [725443],
    bases: 2,
    states: ["cancel after intent armed", "cancel after send armed", "lease lost at confirmation"],
    constructed: [
      {
        name: "the signal aborts after the intent is armed",
        enters: ["cancel after intent armed"],
        build: (base) => ({ ...base, scenario: "cancel after intent armed" }),
      },
      {
        name: "the signal aborts after the send marker",
        enters: ["cancel after send armed"],
        build: (base) => ({ ...base, scenario: "cancel after send armed" }),
      },
      {
        name: "the lease lapses at the final confirmation",
        enters: ["lease lost at confirmation"],
        build: (base) => ({ ...base, scenario: "lease lost at confirmation" }),
      },
    ],
  },
  // Neither refusal reached transport, so the intent is a local failure and the
  // retry is a first send. The error keeps the reason the gate raised.
  model: ({ scenario }) => ({
    first: {
      error:
        scenario === "lease lost at confirmation"
          ? "agent_work.pr_actor_lease_lost"
          : "agent_work.execution_aborted",
    },
    transports: [],
    intent: { status: "failed", errorCode: "operation_intent.mutation_failed" },
    retry: { value: scenario === "cancel after intent armed" ? "sent" : undefined },
    retryTransports: ["reviewed"],
    retriedIntent: { status: "reconciled" },
  }),
  driver: observePreTransportRefusal,
  check: (_plan, trace, expected) => {
    const find = (name: string) => trace.find((entry) => entry.checkpoint === name)?.value;
    return (
      differs("first", refusalLaw, find("first"), expected.first) ??
      differs("transports", refusalLaw, find("transports"), expected.transports) ??
      differs("intent", refusalLaw, find("intent"), expected.intent) ??
      differs("retry", refusalLaw, find("retry"), expected.retry) ??
      differs("retry transports", refusalLaw, find("retry transports"), expected.retryTransports) ??
      differs("retried intent", refusalLaw, find("retried intent"), expected.retriedIntent) ??
      pass
    );
  },
  calibrations: [
    {
      name: "a refused send is recorded as an unknown outcome",
      law: refusalLaw,
      history: { constructed: "the signal aborts after the send marker" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "intent"
            ? {
                ...entry,
                value: {
                  status: "outcome_unknown",
                  errorCode: "operation_intent.mutation_outcome_unknown",
                },
              }
            : entry,
        ),
    },
    {
      name: "an armed intent refused before send is recorded as unknown",
      law: refusalLaw,
      history: { constructed: "the signal aborts after the intent is armed" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "intent"
            ? {
                ...entry,
                value: {
                  status: "outcome_unknown",
                  errorCode: "operation_intent.mutation_outcome_unknown",
                },
              }
            : entry,
        ),
    },
    {
      name: "the retry cannot send after a refusal",
      law: refusalLaw,
      history: { constructed: "the lease lapses at the final confirmation" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "retry"
            ? { ...entry, value: { error: "operation_intent.mutation_outcome_unknown" } }
            : entry,
        ),
    },
  ],
});

const fencedWriteLaw = "expired owner cannot record completion";
const fenceHistory = fc.record({
  cut: fc.constantFrom("already stale", "between check and SQL"),
});

oracleProperty({
  id: "pr-actor-no-stale-durable-write",
  owns: [
    "src/agentWork/publishOnce.ts#recordPublishStep",
    "src/agentWork/fencedWrite.ts#fencedWrite",
  ],
  law: {
    statement:
      "For every completion write whose lease expired before the write, the caller receives lease loss and no completion is durable.",
    authority:
      "docs/oracles.md: an old generation cannot write under the replacement; the authored expiry-fence control.",
    limits: "A review summary completion insert; the two cuts do not cover all update races.",
  },
  histories: {
    arbitrary: fenceHistory,
    runs: 25,
    fixedSeeds: [725443],
    bases: 2,
    states: ["already stale", "between check and SQL"],
    constructed: [
      {
        name: "expiry before the write preflight",
        enters: ["already stale"],
        build: (base) => ({ ...base, cut: "already stale" }),
      },
      {
        name: "expiry after preflight but before SQL",
        enters: ["between check and SQL"],
        build: (base) => ({ ...base, cut: "between check and SQL" }),
      },
    ],
  },
  // Both cuts reach the write with zero authority. Nothing may become durable.
  model: () => ({ record: null, result: { error: "agent_work.pr_actor_lease_lost" } }),
  driver: observeStaleWrite,
  check: (_plan, trace, expected) => {
    const find = (name: string) => trace.find((entry) => entry.checkpoint === name)?.value;
    return (
      differs("durable record", fencedWriteLaw, find("durable record"), expected.record) ??
      differs("record result", fencedWriteLaw, find("record result"), expected.result) ??
      pass
    );
  },
  calibrations: [
    {
      name: "broken fence admits the previous owner",
      law: fencedWriteLaw,
      history: { constructed: "expiry after preflight but before SQL" },
      driver: (plan, observe) => observeStaleWrite(plan, observe, true),
    },
  ],
});
const cancellationLaw = "visible cancellation prevents send";

oracleProperty({
  id: "lease-visible-cancellation",
  owns: ["src/github/prSurfaceMutation.ts#withPrSurfaceMutationBoundary"],
  law: {
    statement:
      "For every leased label mutation, cancellation visible before transport entry prevents the call; cancellation after entry cannot retract it.",
    authority:
      "docs/topology.md: Leased work reads cancellation immediately before each mutation. A visible cancellation blocks new output. A request in flight cannot be withdrawn.",
    limits:
      "The controlled surface supplies the local cancellation signal. The remote transport and durable cancellation-poll delay are outside this law.",
  },
  histories: {
    arbitrary: cancellationHistory,
    runs: 25,
    fixedSeeds: [725443],
    states: ["already aborted", "abort during confirmation", "abort after entry", "not aborted"],
    // Each schedule fixes the event ordering but keeps the actual label generated.
    constructed: [
      {
        name: "before calling the surface",
        enters: ["already aborted"],
        build: (base) => ({ ...base, cancellation: "before" }),
      },
      {
        name: "at the lease-read await",
        enters: ["abort during confirmation"],
        build: (base) => ({ ...base, cancellation: "confirming" }),
      },
      {
        name: "in the transport",
        enters: ["abort after entry"],
        build: (base) => ({ ...base, cancellation: "sent" }),
      },
      {
        name: "without cancellation",
        enters: ["not aborted"],
        build: (base) => ({ ...base, cancellation: "never" }),
      },
    ],
  },
  // The send is owed exactly when the abort is absent or later than entry.
  model: ({ cancellation, label }) => {
    const maySend = cancellation === "never" || cancellation === "sent";
    return { calls: maySend ? [[label]] : [], fulfilled: maySend };
  },
  // Call the real wrapper. Only the lease read and transport are controlled.
  driver: async ({ cancellation, label }, observe) => {
    const controller = new AbortController();
    const calls: Array<readonly string[]> = [];
    if (cancellation === "before") {
      controller.abort();
      observe("reach", "already aborted");
    }
    const surface = withPrSurfaceMutationBoundary(
      {
        async setLabels(labels: readonly string[]) {
          calls.push(labels);
          if (cancellation === "sent") {
            controller.abort();
            observe("reach", "abort after entry");
          }
          if (cancellation === "never") observe("reach", "not aborted");
          await Promise.resolve();
        },
      } as PrSurface,
      {
        signal: controller.signal,
        run: (_mutation, send) => send(),
        async confirmLeaseHeld() {
          await Promise.resolve();
          if (cancellation === "confirming") {
            controller.abort();
            observe("reach", "abort during confirmation");
          }
        },
      },
    );

    const fulfilled = await surface.setLabels([label]).then(
      () => true,
      () => false,
    );
    observe("surface settled", { calls, fulfilled });
  },
  // Compare the call list, not just the settled result. A rejected call can
  // still have reached GitHub.
  check: (_plan, trace, expected) =>
    differs(
      "surface settled",
      cancellationLaw,
      trace.find((entry) => entry.checkpoint === "surface settled")?.value,
      expected,
    ) ?? pass,
  calibrations: [
    {
      name: "already aborted surface still sends",
      law: cancellationLaw,
      history: { constructed: "before calling the surface" },
      corrupt: (trace, { label }) =>
        trace.map((entry) =>
          entry.checkpoint === "surface settled"
            ? { ...entry, value: { calls: [[label]], fulfilled: false } }
            : entry,
        ),
    },
  ],
});
