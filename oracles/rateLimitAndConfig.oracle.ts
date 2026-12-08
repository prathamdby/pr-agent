/**
 * This oracle owns permission to retry a GitHub mutation after a failed write,
 * per-run rate-limit gating at request and tool boundaries, and the feature
 * modes accepted by startup.
 *
 * ```ts
 * isKnownNoAcceptanceMutationError({ status: 401 }) // → true
 * isKnownNoAcceptanceMutationError({ status: 403, accepted: true }) // → false
 * isDefinitelyNoAcceptanceReviewError({ status: 503, message: "Line could not be resolved" }) // → false
 * noteRateLimitRetryExhausted("secondary") // → opens on the third consecutive exhaustion
 * shouldShortCircuitGithubTool("publish_summary") // → false, even while open
 * readFeatures() // → review defaults to approval; manual with every_push is rejected
 * ```
 *
 * For every caught mutation failure in the covered transport shapes, only
 * proven nonacceptance permits retry. Acceptance anywhere in the error
 * overrides rejection evidence: a failed response can still describe a write
 * that landed. Authority: docs/agent-work-ops.md, GitHub publish recovery and
 * Review-thread resolution denial; TASK-3's acceptance-evidence decision.
 * A review can recover from recognized line rejection text on HTTP 422,
 * but the same words on a network or server failure cannot authorize a
 * second publication, even if an outer error claims 422. Both immediate
 * anchor repair and durable retry owe
 * that distinction before making another call.
 *
 * For every local run, three consecutive exhausted requests latch the circuit;
 * success clears the failure count, not that latch. Only nonessential GitHub
 * tools are blocked, and a sibling async context keeps its own state even for
 * the same installation. A run that starts inside a shared cooldown gates
 * only until its deadline; a local trip calls its own notification once and
 * publishes the installation circuit best-effort. Authority: the local and
 * shared circuit tests, operations.md's rate-limit section, and TASK-3.
 *
 * For every startup configuration, docs/features.md defines the accepted
 * feature domains and defaults, including the invalid manual/every_push pair.
 * Mode parsing is observed at the feature slice, not at webhook dispatch.
 * The circuit drivers use controlled clocks and callbacks; the shared driver
 * supplies pool responses, without testing PostgreSQL or any live provider.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import type { Pool } from "pg";
import { vi } from "vitest";
import { openRunRateLimitCircuit } from "../src/agent/runtime/rateLimitCircuit.ts";
import { AppError } from "../src/errors/appError.ts";
import * as evlog from "../src/evlog.ts";
import { isKnownNoAcceptanceMutationError } from "../src/github/mutationErrorContract.ts";
import {
  createRateLimitCircuit,
  ESSENTIAL_GITHUB_TOOL_NAMES,
  getActiveRateLimitCircuit,
  GITHUB_API_TOOL_NAMES,
  noteGithubRequestSuccess,
  noteRateLimitRetryExhausted,
  RATE_LIMIT_CIRCUIT_THRESHOLD,
  runWithRateLimitCircuit,
  shouldShortCircuitGithubTool,
  wrapExecutorsWithRateLimitCircuit,
} from "../src/github/rateLimitCircuit.ts";
import {
  isDefinitelyNoAcceptanceReviewError,
  isInlineAnchorPublishError,
  isLineResolutionPublishError,
  lineResolutionPublishErrorHint,
  publicationAttemptRejected,
} from "../src/github/reviewErrors.ts";
import type { PrSurface } from "../src/github/prSurface.ts";
import { publishInlineReviewComments } from "../src/review/placement/reviewInlinePublish.ts";
import type { InlinePlacement } from "../src/review/placement/reviewDiffPlacement.ts";
import type { ReviewFinding } from "../src/review/reviewSchema.ts";
import * as featureModes from "../src/settings/featureModes.ts";
import { readFeatures } from "../src/settings/slices/features.ts";

type Generated<A> = A extends fc.Arbitrary<infer T> ? T : never;

const mutationLaw = "only proven nonacceptance permits retry";
const clientRejections = new Set([400, 401, 403, 404]);
const mutationHistory = fc.record({
  source: fc.constantFrom(
    "http",
    "timeout",
    "network",
    "typed denial",
    "contradictory denial",
    "unproven denial",
    "inline anchor",
    "wrapped inline anchor",
    "duplicate anchor",
    "mixed validation",
    "primitive",
    "null",
  ),
  status: fc.oneof(
    fc.constantFrom(400, 401, 403, 404, 408, 409, 422, 429, 500, 503, "403", undefined),
    fc.integer({ min: 100, max: 599 }),
  ),
  nestedStatus: fc.boolean(),
  negative: fc.constantFrom("none", "error", "response", "response data"),
  positive: fc.constantFrom(
    "none",
    "error",
    "error data",
    "response",
    "response data",
    "cause",
    "cause response data",
  ),
  causeDepth: fc.integer({ min: 1, max: 8 }),
  negativeMarker: fc.constantFrom("accepted", "mutationAccepted"),
  positiveMarker: fc.constantFrom("accepted", "mutationAccepted"),
});
type MutationHistory = Generated<typeof mutationHistory>;

const mutationCases = [
  ["client rejection", { source: "http", status: 403, negative: "none", positive: "none" }],
  [
    "accepted HTTP rejection",
    {
      source: "http",
      status: 403,
      negative: "none",
      positive: "error",
      positiveMarker: "accepted",
    },
  ],
  [
    "conflicting markers",
    {
      source: "http",
      status: undefined,
      negative: "error",
      negativeMarker: "accepted",
      positive: "response data",
      positiveMarker: "mutationAccepted",
    },
  ],
  [
    "accepted cause",
    {
      source: "http",
      status: 401,
      negative: "none",
      positive: "cause response data",
      causeDepth: 8,
    },
  ],
  [
    "accepted flattened data",
    { source: "http", status: 404, negative: "none", positive: "error data" },
  ],
  [
    "explicit rejection marker",
    { source: "http", status: undefined, negative: "response", positive: "none" },
  ],
  ["transport timeout", { source: "timeout", negative: "none", positive: "none" }],
  ["server failure", { source: "http", status: 503, negative: "none", positive: "none" }],
  ["typed denial", { source: "typed denial", negative: "none", positive: "none" }],
  ["accepted typed denial", { source: "typed denial", negative: "none", positive: "response" }],
  [
    "conflicting denial context",
    { source: "contradictory denial", negative: "none", positive: "none" },
  ],
  ["unproven denial", { source: "unproven denial", negative: "none", positive: "none" }],
  [
    "structured anchor rejection",
    { source: "wrapped inline anchor", negative: "none", positive: "none" },
  ],
  [
    "accepted anchor rejection",
    { source: "inline anchor", negative: "none", positive: "response data" },
  ],
  ["mixed anchor validation", { source: "mixed validation", negative: "none", positive: "none" }],
  ["duplicate validation", { source: "duplicate anchor", negative: "none", positive: "none" }],
] as const satisfies readonly (readonly [string, Partial<MutationHistory>])[];

function mutationFixture(plan: MutationHistory) {
  const {
    source,
    status,
    nestedStatus,
    negative,
    positive,
    negativeMarker,
    positiveMarker,
    causeDepth,
  } = plan;
  if (source === "primitive") return "Bad credentials";
  if (source === "null") return null;
  const error = (
    source === "typed denial" || source === "unproven denial" || source === "contradictory denial"
      ? new AppError({
          domain: "github",
          kind: "review_thread_resolution_denied",
          message: "Thread resolution denied",
          context:
            source === "unproven denial"
              ? {}
              : {
                  mutationAccepted: false,
                  ...(source === "contradictory denial" ? { accepted: true } : {}),
                },
        })
      : source === "timeout" || source === "network"
        ? Object.assign(new Error("No response"), {
            code: source === "timeout" ? "ETIMEDOUT" : "ECONNRESET",
          })
        : new Error("GitHub request rejected")
  ) as Error & Record<string, unknown>;
  const response: Record<string, unknown> = {};
  const data: Record<string, unknown> = {};
  if (source === "http" && status !== undefined) {
    (nestedStatus ? response : error).status = status;
  }
  if (
    source === "inline anchor" ||
    source === "wrapped inline anchor" ||
    source === "duplicate anchor" ||
    source === "mixed validation"
  ) {
    response.status = 422;
    const entry = {
      code: source === "duplicate anchor" ? "already_exists" : "custom",
      resource: "PullRequestReview",
      message: "Line could not be resolved",
    };
    data.errors =
      source === "mixed validation"
        ? [entry, { ...entry, message: "Unexpected validation failure" }]
        : [entry];
  }
  if (negative !== "none") {
    ({ error, response, "response data": data })[negative][negativeMarker] = false;
  }
  const errorData: Record<string, unknown> = {};
  const causeData: Record<string, unknown> = {};
  const cause: Record<string, unknown> = { response: { data: causeData } };
  if (positive !== "none") {
    ({
      error,
      "error data": errorData,
      response,
      "response data": data,
      cause,
      "cause response data": causeData,
    })[positive][positiveMarker] = true;
  }
  if (positive === "error data") error.data = errorData;
  if (Object.keys(data).length > 0) response.data = data;
  if (Object.keys(response).length > 0) error.response = response;
  if (positive === "cause" || positive === "cause response data") {
    let chain: unknown = cause;
    for (let depth = 1; depth < causeDepth; depth += 1) {
      chain = new Error("Wrapped failure", { cause: chain });
    }
    error.cause = chain;
  }
  return source === "wrapped inline anchor" ? new Error("Wrapper", { cause: error }) : error;
}

oracleProperty({
  id: "github-mutation-retry-evidence",
  owns: ["src/github/mutationErrorContract.ts"],
  law: {
    statement:
      "For every caught GitHub mutation failure, retry requires proven nonacceptance and no positive acceptance evidence anywhere in the covered error.",
    authority:
      "docs/agent-work-ops.md: GitHub publish recovery and Review-thread resolution denial; TASK-3 requires positive acceptance evidence to dominate.",
    limits:
      "Ordinary error objects, status and response shapes, acceptance markers and up to eight wrapped causes; no remote provider behavior or duplicate-send enforcement.",
  },
  histories: {
    arbitrary: mutationHistory,
    runs: 100,
    fixedSeeds: [743125],
    states: mutationCases.map(([name]) => name),
    // Source, placement, and marker spelling vary separately. Numeric status
    // does not follow from error text or a string that looks like a status.
    constructed: mutationCases.map(([name, overrides]) => ({
      name,
      enters: [name],
      build: (base: MutationHistory) => ({ ...base, ...overrides }),
    })),
  },
  // Judge the facts the history supplied, not how production parses the error.
  model: ({ source, positive, negative, status }) => {
    if (
      source === "primitive" ||
      source === "null" ||
      source === "contradictory denial" ||
      positive !== "none"
    )
      return false;
    return (
      negative !== "none" ||
      source === "typed denial" ||
      source === "inline anchor" ||
      source === "wrapped inline anchor" ||
      (source === "http" && typeof status === "number" && clientRejections.has(status))
    );
  },
  driver: (plan, observe) => {
    const error = mutationFixture(plan);
    for (const [name, fields] of mutationCases) {
      if (
        Object.entries(fields).every(([key, value]) => plan[key as keyof MutationHistory] === value)
      ) {
        observe("reach", name);
      }
    }
    observe("retry permitted", isKnownNoAcceptanceMutationError(error));
  },
  check: (_plan, trace, expected) =>
    differs(
      "retry permitted",
      mutationLaw,
      trace.find(({ checkpoint }) => checkpoint === "retry permitted")?.value,
      expected,
    ) ?? pass,
  calibrations: [
    {
      name: "accepted mutation marked retryable",
      law: mutationLaw,
      history: { constructed: "conflicting markers" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "retry permitted" ? { ...entry, value: true } : entry,
        ),
    },
  ],
});

const reviewRetryLaw =
  "review anchor text cannot override missing or contradictory rejection evidence";
const reviewMessages = {
  line: "Line could not be resolved",
  invalid: "Pull request review thread line is invalid",
  outside: "It must be part of the diff",
  path: "Path could not be resolved",
  unrelated: "The review could not be completed",
} as const;
const textOnlyLineRejections = new Set(["line", "invalid", "outside"]);
const reviewRetryHistory = fc.record({
  status: fc.constantFrom(
    undefined,
    200,
    302,
    400,
    401,
    403,
    404,
    408,
    409,
    422,
    429,
    500,
    502,
    503,
    504,
    "422",
  ),
  nestedStatus: fc.boolean(),
  conflictingResponse: fc.boolean(),
  text: fc.constantFrom<keyof typeof reviewMessages>(
    "line",
    "invalid",
    "outside",
    "path",
    "unrelated",
  ),
  accepted: fc.constantFrom("none", "error", "response data", "cause"),
  rejected: fc.boolean(),
  structuredAnchor: fc.boolean(),
  timeout: fc.boolean(),
});
type ReviewRetryHistory = Generated<typeof reviewRetryHistory>;
const reviewRetryCases = [
  [
    "accepted 503 with line text",
    { status: 503, text: "line", accepted: "error", rejected: false, structuredAnchor: false },
  ],
  [
    "server response repeats line text",
    {
      status: 502,
      nestedStatus: true,
      text: "line",
      accepted: "none",
      rejected: false,
      structuredAnchor: false,
    },
  ],
  [
    "wire 503 contradicts outer 422 text",
    {
      status: 422,
      conflictingResponse: true,
      text: "line",
      accepted: "none",
      rejected: false,
      structuredAnchor: false,
    },
  ],
  [
    "accepted 422 contradicts line text",
    {
      status: 422,
      text: "line",
      accepted: "response data",
      rejected: false,
      structuredAnchor: false,
    },
  ],
  [
    "accepted cause contradicts line text",
    { status: 422, text: "line", accepted: "cause", rejected: false, structuredAnchor: true },
  ],
  [
    "timeout repeats line text",
    {
      status: undefined,
      text: "line",
      accepted: "none",
      rejected: false,
      structuredAnchor: false,
      timeout: true,
    },
  ],
  [
    "rate limit repeats line text",
    { status: 429, text: "line", accepted: "none", rejected: false, structuredAnchor: false },
  ],
  [
    "numeric string is not status evidence",
    { status: "422", text: "line", accepted: "none", rejected: false, structuredAnchor: false },
  ],
  [
    "line text matched by HTTP 422",
    {
      status: 422,
      conflictingResponse: false,
      text: "line",
      accepted: "none",
      rejected: false,
      structuredAnchor: false,
    },
  ],
  [
    "structured path anchor",
    { status: 422, text: "path", accepted: "none", rejected: false, structuredAnchor: true },
  ],
  [
    "client rejection does not invite anchor repair",
    { status: 401, text: "line", accepted: "none", rejected: false, structuredAnchor: false },
  ],
] as const satisfies readonly (readonly [string, Partial<ReviewRetryHistory>])[];

oracleProperty({
  id: "github-review-retry-evidence",
  owns: [
    "src/github/reviewErrors.ts#isDefinitelyNoAcceptanceReviewError",
    "src/github/reviewErrors.ts#isInlineAnchorPublishError",
    "src/github/reviewErrors.ts#isLineResolutionPublishError",
  ],
  law: {
    statement:
      "For every inline review failure, positive acceptance prevents both anchor repair and durable retry, and recognized anchor text alone requires a 422 response to authorize either.",
    authority:
      "TASK-3 explicitly requires acceptance and non-422 statuses to veto text-only repair; test/reviewPublishRetry.test.ts documents the bare line 422 and structured anchor 422 cases.",
    limits:
      "Structured path proof or supported line messages, direct or nested status (including conflicting numeric status for text-only errors), and explicit acceptance markers; downstream recovery records are outside this law.",
  },
  histories: {
    arbitrary: reviewRetryHistory,
    runs: 100,
    fixedSeeds: [743130],
    states: reviewRetryCases.map(([name]) => name),
    constructed: reviewRetryCases.map(([name, fields]) => ({
      name,
      enters: [name],
      build: (base: ReviewRetryHistory) => ({ ...base, ...fields }),
    })),
  },
  // Text identifies an anchor hint; it becomes rejection evidence only
  // alongside a numeric 422, and never beats proof that the write landed.
  model: ({ text, status, accepted, rejected, structuredAnchor, conflictingResponse }) => {
    const line = textOnlyLineRejections.has(text);
    const noAcceptance = accepted === "none";
    const inline =
      noAcceptance && status === 422 && (structuredAnchor || (line && !conflictingResponse));
    return {
      line,
      inline,
      durable:
        inline ||
        (noAcceptance &&
          (rejected || (typeof status === "number" && clientRejections.has(status)))),
    };
  },
  driver: (plan, observe) => {
    const {
      status,
      nestedStatus,
      text,
      accepted,
      rejected,
      structuredAnchor,
      timeout,
      conflictingResponse,
    } = plan;
    const mismatched = status === 422 && conflictingResponse && !structuredAnchor;
    const error = {
      message: reviewMessages[text],
      ...((mismatched || !nestedStatus) && status !== undefined ? { status } : {}),
      ...(timeout && status === undefined ? { code: "ETIMEDOUT" } : {}),
      ...(accepted === "error" ? { accepted: true } : rejected ? { accepted: false } : {}),
      ...(accepted === "cause" ? { cause: { response: { accepted: true } } } : {}),
      response: {
        ...(mismatched ? { status: 503 } : nestedStatus && status !== undefined ? { status } : {}),
        data: {
          ...(accepted === "response data" ? { mutationAccepted: true } : {}),
          ...(structuredAnchor
            ? {
                errors: [
                  { resource: "PullRequestReview", code: "custom", message: reviewMessages.path },
                ],
              }
            : {}),
        },
      },
    };
    for (const [name, fields] of reviewRetryCases) {
      if (
        Object.entries(fields).every(
          ([key, value]) => plan[key as keyof ReviewRetryHistory] === value,
        )
      ) {
        observe("reach", name);
      }
    }
    observe("review retry decision", {
      line: isLineResolutionPublishError(error),
      inline: isInlineAnchorPublishError(error),
      durable: isDefinitelyNoAcceptanceReviewError(error),
    });
  },
  check: (_plan, trace, expected) =>
    observeCheck(trace, "review retry decision", reviewRetryLaw, expected) ?? pass,
  calibrations: [
    {
      name: "server failure is treated as a rejected anchor",
      law: reviewRetryLaw,
      history: { constructed: "server response repeats line text" },
      corrupt: (trace) =>
        replaceObservation(trace, "review retry decision", {
          line: true,
          inline: true,
          durable: true,
        }),
    },
  ],
});

const publicationGateLaw =
  "a failed publication is settled as rejected only when its nonacceptance is proven";
const publicationFamilies = [
  "lease lost",
  "outcome unknown",
  "mutation failed",
  "cancelled run",
  "accepted mutation",
  "line rejection 422",
  "server failure",
  "client rejection",
  "unrelated app error",
  "plain error",
] as const;
type PublicationFamily = (typeof publicationFamilies)[number];
const durableFamilies = new Set<PublicationFamily>(["line rejection 422", "client rejection"]);
const neverRejectedFamilies = new Set<PublicationFamily>([
  "lease lost",
  "outcome unknown",
  "cancelled run",
]);
const publicationHints = [
  "none",
  "path and line",
  "original line",
  "numeric string",
  "path only",
  "null line",
  "unusable fields",
] as const;
type PublicationHint = (typeof publicationHints)[number];
const publicationGateHistory = fc.record({
  family: fc.constantFrom(...publicationFamilies),
  hint: fc.constantFrom(...publicationHints),
  hintPlace: fc.constantFrom(
    "error" as const,
    "cause" as const,
    "deep cause" as const,
    "at bound" as const,
    "too deep" as const,
    "cyclic cause" as const,
  ),
  cause: fc.constantFrom("none" as const, "rejection" as const, "primitive" as const),
});
type PublicationGateHistory = Generated<typeof publicationGateHistory>;
const publicationGateCases = [
  ["lease lost", { family: "lease lost", hint: "path and line" }],
  ["outcome unknown", { family: "outcome unknown", hint: "path and line" }],
  ["mutation failed", { family: "mutation failed", hint: "path and line" }],
  ["cancelled run", { family: "cancelled run", hint: "path and line" }],
  ["accepted mutation", { family: "accepted mutation", hint: "path and line" }],
  ["line rejection 422", { family: "line rejection 422", hint: "path and line" }],
  ["server failure", { family: "server failure", hint: "path and line" }],
  ["client rejection", { family: "client rejection", hint: "path and line" }],
  ["plain error", { family: "plain error", hint: "path and line" }],
  ["hint at cause", { family: "server failure", hintPlace: "cause" }],
  ["hint from original line", { family: "line rejection 422", hint: "original line" }],
  ["hint from numeric string", { family: "line rejection 422", hint: "numeric string" }],
  ["hint names only a path", { family: "line rejection 422", hint: "path only" }],
  ["unusable hint fields", { family: "line rejection 422", hint: "unusable fields" }],
  ["no hint body", { family: "line rejection 422", hint: "none" }],
  ["cyclic cause terminates", { family: "plain error", hint: "none", hintPlace: "cyclic cause" }],
  ["lease lost with a rejection cause", { family: "lease lost", cause: "rejection" }],
  ["unknown outcome with a rejection cause", { family: "outcome unknown", cause: "rejection" }],
  ["cancelled run with a rejection cause", { family: "cancelled run", cause: "rejection" }],
  ["server failure with a rejection cause", { family: "server failure", cause: "rejection" }],
  ["hint four causes down", { family: "server failure", hintPlace: "deep cause" }],
  ["hint at the cause bound", { family: "server failure", hintPlace: "at bound" }],
  ["hint below the cause bound", { family: "server failure", hintPlace: "too deep" }],
  [
    "primitive before the hint",
    { family: "server failure", cause: "primitive", hintPlace: "cause" },
  ],
  ["hint on a cyclic cause", { family: "server failure", hintPlace: "cyclic cause" }],
  ["unrelated app error", { family: "unrelated app error" }],
  ["null line is not a line", { family: "line rejection 422", hint: "null line" }],
] as const satisfies readonly (readonly [string, Partial<PublicationGateHistory>])[];

function publicationHint(hint: PublicationHint) {
  switch (hint) {
    case "none":
      return undefined;
    case "path and line":
      return { message: "Line could not be resolved", path: "src/a.ts", line: 7 };
    case "original line":
      return { message: "Line could not be resolved", path: "src/a.ts", original_line: 7 };
    case "numeric string":
      return { message: "Line could not be resolved", path: "src/a.ts", line: "7" };
    case "path only":
      return { message: "Line could not be resolved", path: "src/a.ts" };
    case "null line":
      return { message: "Line could not be resolved", path: "src/a.ts", line: null };
    case "unusable fields":
      return { message: "Line could not be resolved", path: "", line: "abc" };
    default: {
      const unreachable: never = hint;
      return unreachable;
    }
  }
}

function publicationFailure(family: PublicationFamily) {
  switch (family) {
    case "lease lost":
      return new AppError({
        domain: "agent_work",
        kind: "pr_actor_lease_lost",
        message: "Lease lost",
      });
    case "outcome unknown":
      return new AppError({
        domain: "operation_intent",
        kind: "mutation_outcome_unknown",
        message: "Outcome unknown",
      });
    case "mutation failed":
      return new AppError({
        domain: "operation_intent",
        kind: "mutation_failed",
        message: "Mutation failed",
      });
    case "cancelled run":
      return new AppError({ domain: "agent", kind: "session_aborted", message: "Aborted" });
    case "accepted mutation":
      return Object.assign(new Error("Validation Failed"), { status: 403, accepted: true });
    case "line rejection 422":
      return Object.assign(new Error("Line could not be resolved"), { status: 422 });
    case "server failure":
      return Object.assign(new Error("Server exploded"), { status: 503 });
    case "client rejection":
      return Object.assign(new Error("Bad credentials"), { status: 400 });
    case "unrelated app error":
      return new AppError({
        domain: "config",
        kind: "missing_env",
        message: "Missing environment",
      });
    case "plain error":
      return new Error("Something else");
    default: {
      const unreachable: never = family;
      return unreachable;
    }
  }
}

function rejectionCause() {
  return Object.assign(new Error("Rejected"), {
    status: 422,
    message: "Line could not be resolved",
    response: {
      data: {
        errors: [
          { code: "custom", resource: "PullRequestReview", message: "Line could not be resolved" },
        ],
      },
    },
  });
}

function publicationGateError({ family, hint, hintPlace, cause }: PublicationGateHistory) {
  const error = publicationFailure(family) as Error & Record<string, unknown>;
  const detail = publicationHint(hint);
  const carrier = cause === "rejection" ? rejectionCause() : new Error("Hint carrier");
  const carrierTarget = carrier as Error & Record<string, unknown>;
  if (detail) {
    const holder = hintPlace === "error" || hintPlace === "cyclic cause" ? error : carrierTarget;
    holder.response = { data: { errors: [detail] } };
  }
  const leaf: unknown =
    cause === "rejection" ? carrier : cause === "primitive" ? "primitive cause" : undefined;
  if (hintPlace === "error") {
    if (leaf !== undefined) error.cause = leaf;
    return error;
  }
  carrier.cause = cause === "primitive" ? "primitive cause" : undefined;
  if (hintPlace === "cyclic cause") {
    error.cause = carrier;
    carrier.cause = carrier;
    return error;
  }
  if (hintPlace === "at bound") {
    error.cause = new Error("Wrap 4", {
      cause: new Error("Wrap 3", {
        cause: new Error("Wrap 2", { cause: new Error("Wrap 1", { cause: carrier }) }),
      }),
    });
    return error;
  }
  if (hintPlace === "too deep") {
    error.cause = new Error("Wrap 5", {
      cause: new Error("Wrap 4", {
        cause: new Error("Wrap 3", {
          cause: new Error("Wrap 2", { cause: new Error("Wrap 1", { cause: carrier }) }),
        }),
      }),
    });
    return error;
  }
  error.cause = carrier;
  if (hintPlace === "deep cause") {
    const wrapper = error.cause;
    error.cause = new Error("Wrap 3", {
      cause: new Error("Wrap 2", { cause: new Error("Wrap 1", { cause: wrapper }) }),
    });
  }
  return error;
}

oracleProperty({
  id: "github-publication-retry-gate",
  owns: [
    "src/github/reviewErrors.ts#publicationAttemptRejected",
    "src/github/reviewErrors.ts#lineResolutionPublishErrorHint",
  ],
  law: {
    statement:
      "For every failed publication, losing the lease, an unknown outcome, or a cancelled run is not a rejection; a proven failed mutation is; and an anchor hint names at most the path and line carried by a structured response body, at the error or a bounded cause.",
    authority:
      "docs/agent-work-ops.md: exact-key fail-closed recovery after an unknown outcome; TASK-3: a lost lease or unknown outcome is never settled as rejected, and a 422 body may name the failing anchor.",
    limits:
      "Structured GitHub response bodies, five cause levels, and the cancellation and app-error codes named here. A hint deeper than five causes falls back to the caller's severity order, and a cyclic cause terminates without a hint.",
  },
  histories: {
    arbitrary: publicationGateHistory,
    runs: 60,
    fixedSeeds: [743131],
    states: publicationGateCases.map(([name]) => name),
    constructed: publicationGateCases.map(([name, fields]) => ({
      name,
      enters: [name],
      build: (base: PublicationGateHistory) => ({ ...base, ...fields }),
    })),
  },
  model: ({ family, hint, hintPlace, cause }) => {
    const accepted = family === "accepted mutation";
    const durable =
      !accepted &&
      (durableFamilies.has(family) ||
        (cause === "rejection" && hintPlace !== "too deep" && hintPlace !== "at bound"));
    return {
      hint:
        hintPlace === "too deep" || hintPlace === "at bound"
          ? null
          : hint === "path and line" || hint === "original line" || hint === "numeric string"
            ? { path: "src/a.ts", line: 7 }
            : hint === "path only" || hint === "null line"
              ? { path: "src/a.ts" }
              : null,
      durable,
      rejected:
        family === "mutation failed"
          ? true
          : accepted || neverRejectedFamilies.has(family)
            ? false
            : durable,
    };
  },
  driver: (plan, observe) => {
    const error = publicationGateError(plan);
    for (const [name, fields] of publicationGateCases) {
      if (
        Object.entries(fields).every(
          ([key, value]) => plan[key as keyof PublicationGateHistory] === value,
        )
      ) {
        observe("reach", name);
      }
    }
    try {
      observe("decision", {
        hint: lineResolutionPublishErrorHint(error),
        durable: isDefinitelyNoAcceptanceReviewError(error),
        rejected: publicationAttemptRejected(error),
      });
    } catch (thrown) {
      observe("decision", {
        threw: thrown instanceof Error ? thrown.name : typeof thrown,
      });
    }
  },
  check: (_plan, trace, expected) =>
    observeCheck(trace, "decision", publicationGateLaw, expected) ?? pass,
  calibrations: [
    {
      name: "an unknown outcome is settled as rejected",
      law: publicationGateLaw,
      history: { constructed: "outcome unknown" },
      corrupt: (trace) =>
        replaceObservation(trace, "decision", {
          hint: { path: "src/a.ts", line: 7 },
          durable: false,
          rejected: true,
        }),
    },
  ],
});

const inlineAnchorLaw =
  "an anchor rejection drops the hinted line once, or the least important line when the hint is ambiguous";
const inlinePlacements = [
  { severity: "P1" as const, file: "src/a.ts", line: 1 },
  { severity: "P2" as const, file: "src/b.ts", line: 2 },
  { severity: "P3" as const, file: "src/c.ts", line: 3 },
] as const;
const inlineRetryCases = [
  ["clean publish", { failure: "clean" }],
  ["hinted anchor then success", {}],
  ["path-only hint names one line", { hint: "path only", duplicateThird: false }],
  ["line-only hint names one line", { hint: "line only" }],
  ["line-only hint names the middle line", { hint: "middle line" }],
  ["absent hint falls back to least important", { hint: "absent" }],
  ["ambiguous path falls back to least important", { hint: "path only", duplicateThird: true }],
  ["every call fails and all anchors drop", { recurrence: "every" }],
  ["server failure escapes", { failure: "server" }],
  ["accepted 422 escapes", { failure: "accepted", hint: "path and line" }],
  ["no hint body falls back", { hint: "none" }],
] as const satisfies readonly (readonly [string, Partial<InlineRetryHistory>])[];
const inlineRetryHistory = fc.record({
  hint: fc.constantFrom(
    "path and line" as const,
    "path only" as const,
    "line only" as const,
    "middle line" as const,
    "absent" as const,
    "none" as const,
  ),
  recurrence: fc.constantFrom("once" as const, "every" as const),
  failure: fc.constantFrom(
    "anchor" as const,
    "server" as const,
    "accepted" as const,
    "clean" as const,
  ),
  duplicateThird: fc.boolean(),
});
type InlineRetryHistory = Generated<typeof inlineRetryHistory>;

function inlineFinding(severity: ReviewFinding["severity"], file: string, line: number) {
  const finding: ReviewFinding = {
    severity,
    file,
    startLine: line,
    endLine: line,
    title: `${severity} issue`,
    detail: "detail",
    fixPrompt: "fix",
  };
  return finding;
}

function inlineAttempts(duplicateThird: boolean) {
  const third = inlinePlacements[2];
  const targets = [
    inlinePlacements[0],
    inlinePlacements[1],
    duplicateThird ? { ...third, file: "src/b.ts" } : third,
  ];
  const attempts: InlinePlacement[] = targets.map(({ severity, file, line }) => ({
    finding: inlineFinding(severity, file, line),
    inlineLine: line,
    inlinePosted: true,
  }));
  const skipped: InlinePlacement = {
    finding: inlineFinding("P0", "src/d.ts", 4),
    inlineLine: 4,
    inlinePosted: false,
  };
  return [...attempts, skipped];
}

function inlineHint(hint: InlineRetryHistory["hint"]) {
  switch (hint) {
    case "path and line":
      return { path: "src/b.ts", line: 2 };
    case "path only":
      return { path: "src/b.ts" };
    case "line only":
      return { line: 3 };
    case "middle line":
      return { line: 2 };
    case "absent":
      return { path: "src/zzz.ts", line: 9 };
    case "none":
      return undefined;
    default: {
      const unreachable: never = hint;
      return unreachable;
    }
  }
}

function inlineError(hint: InlineRetryHistory["hint"], failure: InlineRetryHistory["failure"]) {
  if (failure === "server") return Object.assign(new Error("Server exploded"), { status: 500 });
  if (failure === "clean") return new Error("No failure");
  if (failure === "accepted") {
    return Object.assign(new Error("Validation Failed"), { status: 422, accepted: true });
  }
  const detail = inlineHint(hint);
  return {
    status: 422,
    message: "Line could not be resolved",
    response: {
      data: detail ? { errors: [{ message: "Line could not be resolved", ...detail }] } : {},
    },
  };
}

const inlineLabel = ({ finding, inlineLine, inlinePosted }: InlinePlacement) =>
  `${finding.file}:${inlineLine}:${inlinePosted}`;

const inlineComments = (list: readonly InlinePlacement[]) =>
  list.map(
    (placement) =>
      `${placement.finding.file}:${String(placement.inlineLine)}:RIGHT:${placement.finding.title}`,
  );

const droppedLabel = ({ finding, inlineLine }: InlinePlacement) =>
  `${finding.file}:${inlineLine}:false`;

function inlinePrediction({ hint, recurrence, failure, duplicateThird }: InlineRetryHistory) {
  const hintFields = inlineHint(hint);
  let remaining = inlineAttempts(duplicateThird).filter(
    (placement) => placement.inlinePosted && placement.inlineLine != null,
  );
  const calls: unknown[] = [];
  const dropped: string[] = [];
  const escaped = () => ({
    thrown: failure === "server" ? "Server exploded" : "Validation Failed",
    calls,
    renders: built,
  });
  const built = inlineAttempts(duplicateThird).filter(
    (placement) => placement.inlinePosted && placement.inlineLine != null,
  ).length;
  const finished = () => ({
    review: 9,
    url: "https://example.com/review/9",
    calls,
    posted: remaining.map(inlineLabel),
    dropped,
    fallback: dropped.length > 0,
    renders: built,
  });
  for (;;) {
    if (remaining.length === 0) {
      return {
        review: null,
        url: null,
        calls,
        posted: [],
        dropped,
        fallback: dropped.length > 0,
        renders: built,
      };
    }
    calls.push({
      body: "pointer",
      event: "COMMENT",
      commitId: "sha",
      comments: inlineComments(remaining),
    });
    if (failure === "clean") return finished();
    if (failure !== "anchor") return escaped();
    if (recurrence === "once" && calls.length > 1) return finished();
    const matches = hintFields
      ? remaining.filter(
          (placement) =>
            (hintFields.path == null || placement.finding.file === hintFields.path) &&
            (hintFields.line == null || placement.inlineLine === hintFields.line),
        )
      : [];
    const target =
      matches.length === 1
        ? matches[0]
        : remaining.toSorted(
            (left, right) =>
              ["P0", "P1", "P2", "P3"].indexOf(right.finding.severity) -
              ["P0", "P1", "P2", "P3"].indexOf(left.finding.severity),
          )[0];
    if (!target)
      return {
        review: null,
        url: null,
        calls,
        posted: [],
        dropped,
        fallback: dropped.length > 0,
        renders: built,
      };
    dropped.push(droppedLabel(target));
    remaining = remaining.filter((placement) => placement !== target);
  }
}

oracleProperty({
  id: "github-inline-anchor-retry",
  owns: ["src/review/placement/reviewInlinePublish.ts#publishInlineReviewComments"],
  law: {
    statement:
      "For every inline review attempt, a proven anchor rejection retries without the one line the response names, or without the least important line when the name is absent or ambiguous, and a non-anchor failure escapes unchanged.",
    authority:
      "test/reviewInlinePublish.test.ts: hinted drop, path-only rejection, and severity-order fallback; docs/agent-work-ops.md: anchor repair retries after a proven line rejection.",
    limits:
      "One fake transport records publish calls and comments; comment rendering and the GitHub API are not simulated. Placement identity is file and line with distinct severities.",
  },
  histories: {
    arbitrary: inlineRetryHistory,
    runs: 40,
    fixedSeeds: [743132],
    states: inlineRetryCases.map(([name]) => name),
    constructed: inlineRetryCases.map(([name, fields]) => ({
      name,
      enters: [name],
      build: (base: InlineRetryHistory) => ({ ...base, ...fields }),
    })),
  },
  model: (plan) => inlinePrediction(plan),
  driver: async (plan, observe) => {
    for (const [name, fields] of inlineRetryCases) {
      if (
        Object.entries(fields).every(
          ([key, value]) => plan[key as keyof InlineRetryHistory] === value,
        )
      ) {
        observe("reach", name);
      }
    }
    const error = inlineError(plan.hint, plan.failure);
    let renders = 0;
    const calls: { body: unknown; event: unknown; commitId: unknown; comments: unknown }[] = [];
    const prSurface = {
      async publishThreadBatch(params: {
        body?: unknown;
        event?: unknown;
        commitId?: unknown;
        comments?: readonly { path?: unknown; line?: unknown; side?: unknown; body?: unknown }[];
      }) {
        calls.push({
          body: params.body,
          event: params.event,
          commitId: params.commitId ?? null,
          comments: (params.comments ?? []).map(
            (comment) =>
              `${String(comment.path)}:${String(comment.line)}:${String(comment.side)}:${String(comment.body)}`,
          ),
        });
        const throws =
          plan.failure === "clean"
            ? false
            : plan.failure === "anchor"
              ? plan.recurrence === "every" || calls.length === 1
              : calls.length === 1;
        if (throws) throw error;
        return { reviewId: 9, reviewUrl: "https://example.com/review/9" };
      },
    } as unknown as PrSurface;
    try {
      const result = await publishInlineReviewComments({
        prSurface,
        renderReviewBody: () => "pointer",
        event: "COMMENT",
        commitId: "sha",
        inlinePlacements: inlineAttempts(plan.duplicateThird),
        renderCommentBody: (placement) => {
          renders += 1;
          return placement.finding.title;
        },
      });
      observe("inline publish", {
        review: result.review?.id ?? null,
        url: result.review?.url ?? null,
        calls,
        posted: result.postedPlacements.map(inlineLabel),
        dropped: result.anchorDroppedPlacements.map(inlineLabel),
        fallback: result.lineResolutionFallback,
        renders,
      });
    } catch (thrown) {
      observe("inline publish", {
        thrown: thrown instanceof Error ? thrown.message : "unknown",
        calls,
        renders,
      });
    }
  },
  check: (_plan, trace, expected) =>
    observeCheck(trace, "inline publish", inlineAnchorLaw, expected) ?? pass,
  calibrations: [
    {
      name: "the hinted anchor is kept and another line dropped",
      law: inlineAnchorLaw,
      history: { constructed: "hinted anchor then success" },
      corrupt: (trace) =>
        replaceObservation(trace, "inline publish", {
          review: 9,
          calls: 2,
          posted: ["src/a.ts:1", "src/b.ts:2"],
          dropped: ["src/b.ts:3"],
          fallback: true,
        }),
    },
  ],
});

type CircuitAction = "primary" | "secondary" | "success" | "probe";
const circuitThreshold = 3;
const essentialTools = [
  "publish_thread",
  "publish_summary",
  "submit_specialist_brief",
  "submitVerification",
  "submitTriage",
  "submitDescription",
] as const;
const githubTools = [...essentialTools, "searchCode"];
const circuitLaw = "only this run's exhausted GitHub requests restrict its nonessential tools";
const circuitHistory = fc.record({
  installationId: fc.integer({ min: 1, max: 10_000 }),
  threshold: fc.constantFrom(undefined, 1, 2, 3, 4),
  steps: fc.array(
    fc.tuple(
      fc.constantFrom(0 as const, 1 as const),
      fc.constantFrom<CircuitAction>("primary", "secondary", "success", "probe"),
    ),
    { minLength: 1, maxLength: 14 },
  ),
  localTool: fc.oneof(
    fc.constant("readFile"),
    fc
      .string({ maxLength: 30 })
      .filter((tool) => tool.length > 0 && !githubTools.includes(tool) && tool !== "__proto__"),
  ),
});
type CircuitHistory = Generated<typeof circuitHistory>;

const circuitCases = [
  {
    name: "primary third failure opens only its run",
    enters: ["primary threshold", "overlapping runs", "essential tools continue"],
    steps: [
      [0, "primary"],
      [0, "primary"],
      [1, "secondary"],
      [0, "primary"],
    ],
  },
  {
    name: "success breaks mixed streak and does not clear a later local latch",
    enters: ["success resets", "secondary threshold", "success after local trip"],
    steps: [
      [0, "primary"],
      [0, "secondary"],
      [0, "success"],
      [0, "secondary"],
      [0, "primary"],
      [0, "secondary"],
      [0, "success"],
      [0, "secondary"],
    ],
  },
] as const;

function observeCheck(
  trace: readonly { checkpoint: string; value: unknown }[],
  checkpoint: string,
  law: string,
  expected: unknown,
) {
  return differs(
    checkpoint,
    law,
    trace.find((entry) => entry.checkpoint === checkpoint)?.value,
    expected,
  );
}

function replaceObservation(
  trace: readonly { checkpoint: string; value: unknown }[],
  checkpoint: string,
  value: unknown,
) {
  return trace.map((entry) => (entry.checkpoint === checkpoint ? { ...entry, value } : entry));
}

// A streak runs back to the last success. Before the first full streak the
// count follows that suffix; afterwards the local latch ignores new failures.
function localStreak(events: readonly CircuitAction[], threshold: number) {
  const streaks: ("primary" | "secondary")[][] = [[]];
  for (const event of events) {
    if (event === "success") streaks.push([]);
    else if (event !== "probe") streaks.at(-1)!.push(event);
  }
  const opening = streaks.find((streak) => streak.length >= threshold);
  return {
    open: opening !== undefined,
    count: opening ? (opening === streaks.at(-1) ? threshold : 0) : (streaks.at(-1)?.length ?? 0),
    opened: opening ? [opening[threshold - 1]] : [],
  };
}

oracleProperty({
  id: "github-run-rate-limit-circuit",
  owns: ["src/github/rateLimitCircuit.ts"],
  law: {
    statement:
      "For every local rate-limit history, only its run latches after a full consecutive streak, and only its nonessential GitHub tools are denied.",
    authority:
      "test/rateLimitCircuit.test.ts; docs/operations.md, Large PRs and GitHub rate limits; TASK-3 requires AsyncLocalStorage isolation and essential-tool exemptions.",
    limits:
      "Two asynchronous runs on one installation; controlled retries, positive integer thresholds and tool calls. GitHub transport and process sharing are not simulated.",
  },
  histories: {
    arbitrary: circuitHistory,
    runs: 40,
    fixedSeeds: [743126],
    states: [
      "primary threshold",
      "secondary threshold",
      "overlapping runs",
      "essential tools continue",
      "success resets",
      "success after local trip",
    ],
    // Alternating slots vary isolation independently of failure kind; explicit
    // thresholds vary the size of the streak, never admitting zero.
    constructed: circuitCases.map(({ name, enters, steps }) => ({
      name,
      enters: [...enters],
      build: (base: CircuitHistory) => {
        const built: CircuitHistory = {
          ...base,
          threshold: undefined,
          steps: steps.map(([slot, action]) => [slot, action]),
        };
        return built;
      },
    })),
  },
  model: ({ steps, threshold = circuitThreshold, localTool, installationId }) => ({
    defaults: {
      threshold: circuitThreshold,
      essential: essentialTools.toSorted(),
      github: githubTools.toSorted(),
    },
    steps: steps.map(([target, action], index) =>
      [0, 1].map((slot) => {
        const preceding = steps
          .slice(0, index)
          .filter(([owner]) => owner === slot)
          .map(([, event]) => event);
        const state = localStreak(slot === target ? [...preceding, action] : preceding, threshold);
        const tripped = slot === target && state.open && !localStreak(preceding, threshold).open;
        return {
          ...state,
          active: slot,
          warnings: tripped ? [{ installationId, kind: action, threshold: circuitThreshold }] : [],
          tools: [localTool, ...githubTools].map((tool) =>
            state.open && tool === "searchCode"
              ? { blocked: true, reply: "denied", calls: [] }
              : { blocked: false, reply: { ok: true }, calls: [[tool, index, "ask"]] },
          ),
        };
      }),
    ),
    outside: { active: false, blocked: false },
  }),
  // Both callbacks await in distinct ALS scopes. The second reads while the
  // first is still awaiting its real wrapper, not after both scopes have exited.
  driver: async ({ installationId, steps, threshold, localTool }, observe) => {
    const opened: string[][] = [[], []];
    const warnings: unknown[] = [];
    const warn = vi.spyOn(evlog, "logWarn").mockImplementation((event, fields) => {
      if (event === "github_rate_limit_circuit_opened") warnings.push(fields);
    });
    const circuits = opened.map((events) =>
      createRateLimitCircuit({
        installationId,
        ...(threshold === undefined ? {} : { threshold }),
        onOpened: (kind) => events.push(kind),
      }),
    );
    const tools = [localTool, ...githubTools];
    observe("defaults", {
      threshold: RATE_LIMIT_CIRCUIT_THRESHOLD,
      essential: Array.from(ESSENTIAL_GITHUB_TOOL_NAMES).toSorted(),
      github: Array.from(GITHUB_API_TOOL_NAMES).toSorted(),
    });

    try {
      for (const [index, [target, action]] of steps.entries()) {
        const observations = await Promise.all(
          [target, 1 - target].map((slot) =>
            runWithRateLimitCircuit(circuits[slot], async () => {
              await Promise.resolve();
              const circuit = circuits[slot];
              const wasOpen = circuit.isOpen();
              const previousCount = circuit.consecutiveFailures();
              const beforeWarnings = warnings.length;
              if (slot === target && action === "success") noteGithubRequestSuccess();
              if (slot === target && (action === "primary" || action === "secondary")) {
                noteRateLimitRetryExhausted(action);
              }
              const open = circuit.isOpen();
              const count = circuit.consecutiveFailures();
              const warning = warnings.slice(beforeWarnings);
              if (slot === target && action === "success" && previousCount > 0 && count === 0) {
                if (wasOpen && open) observe("reach", "success after local trip");
                if (!wasOpen && !open) observe("reach", "success resets");
              }
              if (
                slot === target &&
                !wasOpen &&
                open &&
                (action === "primary" || action === "secondary")
              ) {
                observe("reach", `${action} threshold`);
              }
              const calls: unknown[][] = [];
              const wrapped = wrapExecutorsWithRateLimitCircuit(
                Object.fromEntries(
                  tools.map((tool) => [
                    tool,
                    async (args: Record<string, unknown>, ctx?: { role?: string }) => {
                      calls.push([tool, args.step, ctx?.role]);
                      return { ok: true };
                    },
                  ]),
                ),
              );
              const replies: { blocked: boolean; reply: unknown; calls: unknown[][] }[] = [];
              for (const name of tools) {
                const from = calls.length;
                const blocked = shouldShortCircuitGithubTool(name);
                const result = await wrapped[name](
                  { step: index },
                  {
                    role: "ask",
                    signal: new AbortController().signal,
                    toolCallId: name,
                  },
                );
                replies.push({
                  blocked,
                  reply:
                    typeof result === "object" &&
                    result !== null &&
                    "error" in result &&
                    result.error === true &&
                    "message" in result &&
                    typeof result.message === "string" &&
                    result.message.includes("circuit open")
                      ? "denied"
                      : result,
                  calls: calls.slice(from),
                });
              }
              if (
                open &&
                essentialTools.every((tool) => replies[tools.indexOf(tool)]?.calls.length === 1)
              ) {
                observe("reach", "essential tools continue");
              }
              return {
                slot,
                active: circuits.indexOf(getActiveRateLimitCircuit()!),
                open,
                count,
                opened: [...opened[slot]],
                warnings: warning,
                tools: replies,
              };
            }),
          ),
        );
        const ordered = observations
          .toSorted((left, right) => left.slot - right.slot)
          .map(({ slot: _slot, ...result }) => result);
        if (
          ordered[0]?.active === 0 &&
          ordered[1]?.active === 1 &&
          ordered[0].open !== ordered[1].open
        ) {
          observe("reach", "overlapping runs");
        }
        observe(`step ${index}`, ordered);
      }
    } finally {
      warn.mockRestore();
    }
    noteRateLimitRetryExhausted("secondary");
    noteGithubRequestSuccess();
    observe("outside", {
      active: getActiveRateLimitCircuit() !== undefined,
      blocked: shouldShortCircuitGithubTool("searchCode"),
    });
  },
  check: (_plan, trace, expected) => {
    const defaults = observeCheck(trace, "defaults", circuitLaw, expected.defaults);
    if (defaults) return defaults;
    for (const [index, step] of expected.steps.entries()) {
      const failure = observeCheck(trace, `step ${index}`, circuitLaw, step);
      if (failure) return failure;
    }
    return observeCheck(trace, "outside", circuitLaw, expected.outside) ?? pass;
  },
  calibrations: [
    {
      name: "a sibling circuit leaked outside its scope",
      law: circuitLaw,
      history: { constructed: "primary third failure opens only its run" },
      corrupt: (trace) => replaceObservation(trace, "outside", { active: true, blocked: true }),
    },
  ],
});

const sharedLaw = "a shared cooldown gates only its installation and a local trip notifies once";
const sharedStart = 2_000_000;
const sharedHistory = fc.record({
  installationId: fc.integer({ min: 1, max: 10_000 }),
  shared: fc.constantFrom(
    "active",
    "expired",
    "missing",
    "read failure",
    "no pool",
    "invalid installation",
  ),
  kind: fc.constantFrom("primary" as const, "secondary" as const),
  type: fc.constantFrom("ask" as const, "review" as const),
  duration: fc.integer({ min: 2, max: 100_000 }),
  workItemId: fc.constantFrom(undefined, "wi-oracle"),
  successAtExpiry: fc.boolean(),
});
type SharedHistory = Generated<typeof sharedHistory>;
const sharedCases = [
  { name: "active", enters: ["shared hydration", "at expiry", "run-local abort"] },
  { name: "expired", enters: ["expired record not hydrated"] },
  { name: "missing", enters: ["no shared row"] },
  { name: "read failure", enters: ["shared read failed"] },
  { name: "no pool", enters: ["no shared pool"] },
  { name: "invalid installation", enters: ["invalid installation skips store"] },
] as const;

oracleProperty({
  id: "github-shared-run-rate-limit-circuit",
  owns: ["src/agent/runtime/rateLimitCircuit.ts"],
  law: {
    statement:
      "For every run startup, a valid future shared window gates that installation without local notification, while a later local trip notifies only its own caller and requests one shared write.",
    authority:
      "test/sharedRateLimitCircuit.test.ts: shared hydration, degraded-read fallback, and local notification and publication; TASK-3 requires run-local abort isolation.",
    limits:
      "One SQL transport boundary supplies controlled rows or a read failure; no PostgreSQL transaction, webhook or scheduler behavior. Abort is the caller's callback choice.",
  },
  histories: {
    arbitrary: sharedHistory,
    runs: 35,
    fixedSeeds: [743127],
    states: sharedCases.flatMap(({ enters }) => [...enters]),
    // A row can expire at the exact check; it cannot expire before both runs
    // have been constructed in the future-window case. Time only moves forward.
    constructed: sharedCases.map(({ name, enters }) => ({
      name,
      enters: [...enters],
      build: (base: SharedHistory) => ({ ...base, shared: name }),
    })),
  },
  // Startup has only a future eligibility window; local notification belongs
  // to the first threshold crossing after that window, not to hydration.
  model: ({ installationId, shared, kind, type, workItemId }) => {
    const id = shared === "invalid installation" ? 0 : installationId;
    const persistent = shared !== "no pool" && id > 0;
    const initiallyOpen = shared === "active";
    const identity = {
      installationId: id,
      type,
      ...(workItemId === undefined ? {} : { workItemId }),
    };
    return {
      startup: {
        installationId: id,
        open: initiallyOpen,
        count: initiallyOpen ? circuitThreshold : 0,
        reads: persistent ? [id] : [],
        writes: [],
        notification: [],
        logs: initiallyOpen
          ? [["github_shared_rate_limit_circuit_honored", identity]]
          : shared === "read failure"
            ? [
                [
                  "github_shared_rate_limit_circuit_read_failed",
                  { ...identity, message: "store unavailable" },
                ],
              ]
            : [],
      },
      before: { open: initiallyOpen, sibling: false },
      at: { open: false, count: 0 },
      failures: [1, 2, 3, 4].map((n) => ({
        open: n >= circuitThreshold,
        count: Math.min(n, circuitThreshold),
        notification: n >= circuitThreshold ? [kind] : [],
        aborted: n >= circuitThreshold,
        siblingAborted: false,
        writes: persistent && n >= circuitThreshold ? [[id, kind, true]] : [],
      })),
    };
  },
  // The same public startup and ALS request hooks run with a fake clock. The
  // pool records the actual read/write arguments, not inferred write counts.
  driver: async (
    { installationId, shared, kind, type, duration, workItemId, successAtExpiry },
    observe,
  ) => {
    const reads: unknown[] = [];
    const writes: unknown[][] = [];
    const logs: unknown[][] = [];
    const notification: string[] = [];
    const abort = new AbortController();
    const siblingAbort = new AbortController();
    const id = shared === "invalid installation" ? 0 : installationId;
    const expiration = sharedStart + duration;
    const pool = {
      async query(sql: string, values: unknown[]) {
        if (sql.includes("INSERT INTO github_installation_rate_limit_circuits")) {
          writes.push([
            values[0],
            values[2],
            values[1] instanceof Date && values[1].getTime() > Date.now(),
          ]);
          return { rows: [], rowCount: 1 };
        }
        reads.push(values[0]);
        if (shared === "read failure") throw new Error("store unavailable");
        if (shared === "active" || shared === "expired") {
          return {
            rows: [
              {
                installation_id: String(id),
                open_until: new Date(shared === "active" ? expiration : sharedStart),
                last_error_kind: kind,
              },
            ],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Pool;
    vi.useFakeTimers({ toFake: ["Date"], now: sharedStart });
    const info = vi.spyOn(evlog, "logInfo").mockImplementation((event, fields) => {
      if (event === "github_shared_rate_limit_circuit_honored") logs.push([event, fields]);
    });
    using warn = vi.spyOn(evlog, "logWarn").mockImplementation((event, fields) => {
      if (event === "github_shared_rate_limit_circuit_read_failed") logs.push([event, fields]);
    });
    try {
      const [circuit, sibling] = await Promise.all([
        openRunRateLimitCircuit({
          installationId: id,
          type,
          ...(workItemId === undefined ? {} : { workItemId }),
          pool: shared === "no pool" ? undefined : pool,
          onOpened: (failure) => {
            notification.push(failure);
            abort.abort(failure);
          },
        }),
        openRunRateLimitCircuit({
          installationId: id + 1,
          type,
          pool: undefined,
          onOpened: (failure) => siblingAbort.abort(failure),
        }),
      ]);
      if (!circuit || !sibling) {
        observe("startup", {
          circuitReturned: Boolean(circuit),
          siblingReturned: Boolean(sibling),
        });
        return;
      }
      const open = circuit.isOpen();
      observe("startup", {
        installationId: circuit.installationId,
        open,
        count: circuit.consecutiveFailures(),
        reads: [...reads],
        writes: [...writes],
        logs: [...logs],
        notification: [...notification],
      });
      if (open && shared === "active" && !abort.signal.aborted)
        observe("reach", "shared hydration");
      if (!open && shared === "expired" && reads.length === 1)
        observe("reach", "expired record not hydrated");
      if (!open && shared === "missing" && reads.length === 1) observe("reach", "no shared row");
      if (!open && shared === "read failure" && reads.length === 1)
        observe("reach", "shared read failed");
      if (!open && shared === "no pool" && reads.length === 0) observe("reach", "no shared pool");
      if (!open && id === 0 && reads.length === 0)
        observe("reach", "invalid installation skips store");
      vi.setSystemTime(expiration - 1);
      observe("before expiry", { open: circuit.isOpen(), sibling: sibling.isOpen() });
      vi.setSystemTime(expiration);
      const checkpoints = await Promise.all([
        runWithRateLimitCircuit(circuit, async () => {
          await Promise.resolve();
          if (successAtExpiry) noteGithubRequestSuccess();
          const at = { open: circuit.isOpen(), count: circuit.consecutiveFailures() };
          observe("at expiry", at);
          if (open && !at.open && at.count === 0) observe("reach", "at expiry");
          for (let n = 0; n < 4; n += 1) {
            noteRateLimitRetryExhausted(kind);
            await Promise.resolve();
            observe(`failure ${n}`, {
              open: circuit.isOpen(),
              count: circuit.consecutiveFailures(),
              notification: [...notification],
              aborted: abort.signal.aborted,
              siblingAborted: siblingAbort.signal.aborted,
              writes: [...writes],
            });
          }
        }),
        runWithRateLimitCircuit(sibling, async () => {
          await Promise.resolve();
          noteRateLimitRetryExhausted("secondary");
          return sibling.isOpen();
        }),
      ]);
      if (abort.signal.aborted && !siblingAbort.signal.aborted && !checkpoints[1]) {
        observe("reach", "run-local abort");
      }
    } finally {
      info.mockRestore();
      warn.mockRestore();
      vi.useRealTimers();
    }
  },
  check: (_plan, trace, expected) => {
    const initial =
      observeCheck(trace, "startup", sharedLaw, expected.startup) ??
      observeCheck(trace, "before expiry", sharedLaw, expected.before) ??
      observeCheck(trace, "at expiry", sharedLaw, expected.at);
    if (initial) return initial;
    for (const [index, failure] of expected.failures.entries()) {
      const wrong = observeCheck(trace, `failure ${index}`, sharedLaw, failure);
      if (wrong) return wrong;
    }
    return pass;
  },
  calibrations: [
    {
      name: "a local trip did not notify the abort callback",
      law: sharedLaw,
      history: { constructed: "active" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "failure 2"
            ? { ...entry, value: { ...(entry.value as object), notification: [], aborted: false } }
            : entry,
        ),
    },
  ],
});

const featureLaw = "startup accepts exactly the documented feature settings";
// This table is an independent transcription of docs/features.md, not the
// runtime arrays or defaults. Both the exports and their real consumer face it.
const featureSpecs = {
  FEATURE_REVIEW: { key: "review", values: ["manual", "auto", "approval"], fallback: "approval" },
  FEATURE_REVIEW_CADENCE: {
    key: "reviewCadence",
    values: ["once", "every_push"],
    fallback: "once",
  },
  FEATURE_DESCRIBE: { key: "describe", values: ["off", "manual", "auto"], fallback: "auto" },
  FEATURE_VERIFICATION: {
    key: "verification",
    values: ["off", "manual", "auto"],
    fallback: "auto",
  },
  FEATURE_ASK: { key: "ask", values: ["off", "manual"], fallback: "manual" },
  FEATURE_TRIAGE: { key: "triage", values: ["off", "manual"], fallback: "manual" },
  FEATURE_REVIEW_LABELS: {
    key: "reviewLabels",
    values: ["off", "size", "size+security"],
    fallback: "size",
  },
  FEATURE_COMMIT_STATUS: { key: "commitStatus", values: ["false", "true"], fallback: false },
  FEATURE_TITLE_REWRITE: { key: "titleRewrite", values: ["false", "true"], fallback: true },
} as const;
type FeatureKey = keyof typeof featureSpecs;
const featureKeys = Object.keys(featureSpecs) as FeatureKey[];
const featureHistory = fc.record({
  setting: fc.constantFrom(...featureKeys),
  value: fc.oneof(
    fc.constantFrom(
      undefined,
      ...new Set<string>(Object.values(featureSpecs).flatMap(({ values }) => [...values])),
      "OFF",
      "yes",
      "1",
      "true ",
      "",
      " ",
    ),
    fc.string({ maxLength: 20 }).filter((value) => !/[\0]/.test(value)),
  ),
  review: fc.constantFrom(undefined, "approval", "auto", "manual"),
  cadence: fc.constantFrom(undefined, "once", "every_push"),
});
type FeatureHistory = Generated<typeof featureHistory>;
const featureCases = [
  [
    "defaults",
    { setting: "FEATURE_REVIEW", value: undefined, review: undefined, cadence: undefined },
  ],
  ["review cannot be off", { setting: "FEATURE_REVIEW", value: "off", cadence: undefined }],
  [
    "ask cannot run automatically",
    { setting: "FEATURE_ASK", value: "auto", review: undefined, cadence: undefined },
  ],
  [
    "triage cannot run automatically",
    { setting: "FEATURE_TRIAGE", value: "auto", review: undefined, cadence: undefined },
  ],
  [
    "description off",
    { setting: "FEATURE_DESCRIBE", value: "off", review: undefined, cadence: undefined },
  ],
  [
    "verification manual",
    { setting: "FEATURE_VERIFICATION", value: "manual", review: undefined, cadence: undefined },
  ],
  [
    "invalid manual cadence",
    { setting: "FEATURE_REVIEW_CADENCE", value: "every_push", review: "manual" },
  ],
  [
    "valid every-push cadence",
    { setting: "FEATURE_REVIEW_CADENCE", value: "every_push", review: "approval" },
  ],
  [
    "strict true",
    { setting: "FEATURE_COMMIT_STATUS", value: "true", review: undefined, cadence: undefined },
  ],
  [
    "strict false",
    { setting: "FEATURE_TITLE_REWRITE", value: "false", review: undefined, cadence: undefined },
  ],
  [
    "not a boolean alias",
    { setting: "FEATURE_TITLE_REWRITE", value: "yes", review: undefined, cadence: undefined },
  ],
] as const satisfies readonly (readonly [string, Partial<FeatureHistory>])[];

function featureEnvironment({ setting, value, review, cadence }: FeatureHistory) {
  const entries: Partial<Record<FeatureKey, string | undefined>> = {
    FEATURE_REVIEW: review,
    FEATURE_REVIEW_CADENCE: cadence,
    [setting]: value,
  };
  return entries;
}

const cadencePairs = [
  "once+manual",
  "once+auto",
  "once+approval",
  "every_push+auto",
  "every_push+approval",
];
const featureObservation = (error: unknown) =>
  error instanceof AppError
    ? { code: error.code, setting: error.context.name, allowed: error.context.allowed }
    : { code: "unexpected error" };

oracleProperty({
  id: "feature-mode-startup-contract",
  owns: ["src/settings/featureModes.ts"],
  law: {
    statement:
      "For every feature environment, startup exposes the documented options and defaults, rejects values outside those options, and never accepts every_push with manual review.",
    authority:
      "docs/features.md: mode table, invalid values, and review cadence; test/featureConfig.test.ts: strict booleans.",
    limits:
      "Review/cadence and one other explicit feature override at a time; unrelated startup config and dispatch after startup are not under this law.",
  },
  histories: {
    arbitrary: featureHistory,
    runs: 100,
    fixedSeeds: [743128],
    states: featureCases.map(([name]) => name),
    // The review/cadence pair varies independently of an individual setting.
    // NUL is excluded because process.env cannot represent it unchanged.
    constructed: featureCases.map(([name, fields]) => ({
      name,
      enters: [name],
      build: (base: FeatureHistory) => ({ ...base, ...fields }),
    })),
  },
  model: (plan) => {
    const env = featureEnvironment(plan);
    const domains = Object.fromEntries(
      featureKeys
        .filter((name) => typeof featureSpecs[name].fallback !== "boolean")
        .map((name) => [name, [...featureSpecs[name].values]]),
    );
    const values: Record<string, string | boolean> = {};
    for (const setting of featureKeys) {
      const spec = featureSpecs[setting];
      const options: readonly string[] = spec.values;
      const raw = env[setting];
      const boolean = typeof spec.fallback === "boolean";
      if (raw === undefined || (boolean && raw.trim() === "")) {
        values[spec.key] = spec.fallback;
      } else if (options.includes(raw)) {
        values[spec.key] = boolean ? raw === "true" : raw;
      } else {
        // Boolean diagnostics are documented by the strict-boolean tests.
        return {
          domains,
          startup: {
            code: "config.invalid_enum",
            setting,
            allowed: boolean ? ["true", "false"] : options,
          },
        };
      }
      if (
        setting === "FEATURE_REVIEW_CADENCE" &&
        !cadencePairs.includes(`${values.reviewCadence}+${values.review}`)
      ) {
        return {
          domains,
          startup: { code: "config.invalid_enum", setting, allowed: cadencePairs },
        };
      }
    }
    return { domains, startup: { values } };
  },
  driver: (plan, observe) => {
    const env = featureEnvironment(plan);
    const saved = featureKeys.map((key) => [key, process.env[key]] as const);
    try {
      for (const key of featureKeys) {
        const value = env[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      observe("domains", {
        FEATURE_REVIEW: [...featureModes.REVIEW_FEATURE_MODES],
        FEATURE_REVIEW_CADENCE: [...featureModes.REVIEW_CADENCE_MODES],
        FEATURE_DESCRIBE: [...featureModes.DESCRIBE_FEATURE_MODES],
        FEATURE_VERIFICATION: [...featureModes.VERIFICATION_FEATURE_MODES],
        FEATURE_ASK: [...featureModes.COMMAND_FEATURE_MODES],
        FEATURE_TRIAGE: [...featureModes.COMMAND_FEATURE_MODES],
        FEATURE_REVIEW_LABELS: [...featureModes.REVIEW_LABELS_MODES],
      });
      let startup;
      try {
        startup = { values: readFeatures() };
      } catch (error) {
        startup = featureObservation(error);
      }
      observe("startup", startup);
      for (const [name, fields] of featureCases) {
        if (
          Object.entries(fields).every(
            ([key, value]) => plan[key as keyof FeatureHistory] === value,
          )
        ) {
          observe("reach", name);
        }
      }
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  },
  check: (_plan, trace, expected) =>
    observeCheck(trace, "domains", featureLaw, expected.domains) ??
    observeCheck(trace, "startup", featureLaw, expected.startup) ??
    pass,
  calibrations: [
    {
      name: "invalid cadence is silently admitted",
      law: featureLaw,
      history: { constructed: "invalid manual cadence" },
      corrupt: (trace) =>
        replaceObservation(trace, "startup", {
          values: { review: "manual", reviewCadence: "every_push" },
        }),
    },
  ],
});
