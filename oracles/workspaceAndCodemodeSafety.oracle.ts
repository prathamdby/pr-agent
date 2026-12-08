/**
 * Workspace tools owe callers a contained path, bounded text or file pages,
 * and a single accepted submission. Code Mode and the session guard owe a
 * rejection before execution when a requested capability, turn or argument
 * is outside its allowance.
 *
 * ```ts
 * await policy.resolveRead("src/example.ts") // → checkout path, never an outside symlink target
 * capTextOutput("💡x", 4, "limit") // → the complete four-byte prefix "💡"
 * pageChangedFiles({ ...snapshot, continuation }) // → next intact records for this head
 * await submitVerification(validVerdicts) // → first valid payload wins
 * budget.beforeToolCall("submitDescription") // → one reservation per turn, one repair after failure
 * ```
 *
 * A turn may request several calls before any settled result is reported. The
 * terminal reservation must be effective at admission, not only at turn end.
 * For every scoped path and fixture, lexical admission and resolved checkout
 * containment agree with the allowed location (docs/operations.md, workspace
 * path containment tests, TASK-3). For every valid output budget, no partial
 * code point is sent, spill uses a strict threshold, and the read window
 * reports only its represented lines (readWorkspaceFile contract and tests).
 * For every page, a continuation binds its offset to the reviewed head, and
 * each admitted record can be replayed intact in order (listChangedFiles
 * contract and PR #934). For every verification submission history, invalid
 * input is repairable and the first accepted payload is final (tool contract).
 * For every Code Mode bridge invocation, only declared, available capabilities
 * execute, structured failures keep their class, and concurrent calls retain
 * distinct receipts within the configured in-flight cap (Code Mode tests and
 * configuration, AgentToolCallContext, and TASK-3).
 * For every budgeted turn and provider stream, admission stays within the
 * investigation and terminal allowances, and malformed or oversized final
 * arguments never reach execution (PR #933, PR #935, docs/configuration.md).
 *
 * Models use fixture placement, Unicode scalars, line positions, ordered
 * records, the first accepted payload, and call/turn receipts. Drivers observe
 * public results and exposed state on every relevant step. Limits: stable
 * local checkout (no filesystem races), bounded valid read parameters,
 * admitted file records without provider I/O, no VM execution or live provider,
 * and finalized arguments after the provider's own JSON parser.
 */

import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { createPathPolicy, isTriageSearchPathAllowed } from "../src/agent/tools/pathPolicy.ts";
import {
  capTextOutput,
  readTextWithOutputBudget,
  shouldSpillToFile,
} from "../src/agent/tools/toolOutputBudget.ts";
import { pageChangedFiles } from "../src/agent/tools/changedFilePage.ts";
import { createCodeModeCapabilityBridge } from "../src/agent/codemode/capabilities.ts";
import { createTurnToolBudget } from "../src/agent/runtime/turnToolBudget.ts";
import {
  guardToolCallArguments,
  toolCallArgumentFailure,
} from "../src/agent/runtime/toolCallArgumentGuard.ts";
import {
  buildSubmitVerificationTool,
  createSubmitVerificationState,
} from "../src/agent/verification/submitVerificationTool.ts";
import { AppError } from "../src/errors/appError.ts";
import { createEvidenceLedger } from "../src/review/findings/evidenceLedger.ts";
import {
  CODE_MODE_HOST_TO_GUEST_MAX_BYTES,
  CODE_MODE_HOST_IN_FLIGHT,
  CODE_MODE_MAX_TOOL_CALLS,
  CODE_MODE_SERIALIZE_MAX_ARRAY_LENGTH,
  CODE_MODE_SERIALIZE_MAX_STRING_BYTES,
  LOCAL_WORKSPACE_READ_MAX_LINE_CHARACTERS,
  SESSION_CODE_MODE_ARGUMENT_MAX_CHARS,
  SESSION_TOOL_CALL_ARGUMENT_MAX_CHARS,
} from "../src/settings/index.ts";

const seed = 933_935;
type Entry = { readonly checkpoint: string; readonly value: unknown };
type Generated<A> = A extends fc.Arbitrary<infer T> ? T : never;

function compare(trace: readonly Entry[], law: string, checkpoints: Record<string, unknown>) {
  const missingOrExtra = differs(
    "checkpoints",
    law,
    trace.filter((entry) => entry.checkpoint !== "reach").map((entry) => entry.checkpoint),
    Object.keys(checkpoints),
  );
  if (missingOrExtra) return missingOrExtra;
  for (const [checkpoint, expected] of Object.entries(checkpoints)) {
    const values = trace
      .filter((entry) => entry.checkpoint === checkpoint)
      .map((entry) => entry.value);
    const violation = differs(checkpoint, law, values, [expected]);
    if (violation) return violation;
  }
  return pass;
}

function corruptAt(trace: readonly Entry[], checkpoint: string, value: unknown) {
  return trace.map((entry) => (entry.checkpoint === checkpoint ? { ...entry, value } : entry));
}

async function outcome(action: () => unknown) {
  try {
    return { value: await action() };
  } catch (error) {
    return {
      error:
        error instanceof AppError
          ? error.code
          : error instanceof Error
            ? error.name
            : String(error),
    };
  }
}

const pathLaw = "workspace paths are contained";
const pathStates = [
  "regular",
  "relative prefix",
  "parent",
  "absolute",
  "nul",
  "git",
  "outside symlink",
  "missing",
  "control",
  "sensitive",
  "investigation changed",
  "investigation unchanged",
] as const;
type PathState = (typeof pathStates)[number];
const pathHistory = fc.record({
  kind: fc.constantFrom(...pathStates),
  name: fc.stringMatching(/^[a-z]{1,12}$/),
});

oracleProperty({
  id: "workspace-path-containment",
  owns: ["src/agent/tools/pathPolicy.ts"],
  law: {
    statement:
      "For every workspace path in the fixture, a valid relative file stays within the checkout, a malformed or reserved path is denied, and filesystem-facing operations do not follow a link outside.",
    authority: "Task TASK-3; docs/operations.md; test/workspacePathContainment.test.ts.",
    limits:
      "One stable POSIX checkout, a sibling directory, and named read/search operations. Lexical admission is not an existence check, and the diff gate does not inspect the filesystem.",
  },
  histories: {
    arbitrary: pathHistory,
    runs: 25,
    fixedSeeds: [seed],
    bases: 1,
    states: [...pathStates],
    constructed: pathStates.map((kind) => ({
      name: kind,
      enters: [kind],
      build: (base: Generated<typeof pathHistory>) => ({ ...base, kind }),
    })),
  },
  model: ({ kind, name }) => {
    const ordinary = kind === "regular" || kind === "relative prefix";
    const relative =
      kind === "outside symlink"
        ? `src/link-${name}`
        : kind === "missing"
          ? `src/missing-${name}`
          : kind === "control"
            ? "config.jsonc"
            : kind === "sensitive" || kind.startsWith("investigation")
              ? ".env"
              : ordinary
                ? `src/${name}.txt`
                : null;
    const lexical = relative !== null;
    const sensitive = relative === ".env";
    const control = kind === "control" || sensitive;
    const within =
      ordinary || kind === "control" || kind === "missing" || kind === "investigation changed";
    const profile = (allowProfile: boolean, domain: string) => {
      const allowed = lexical && allowProfile;
      const readable = allowed && within;
      return {
        allows: allowed,
        diff: allowed ? relative : null,
        diffError: !lexical
          ? "pr_workspace.path_traversal"
          : allowed
            ? null
            : `${domain}.sensitive_path_blocked`,
        read: readable ? relative : null,
        readError: !lexical
          ? "pr_workspace.path_traversal"
          : !allowed
            ? `${domain}.sensitive_path_blocked`
            : readable
              ? null
              : "pr_workspace.symlink_escape",
        search: ordinary,
      };
    };
    return {
      verification: profile(!sensitive, "verification"),
      triage: profile(!control, "triage"),
      ...(kind.startsWith("investigation")
        ? {
            investigation: {
              allows: kind === "investigation changed",
              diff: kind === "investigation changed" ? ".env" : null,
              diffError: kind === "investigation changed" ? null : "ask.sensitive_path_blocked",
              read: kind === "investigation changed" ? ".env" : null,
              readError: kind === "investigation changed" ? null : "ask.sensitive_path_blocked",
              search: kind === "investigation changed",
            },
          }
        : {}),
      triageSearch: ordinary,
    };
  },
  driver: async ({ kind, name }, observe) => {
    const fixture = await mkdtemp(join(tmpdir(), "workspace-oracle-"));
    try {
      const root = join(fixture, "checkout");
      const sibling = join(fixture, "checkout-sibling");
      const target = join(sibling, `${name}.txt`);
      await mkdir(join(root, "src"), { recursive: true });
      await mkdir(join(root, ".git"), { recursive: true });
      await mkdir(sibling);
      await writeFile(join(root, `src/${name}.txt`), "");
      await writeFile(join(root, ".git", `${name}.txt`), "");
      await writeFile(join(root, "config.jsonc"), "");
      await writeFile(join(root, ".env"), "");
      await writeFile(target, "");
      await symlink(target, join(root, `src/link-${name}`));
      const paths: Record<PathState, string> = {
        regular: `src/${name}.txt`,
        "relative prefix": `./src/${name}.txt`,
        parent: `../checkout-sibling/${name}.txt`,
        absolute: target,
        nul: `src/${name}\0.txt`,
        git: `.git/${name}.txt`,
        "outside symlink": `src/link-${name}`,
        missing: `src/missing-${name}`,
        control: "config.jsonc",
        sensitive: ".env",
        "investigation changed": ".env",
        "investigation unchanged": ".env",
      };
      const path = paths[kind];
      for (const profile of ["verification", "triage"] as const) {
        const policy = createPathPolicy(root, { kind: profile });
        const diff = await outcome(() => policy.assertDiff(path));
        const read = await outcome(() => policy.resolveRead(path));
        observe(profile, {
          allows: policy.allows(path),
          diff: diff.value ?? null,
          diffError: diff.error ?? null,
          read: typeof read.value === "string" ? read.value.replace(`${root}/`, "") : null,
          readError: read.error ?? null,
          search: await policy.allowsSearch(path),
        });
      }
      if (kind.startsWith("investigation")) {
        const gate = {
          prChangedPaths: new Set(kind === "investigation changed" ? [".env"] : []),
          addPaths: () => {},
        };
        const policy = createPathPolicy(root, { kind: "investigation", gate });
        const diff = await outcome(() => policy.assertDiff(path));
        const read = await outcome(() => policy.resolveRead(path));
        observe("investigation", {
          allows: policy.allows(path),
          diff: diff.value ?? null,
          diffError: diff.error ?? null,
          read: typeof read.value === "string" ? read.value.replace(`${root}/`, "") : null,
          readError: read.error ?? null,
          search: await policy.allowsSearch(path),
        });
      }
      observe("triageSearch", await isTriageSearchPathAllowed(root, path));
      observe("reach", kind);
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  },
  check: (_plan, trace, expected) => compare(trace, pathLaw, expected),
  calibrations: [
    {
      name: "search loses a regular in-root file",
      law: pathLaw,
      history: { constructed: "regular" },
      corrupt: (trace) => corruptAt(trace, "triageSearch", false),
    },
  ],
});

const encoder = new TextEncoder();
function bytes(text: string) {
  return encoder.encode(text).length;
}

function scalarPrefix(text: string, limit: number) {
  let kept = "";
  let remaining = limit;
  for (const scalar of text) {
    remaining -= bytes(scalar);
    if (remaining < 0) break;
    kept += scalar;
  }
  return kept;
}

const capLaw = "byte caps preserve the maximal whole-character prefix";
const outputStates = [
  "zero",
  "inside a scalar",
  "exact",
  "below spill threshold",
  "nonfinite",
  "negative",
  "near cap",
] as const;
const capHistory = fc.record({
  kind: fc.constantFrom(...outputStates),
  chars: fc.array(fc.constantFrom("a", "é", "€", "💡", "\n", "'"), { minLength: 1, maxLength: 14 }),
  slack: fc.integer({ min: -10, max: 10 }),
});

function capInputs({ kind, chars, slack }: Generated<typeof capHistory>) {
  const text = kind === "inside a scalar" ? `💡${chars.join("")}` : chars.join("");
  const size = bytes(text);
  const limit =
    kind === "zero"
      ? 0
      : kind === "inside a scalar"
        ? 3
        : kind === "exact"
          ? size
          : Math.max(0, size + slack);
  const threshold =
    kind === "nonfinite"
      ? Infinity
      : kind === "negative"
        ? -1
        : kind === "below spill threshold"
          ? size + 1
          : size;
  return { text, size, limit, threshold };
}

oracleProperty({
  id: "workspace-tool-output-byte-cap",
  owns: [
    "src/agent/tools/toolOutputBudget.ts#capTextOutput",
    "src/agent/tools/toolOutputBudget.ts#shouldSpillToFile",
  ],
  law: {
    statement:
      "For every well-formed string and nonnegative integral cap, return its longest complete Unicode prefix and accurate UTF-8 byte count; spill only when finite nonnegative inputs put bytes strictly above the threshold.",
    authority: "readWorkspaceFile response byte budget; test/toolOutputBudget.test.ts; TASK-3.",
    limits:
      "Well-formed text decoded from workspace files. No unpaired JavaScript surrogate input, fractional or invalid byte cap.",
  },
  histories: {
    arbitrary: capHistory,
    runs: 100,
    fixedSeeds: [seed],
    bases: 1,
    states: [...outputStates],
    constructed: outputStates.map((kind) => ({
      name: kind,
      enters: [kind],
      build: (base: Generated<typeof capHistory>) => ({ ...base, kind }),
    })),
  },
  model: (history) => {
    const { text, size, limit, threshold } = capInputs(history);
    const content = scalarPrefix(text, limit);
    const truncated = content !== text;
    return {
      cap: {
        content,
        truncated,
        returnedBytes: bytes(content),
        ...(truncated ? { truncationReason: "oracle budget" } : {}),
      },
      spill: [size - 1, size, size + 1, NaN, -1, Infinity].map(
        (candidate) =>
          [candidate, threshold].every((value) => value >= 0 && value < Infinity) &&
          candidate > threshold,
      ),
    };
  },
  driver: (history, observe) => {
    const { text, size, limit, threshold } = capInputs(history);
    observe("cap", capTextOutput(text, limit, "oracle budget"));
    observe(
      "spill",
      [size - 1, size, size + 1, NaN, -1, Infinity].map((candidate) =>
        shouldSpillToFile(candidate, threshold),
      ),
    );
    observe("reach", history.kind);
  },
  check: (_plan, trace, expected) => compare(trace, capLaw, expected),
  calibrations: [
    {
      name: "spill on equality",
      law: capLaw,
      history: { constructed: "exact" },
      corrupt: (trace) => corruptAt(trace, "spill", [false, true, true, false, false, false]),
    },
  ],
});

const windowLaw = "file output stays within its budgeted line window";
const windowStates = [
  "whole",
  "bounded lines",
  "byte cut",
  "newline cut",
  "empty",
  "past EOF",
  "zero bytes",
  "long line",
  "long lines with prefixes",
  "long prefix plus byte cut",
  "many clamped lines",
  "last line byte cut",
] as const;
const windowHistory = fc.record({
  kind: fc.constantFrom(...windowStates),
  stem: fc.stringMatching(/^[a-z]{1,12}$/),
  suffix: fc.array(fc.constantFrom("é", "💡", "ok", ""), { minLength: 1, maxLength: 8 }),
  maxLines: fc.integer({ min: 1, max: 4 }),
});
function windowInputs(history: Generated<typeof windowHistory>) {
  const { kind, stem, suffix, maxLines } = history;
  const maxChars = LOCAL_WORKSPACE_READ_MAX_LINE_CHARACTERS;
  const longLine = `${stem.repeat(maxChars).slice(0, maxChars - 1)}💡trail`;
  const lines =
    kind === "empty"
      ? []
      : kind === "long line"
        ? [longLine, ...suffix]
        : kind === "long lines with prefixes" || kind === "long prefix plus byte cut"
          ? [stem, longLine, longLine, ...suffix]
          : kind === "many clamped lines"
            ? Array.from({ length: 12 }, () => longLine)
            : kind === "last line byte cut"
              ? [stem, ...suffix, longLine]
              : [stem, "éx", "next", ...suffix];
  const text = lines.length ? `${lines.join("\n")}\n` : "";
  const window =
    kind === "whole" || kind === "many clamped lines"
      ? undefined
      : {
          startLine:
            kind === "past EOF"
              ? lines.length + 1
              : kind === "last line byte cut"
                ? lines.length
                : kind === "byte cut" ||
                    kind === "long lines with prefixes" ||
                    kind === "long prefix plus byte cut"
                  ? 2
                  : 1,
          maxLines:
            kind === "long line" || kind === "last line byte cut"
              ? 1
              : kind === "newline cut" ||
                  kind === "long lines with prefixes" ||
                  kind === "long prefix plus byte cut"
                ? 2
                : maxLines,
        };
  const budget =
    kind === "byte cut" || kind === "last line byte cut"
      ? 2
      : kind === "long prefix plus byte cut"
        ? bytes(longLine) - 30
        : kind === "newline cut"
          ? bytes(stem) + 1
          : kind === "zero bytes"
            ? 0
            : 65_536;
  return { text, lines, window, budget };
}

oracleProperty({
  id: "workspace-tool-output-line-window",
  owns: ["src/agent/tools/toolOutputBudget.ts#readTextWithOutputBudget"],
  law: {
    statement:
      "For every valid requested file window, report only its selected numbered lines, stop at a whole UTF-8 character, and resume at the first unrepresented line or at the partially shown line.",
    authority: "readWorkspaceFile tool description and test/toolOutputBudget.test.ts.",
    limits:
      "UTF-8 text with LF separators. Notes accompanying the read are checked separately by test/toolOutputBudget.test.ts.",
  },
  histories: {
    arbitrary: windowHistory,
    runs: 100,
    fixedSeeds: [seed],
    bases: 1,
    states: [...windowStates],
    constructed: windowStates.map((kind) => ({
      name: kind,
      enters: [kind],
      build: (base: Generated<typeof windowHistory>) => ({ ...base, kind }),
    })),
  },
  model: (history) => {
    const { text, lines, window, budget } = windowInputs(history);
    const output = {
      content: "",
      startLine: 0,
      endLine: 0,
      truncated: false,
      returnedBytes: 0,
      size: bytes(text),
      truncationReason: undefined as string | undefined,
      resumeStartLine: undefined as number | undefined,
      clampedLines: [] as number[],
      clampPreview: null as string | null,
    };
    const first = window?.startLine ?? 1;
    if (lines.length === 0 || first > lines.length) return { window: output };
    const selected = lines.slice(first - 1, first - 1 + (window?.maxLines ?? lines.length));
    const prefixClamped = new Set<number>();
    const shown = selected.map((line, index) => {
      const maxChars = LOCAL_WORKSPACE_READ_MAX_LINE_CHARACTERS;
      if (window?.maxLines === 1 || line.length <= maxChars) return line;
      let prefix = "";
      for (const scalar of line) {
        if (prefix.length + scalar.length > maxChars) break;
        prefix += scalar;
      }
      const lineNo = first + index;
      prefixClamped.add(lineNo);
      return `${prefix}… [line ${lineNo} clamped: ${line.length - prefix.length} of ${line.length} characters elided]`;
    });
    const requested = shown.join("\n") + (window === undefined && text.endsWith("\n") ? "\n" : "");
    const content = scalarPrefix(requested, budget);
    const capped = requested !== content;
    const nextAfterWindow = first + selected.length;
    const windowEndsEarly = nextAfterWindow <= lines.length;
    const represented = content.match(/[^\n]*\n|[^\n]+$/g)?.length ?? 0;
    const endLine = capped ? first + represented - 1 : nextAfterWindow - 1;
    const midLine =
      capped && represented > 0 && !content.endsWith("\n") && requested[content.length] !== "\n";
    const shownClamped = [...prefixClamped].filter((line) => line <= endLine);
    const clampPreview =
      shownClamped.length === 0
        ? null
        : shownClamped.length <= 10
          ? shownClamped.join(", ")
          : `${shownClamped.slice(0, 10).join(", ")} (+${shownClamped.length - 10} more)`;
    if (midLine) prefixClamped.add(endLine);
    const resume = capped
      ? window?.maxLines === 1
        ? first < lines.length
          ? first + 1
          : undefined
        : midLine
          ? endLine
          : endLine + 1
      : windowEndsEarly
        ? nextAfterWindow
        : undefined;
    return {
      window: {
        ...output,
        content,
        startLine: first,
        endLine,
        truncated: capped || windowEndsEarly,
        returnedBytes: bytes(content),
        resumeStartLine: resume,
        clampedLines: [...prefixClamped].filter((line) => line <= endLine),
        clampPreview,
        truncationReason: capped
          ? "response byte budget exceeded"
          : windowEndsEarly
            ? "line window limit exceeded"
            : undefined,
      },
    };
  },
  driver: (history, observe) => {
    const { text, budget, window } = windowInputs(history);
    try {
      const {
        note,
        clampedLines = [],
        truncationReason,
        resumeStartLine,
        ...result
      } = readTextWithOutputBudget(text, budget, window);
      const clampPreview = note?.match(/\bLines? (\d[^.]*?) (?:were|was) clamped to /)?.[1] ?? null;
      observe("window", {
        ...result,
        clampedLines,
        truncationReason,
        resumeStartLine,
        clampPreview,
      });
    } catch (error) {
      observe("window", { error: error instanceof Error ? error.name : String(error) });
    }
    observe("reach", history.kind);
  },
  check: (_plan, trace, expected) => compare(trace, windowLaw, expected),
  calibrations: [
    {
      name: "an EOF read reports an extra line",
      law: windowLaw,
      history: { constructed: "past EOF" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "window" ? { ...entry, value: { endLine: 1 } } : entry,
        ),
    },
  ],
});

const submissionLaw = "first valid verification payload stays accepted";
const submissionStates = [
  "idle",
  "rejected",
  "accepted",
  "duplicate",
  "overlapping callers",
] as const;
const verdictReasons = fc.array(fc.stringMatching(/^[a-z]{1,20}$/), { minLength: 2, maxLength: 5 });
const submissionHistory = fc.record({
  kind: fc.constantFrom(...submissionStates),
  reasons: verdictReasons,
});

function submissions({ kind, reasons }: Generated<typeof submissionHistory>) {
  if (kind === "idle") return [];
  if (kind === "rejected") return [[null]];
  if (kind === "accepted") return [[null], [reasons[0]]];
  if (kind === "duplicate")
    return [[reasons[0]], [null], ...reasons.slice(1).map((reason) => [reason])];
  return [[null], reasons];
}

const emptySubmit = { submitted: false, lastValidationError: null, payload: null };
oracleProperty({
  id: "workspace-verification-submission-state",
  owns: [
    "src/agent/tools/submitState.ts#createIdleSubmitState",
    "src/agent/verification/submitVerificationTool.ts#buildSubmitVerificationTool",
  ],
  law: {
    statement:
      "For every verification session, the idle state starts empty, rejected input can be repaired, and only the first valid payload is accepted, including overlapping callers.",
    authority: "submitVerification tool contract and test/featureAgentSubmit.test.ts.",
    limits:
      "The driver runs the real submitVerification executor over one inventory thread. The reserved turn is a separate property; a payload state is not a durable publication lock.",
  },
  histories: {
    arbitrary: submissionHistory,
    runs: 25,
    fixedSeeds: [seed],
    bases: 1,
    states: [...submissionStates],
    constructed: submissionStates.map((kind) => ({
      name: kind,
      enters: [kind],
      build: (base: Generated<typeof submissionHistory>) => ({ ...base, kind }),
    })),
  },
  model: (history) => {
    let accepted: string | null = null;
    let failed = false;
    const checkpoints: Record<string, unknown> = { idle: emptySubmit };
    for (const [batch, reasons] of submissions(history).entries()) {
      const receipts = reasons.map((reason) => {
        if (accepted !== null) return { value: { ok: true, duplicate: true } };
        failed = reason === null;
        if (reason === null) return { error: "verification.validation_failed" };
        accepted = reason;
        return { value: { ok: true } };
      });
      checkpoints[`batch ${batch}`] = {
        receipts,
        state: {
          submitted: accepted !== null,
          error: failed,
          reasons: accepted === null ? null : [accepted],
        },
      };
    }
    return checkpoints;
  },
  driver: async (history, observe) => {
    const submitState = createSubmitVerificationState();
    observe("idle", submitState == null ? submitState : { ...submitState });
    if (submitState == null) return;
    const { executor } = buildSubmitVerificationTool({
      owner: "fixture",
      repo: "fixture",
      prNumber: 1,
      submitState,
      pushedShas: [],
      inventory: [
        {
          rootCommentId: 1,
          lens: "review",
          path: "src/a.ts",
          line: 1,
          severity: "P1",
          titleSnippet: "Example",
          humanReplies: [],
          threadUrl: "https://example.com/1",
        },
      ],
    });
    const state = () => ({
      submitted: submitState.submitted,
      error: submitState.lastValidationError !== null,
      reasons:
        submitState.payload?.verdicts.map((verdict) =>
          "reason" in verdict ? verdict.reason : null,
        ) ?? null,
    });
    for (const [batch, reasons] of submissions(history).entries()) {
      const receipts = await Promise.all(
        reasons.map((reason) =>
          outcome(() =>
            executor(
              reason === null
                ? {}
                : { verdicts: [{ verdict: "skipped", threadRootCommentId: 1, reason }] },
            ),
          ),
        ),
      );
      observe(`batch ${batch}`, { receipts, state: state() });
    }
    observe("reach", history.kind);
  },
  check: (_plan, trace, expected) => compare(trace, submissionLaw, expected),
  calibrations: [
    {
      name: "a rejected receipt consumes the slot",
      law: submissionLaw,
      history: { constructed: "rejected" },
      corrupt: (trace) =>
        corruptAt(trace, "batch 0", {
          receipts: [{ error: "verification.validation_failed" }],
          state: { submitted: true, error: true, reasons: null },
        }),
    },
  ],
});

const pageLaw = "changed-file pages are intact and bound to one head";
const pageStates = [
  "blank",
  "empty",
  "malformed",
  "not a page token",
  "wrong version",
  "non-string head",
  "non-integer offset",
  "head_mismatch",
  "offset",
  "undeliverable",
  "empty undeliverable",
  "array pagination",
  "byte pagination",
  "valid token",
] as const;
type PageState = (typeof pageStates)[number];
const pageFailureReasons: Partial<Record<PageState, "malformed" | "head_mismatch" | "offset">> = {
  malformed: "malformed",
  "not a page token": "malformed",
  "wrong version": "malformed",
  "non-string head": "malformed",
  "non-integer offset": "malformed",
  head_mismatch: "head_mismatch",
  offset: "offset",
};
const pageHistory = fc.record({
  kind: fc.constantFrom(...pageStates),
  name: fc.stringMatching(/^[a-z]{1,8}$/),
  count: fc.integer({ min: 2, max: 10 }),
  truncated: fc.boolean(),
});

function fixtureToken(payload: unknown) {
  return `cf1.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
}

function pageInputs({ kind, name, count, truncated }: Generated<typeof pageHistory>) {
  const headSha = "AbC123";
  const total =
    kind === "empty" || kind === "empty undeliverable"
      ? 0
      : kind === "array pagination"
        ? CODE_MODE_SERIALIZE_MAX_ARRAY_LENGTH + count
        : kind === "byte pagination"
          ? 12 + count
          : count;
  const length =
    kind === "undeliverable"
      ? CODE_MODE_SERIALIZE_MAX_STRING_BYTES + 1
      : kind === "byte pagination"
        ? 24_000
        : 0;
  const files = Array.from({ length: total }, (_, index) => ({
    path: `${name}${index}${"é".repeat(Math.floor(length / 2))}${"x".repeat(length % 2)}`,
    status: index % 2 === 0 ? "renamed" : "deleted",
    presentInCheckout: index % 2 === 0,
    ...(index % 2 === 0 ? { oldPath: `prior-${index}` } : {}),
  }));
  const warning =
    kind === "empty undeliverable"
      ? "x".repeat(CODE_MODE_SERIALIZE_MAX_STRING_BYTES + 1)
      : truncated
        ? "fixture warning"
        : undefined;
  const input = { headSha, files, truncated, ...(warning === undefined ? {} : { warning }) };
  const continuation =
    kind === "blank"
      ? " \t"
      : kind === "malformed"
        ? fixtureToken({ v: 1, head: "abc123", offset: 0, extra: true })
        : kind === "not a page token"
          ? "not-a-page-token"
          : kind === "wrong version"
            ? fixtureToken({ v: 2, head: "abc123", offset: 0 })
            : kind === "non-string head"
              ? fixtureToken({ v: 1, head: 7, offset: 0 })
              : kind === "non-integer offset"
                ? fixtureToken({ v: 1, head: "abc123", offset: "1" })
                : kind === "head_mismatch"
                  ? fixtureToken({ v: 1, head: "old", offset: 1 })
                  : kind === "offset"
                    ? fixtureToken({ v: 1, head: "abc123", offset: total })
                    : kind === "valid token"
                      ? fixtureToken({ v: 1, head: "abc123", offset: 1 })
                      : undefined;
  return { input, continuation };
}

oracleProperty({
  id: "workspace-changed-file-pages",
  owns: ["src/agent/tools/changedFilePage.ts"],
  law: {
    statement:
      "For every admitted file snapshot, blank means the first page, valid continuations replay intact ordered records for the same head, and invalid or undeliverable pages report their distinct reason.",
    authority:
      "listChangedFiles tool documentation, PR #934, test/workspaceToolset.test.ts, and TASK-3.",
    limits:
      "One in-memory snapshot of distinct file records with ordinary filenames; does not model Git's changed-file admission or provider serialization.",
  },
  histories: {
    arbitrary: pageHistory,
    runs: 25,
    fixedSeeds: [seed],
    bases: 1,
    states: [...pageStates],
    constructed: pageStates.map((kind) => ({
      name: kind,
      enters: [kind],
      build: (base: Generated<typeof pageHistory>) => ({ ...base, kind }),
    })),
  },
  model: (history) => {
    const { kind } = history;
    const { input } = pageInputs(history);
    const failure = pageFailureReasons[kind];
    if (failure) return { "page 0": { ok: false, reason: failure } };
    const checkpoints: Record<string, unknown> = {};
    // Evaluate every candidate length, independent of the production search.
    let index = kind === "valid token" ? 1 : 0;
    for (let pageNo = 0; pageNo <= input.files.length; pageNo += 1) {
      const remaining = input.files.slice(index);
      const candidates =
        remaining.length === 0
          ? [0]
          : Array.from(
              { length: Math.min(remaining.length, CODE_MODE_SERIALIZE_MAX_ARRAY_LENGTH) },
              (_, length) => length + 1,
            );
      const page = candidates
        .map((length) => {
          const files = remaining.slice(0, length);
          const next = index + length;
          return {
            files,
            total: input.files.length,
            truncated: input.truncated,
            headSha: input.headSha,
            continuation:
              next === input.files.length
                ? null
                : fixtureToken({ v: 1, head: "abc123", offset: next }),
            ...(input.warning === undefined ? {} : { warning: input.warning }),
          };
        })
        .findLast((candidate) => {
          const fields = [
            ...Object.values(candidate),
            ...candidate.files.flatMap((file) => Object.values(file)),
          ];
          return (
            fields.every(
              (field) =>
                typeof field !== "string" || bytes(field) <= CODE_MODE_SERIALIZE_MAX_STRING_BYTES,
            ) && bytes(JSON.stringify(candidate)) <= CODE_MODE_HOST_TO_GUEST_MAX_BYTES
          );
        });
      checkpoints[`page ${pageNo}`] =
        page === undefined ? { ok: false, reason: "undeliverable" } : { ok: true, page };
      if (!page || page.continuation === null) break;
      index += page.files.length;
    }
    return checkpoints;
  },
  driver: (history, observe) => {
    const { input, continuation } = pageInputs(history);
    let cursor = continuation;
    for (let index = 0; index <= input.files.length; index += 1) {
      const result = pageChangedFiles({ ...input, continuation: cursor });
      observe(`page ${index}`, result);
      if (!result.ok || result.page.continuation === null) {
        observe("reach", history.kind);
        return;
      }
      cursor = result.page.continuation;
    }
    observe("page sequence", "did not terminate");
  },
  check: (_plan, trace, expected) => compare(trace, pageLaw, expected),
  calibrations: [
    {
      name: "a stale cursor is treated like malformed JSON",
      law: pageLaw,
      history: { constructed: "head_mismatch" },
      corrupt: (trace) => corruptAt(trace, "page 0", { ok: false, reason: "malformed" }),
    },
  ],
});

const capabilityLaw = "only declared capabilities execute and failures keep their class";
const capabilityStates = [
  "available",
  "missing",
  "outside catalogue",
  "denied",
  "symlink denied",
  "ask denied",
  "triage denied",
  "verification denied",
  "invalid",
  "not found",
  "unknown",
  "truncated search",
  "truncated inventory",
  "evidence delivery",
  "coverage overflow",
  "aborted",
  "cancel before entry",
  "call limit",
] as const;
type CapabilityState = (typeof capabilityStates)[number];
const capabilityHistory = fc.record({
  kind: fc.constantFrom(...capabilityStates),
  id: fc.integer({ min: 1, max: 99 }),
});

function capabilityName(kind: CapabilityState) {
  if (kind === "outside catalogue") return "ordinaryFixture";
  if (kind === "missing") return "findFiles";
  if (kind === "truncated inventory") return "listChangedFiles";
  return "searchWorkspace";
}

const executorFailures = {
  denied: { domain: "pr_workspace", kind: "path_traversal", message: "Path rejected" },
  "symlink denied": { domain: "pr_workspace", kind: "symlink_escape", message: "Path rejected" },
  "ask denied": { domain: "ask", kind: "sensitive_path_blocked", message: "Path rejected" },
  "triage denied": { domain: "triage", kind: "sensitive_path_blocked", message: "Path rejected" },
  "verification denied": {
    domain: "verification",
    kind: "sensitive_path_blocked",
    message: "Path rejected",
  },
  invalid: { domain: "tool", kind: "input_validation_failed", message: "Input was invalid" },
} as const;

oracleProperty({
  id: "workspace-codemode-capability-admission",
  owns: ["src/agent/codemode/capabilities.ts"],
  law: {
    statement:
      "For every bridge call, dispatch only a declared available capability within the call allowance; preserve structured error classes and record actual dispatches separately from completed transfers.",
    authority: "Code Mode in docs/configuration.md, test/codeMode.test.ts, TASK-3.",
    limits:
      "One bridge with deterministic synchronous-settlement fixture executors; no guest VM or provider.",
  },
  histories: {
    arbitrary: capabilityHistory,
    runs: 25,
    fixedSeeds: [seed],
    bases: 1,
    states: [...capabilityStates],
    constructed: capabilityStates.map((kind) => ({
      name: kind,
      enters: [kind],
      build: (base: Generated<typeof capabilityHistory>) => ({ ...base, kind }),
    })),
  },
  model: ({ kind, id }) => {
    const category: Partial<Record<CapabilityState, string>> = {
      missing: "codemode.tool_failure",
      "outside catalogue": "codemode.tool_failure",
      denied: "codemode.access_denied",
      "symlink denied": "codemode.access_denied",
      "ask denied": "codemode.access_denied",
      "triage denied": "codemode.access_denied",
      "verification denied": "codemode.access_denied",
      invalid: "codemode.tool_input_invalid",
      "not found": "codemode.file_not_found",
      unknown: "codemode.tool_failure",
      aborted: "CANCELLED",
      "cancel before entry": "CANCELLED",
    };
    const failureKinds: Partial<Record<CapabilityState, string>> = {
      denied: "ACCESS_DENIED",
      "symlink denied": "ACCESS_DENIED",
      "ask denied": "ACCESS_DENIED",
      "triage denied": "ACCESS_DENIED",
      "verification denied": "ACCESS_DENIED",
      invalid: "TOOL_INPUT_INVALID",
      "not found": "FILE_NOT_FOUND",
      unknown: "UNKNOWN",
      "cancel before entry": "CANCELLED",
    };
    const name = capabilityName(kind);
    const checkpoints: Record<string, unknown> = {};
    let admitted = 0;
    let completed = 0;
    let executed = 0;
    let transferred = 0;
    const count = kind === "call limit" ? CODE_MODE_MAX_TOOL_CALLS + 1 : 1;
    const calls: { tool: string; status: string; input: { id: number } }[] = [];
    const events: unknown[] = [];
    const traces: unknown[] = [];
    for (let index = 0; index < count; index += 1) {
      const error = index === CODE_MODE_MAX_TOOL_CALLS ? "LIMIT_EXCEEDED" : category[kind];
      const reached =
        !["aborted", "missing", "outside catalogue"].includes(kind) &&
        index < CODE_MODE_MAX_TOOL_CALLS;
      if (reached) admitted += 1;
      if (reached && kind !== "cancel before entry") {
        executed += 1;
        calls.push({
          tool: name,
          status: error === undefined ? "completed" : "error",
          input: { id },
        });
        events.push({
          kind: "tool",
          role: "specialist",
          toolName: `codemode.${name}`,
          ok: error === undefined,
          provider: "unknown",
          model: "unknown",
        });
      }
      const value =
        kind === "coverage overflow"
          ? {
              truncated: true,
              reason: "transfer_byte_limit",
              coverage: { complete: true },
              truncation: { truncated: true, reason: "transfer_byte_limit" },
            }
          : {
              id,
              ...(kind === "truncated search" || kind === "truncated inventory"
                ? { truncated: true }
                : {}),
              ...(kind === "truncated search" ? { failureKind: "SEARCH_TRUNCATED" } : {}),
              ...(kind === "evidence delivery"
                ? { path: "src/a.ts", content: "line one", coverage: { complete: true } }
                : {}),
              truncation: null,
            };
      const evidence =
        kind === "evidence delivery"
          ? [
              {
                path: "src/a.ts",
                startLine: 1,
                endLine: 1,
                contentHash: createHash("sha256").update("line one").digest("hex"),
                headSha: "head-1",
                tool: name,
                descriptor: {
                  version: 1,
                  kind: "file_range",
                  path: "src/a.ts",
                  startLine: 1,
                  endLine: 1,
                  contentHash: createHash("sha256").update("line one").digest("hex"),
                  headSha: "head-1",
                },
              },
            ]
          : [];
      const opened = kind === "evidence delivery" ? ["src/a.ts"] : [];
      if (error === undefined) {
        completed += 1;
        transferred += bytes(JSON.stringify(value));
      }
      if (reached) {
        traces.push({ opened: name, input: { id } });
        traces.push(
          error === undefined
            ? { status: "completed", output: value, outputBytes: bytes(JSON.stringify(value)) }
            : { status: "error", errorKind: failureKinds[kind] },
        );
      }
      checkpoints[`call ${index}`] = {
        result: error === undefined ? { value } : { error },
        admitted,
        completed,
        transferred,
        calls: [...calls],
        executed,
        events: [...events],
        traces: [...traces],
        evidence,
        opened,
      };
    }
    return checkpoints;
  },
  driver: async ({ kind, id }, observe) => {
    let executed = 0;
    const events: unknown[] = [];
    const traces: unknown[] = [];
    const ledger = createEvidenceLedger("head-1");
    const executor = async () => {
      executed += 1;
      if (kind in executorFailures) {
        const config = executorFailures[kind as keyof typeof executorFailures];
        throw new AppError(config);
      }
      if (kind === "not found") throw new Error("Fixture is missing from checkout");
      if (kind === "unknown") throw new Error("Fixture errored");
      return {
        id,
        ...(kind === "truncated search" || kind === "truncated inventory"
          ? { truncated: true }
          : {}),
        ...(kind === "evidence delivery"
          ? { path: "src/a.ts", content: "line one", coverage: { complete: true } }
          : {}),
        ...(kind === "coverage overflow"
          ? {
              coverage: { complete: true },
              payload: Object.fromEntries(
                Array.from({ length: 10 }, (_, key) => [`k${key}`, "x".repeat(30_000)]),
              ),
            }
          : {}),
      };
    };
    const controller = new AbortController();
    if (kind === "aborted") controller.abort();
    const capabilities = {
      searchWorkspace: executor,
      listChangedFiles: executor,
      ordinaryFixture: executor,
    };
    const bridge = createCodeModeCapabilityBridge({
      capabilities,
      signal: controller.signal,
      evidenceLedger: ledger,
      headSha: "head-1",
      emit: (event) => events.push(event),
      traceHostCall: (opened, input) => {
        traces.push({ opened, input });
        if (kind === "cancel before entry") controller.abort();
        return (receipt) => {
          traces.push(receipt);
        };
      },
    });
    const count = kind === "call limit" ? CODE_MODE_MAX_TOOL_CALLS + 1 : 1;
    for (let index = 0; index < count; index += 1) {
      let result: unknown;
      try {
        result = { value: await bridge.invoke(capabilityName(kind), { id }) };
      } catch (error) {
        result = { error: error instanceof Error && "code" in error ? error.code : String(error) };
      }
      observe(`call ${index}`, {
        result,
        admitted: bridge.admittedHostCalls,
        completed: bridge.completedHostCalls,
        transferred: bridge.transferredBytes,
        calls: [...bridge.toolCalls],
        executed,
        events: [...events],
        traces: [...traces],
        evidence: ledger.snapshot().map(({ recordedAt: _recordedAt, ...rest }) => rest),
        opened: ledger.openedPaths(),
      });
    }
    observe("reach", kind);
  },
  check: (_plan, trace, expected) => compare(trace, capabilityLaw, expected),
  calibrations: [
    {
      name: "an unavailable capability consumes admission",
      law: capabilityLaw,
      history: { constructed: "missing" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "call 0"
            ? { ...entry, value: { ...(entry.value as Record<string, unknown>), admitted: 1 } }
            : entry,
        ),
    },
  ],
});

const concurrentLaw = "concurrent capability calls have independent receipts";
const concurrentStates = ["at capacity", "queued", "cancel queued"] as const;
const concurrentHistory = fc.record({
  kind: fc.constantFrom(...concurrentStates),
  waiting: fc.integer({ min: 1, max: 4 }),
});

oracleProperty({
  id: "workspace-codemode-concurrent-receipts",
  owns: ["src/agent/codemode/capabilities.ts#createCodeModeCapabilityBridge"],
  law: {
    statement:
      "For every batch of concurrent host calls, the in-flight cap bounds executor entry, each admitted executor has a unique call ID, and cancelled queued calls do not enter.",
    authority:
      "docs/configuration.md Code Mode host in-flight allowance; AgentToolCallContext.toolCallId identifies a single call.",
    limits:
      "One simultaneous batch using a shared settlement barrier, and cancellation before releasing that barrier. No provider or sandbox timing.",
  },
  histories: {
    arbitrary: concurrentHistory,
    runs: 25,
    fixedSeeds: [seed],
    bases: 1,
    states: [...concurrentStates],
    constructed: concurrentStates.map((kind) => ({
      name: kind,
      enters: [kind],
      build: (base: Generated<typeof concurrentHistory>) => ({ ...base, kind }),
    })),
  },
  model: ({ kind, waiting }) => {
    const capacity = CODE_MODE_HOST_IN_FLIGHT;
    const count = capacity + (kind === "at capacity" ? 0 : waiting);
    const completed = kind === "cancel queued" ? capacity : count;
    const snapshot = (entered: number, settled: number, peak: number) => ({
      admitted: count,
      entered,
      unique: entered,
      settled,
      peak,
    });
    return {
      pending: snapshot(capacity, 0, capacity),
      receipts: Array.from({ length: count }, (_, index) =>
        index < completed ? { value: { index, truncation: null } } : { error: "CANCELLED" },
      ),
      settled: snapshot(completed, completed, capacity),
    };
  },
  driver: async ({ kind, waiting }, observe) => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const controller = new AbortController();
    const ids: Array<string | undefined> = [];
    let active = 0;
    let peak = 0;
    const bridge = createCodeModeCapabilityBridge({
      signal: controller.signal,
      capabilities: {
        findFiles: async ({ index }, context) => {
          ids.push(context?.toolCallId);
          active += 1;
          peak = Math.max(active, peak);
          try {
            await pending;
            return { index };
          } finally {
            active -= 1;
          }
        },
      },
    });
    const snapshot = () => ({
      admitted: bridge.admittedHostCalls,
      entered: ids.length,
      unique: new Set(ids.filter(Boolean)).size,
      settled: bridge.completedHostCalls,
      peak,
    });
    const count = CODE_MODE_HOST_IN_FLIGHT + (kind === "at capacity" ? 0 : waiting);
    const calls = Array.from({ length: count }, (_, index) =>
      bridge.invoke("findFiles", { index }).then(
        (value) => ({ value }),
        (error: unknown) => ({
          error: error instanceof Error && "code" in error ? error.code : String(error),
        }),
      ),
    );
    // Drain admission microtasks while executor promises are still held.
    await setImmediate();
    observe("pending", snapshot());
    if (kind === "cancel queued") controller.abort();
    release();
    observe("receipts", await Promise.all(calls));
    observe("settled", snapshot());
    observe("reach", kind);
  },
  check: (_plan, trace, expected) => compare(trace, concurrentLaw, expected),
  calibrations: [
    {
      name: "concurrent calls reuse one receipt identity",
      law: concurrentLaw,
      history: { constructed: "queued" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "pending"
            ? { ...entry, value: { ...(entry.value as Record<string, unknown>), unique: 1 } }
            : entry,
        ),
    },
  ],
});

const turnLaw = "the reserved terminal attempt is admitted once per tool turn";
const turnStates = [
  "reserve then repair",
  "reserve then exhaust",
  "mixed",
  "duplicate within reserved turn",
  "zero unreserved",
  "unreserved",
  "unbounded",
  "empty after exhaustion",
] as const;
const turnHistory = fc.record({
  kind: fc.constantFrom(...turnStates),
  limit: fc.integer({ min: 1, max: 5 }),
  terminal: fc.constantFrom("submitDescription", "publish_thread"),
});
const toolMessage = {
  role: "assistant",
  content: [],
  api: "openai-completions",
  provider: "openai",
  model: "fixture",
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "toolUse",
  timestamp: 0,
} satisfies AssistantMessage;

function turnInputs({ kind, limit, terminal }: Generated<typeof turnHistory>) {
  const reservedTerminalTool =
    kind === "zero unreserved" || kind === "unreserved" ? undefined : terminal;
  const maxToolRounds = kind === "unbounded" ? undefined : kind === "zero unreserved" ? 0 : limit;
  const read = { toolName: "read", good: true };
  const submit = { toolName: terminal, good: true };
  const failed = { toolName: terminal, good: false };
  const investigation = Array.from({ length: limit }, () => [read]);
  const turns =
    kind === "unbounded"
      ? [[read, submit], [read]]
      : kind === "zero unreserved"
        ? [[read]]
        : kind === "unreserved"
          ? investigation
          : kind === "mixed"
            ? [[read, failed], ...investigation.slice(1), [submit]]
            : kind === "duplicate within reserved turn"
              ? [...investigation, [submit, submit], [read, submit]]
              : kind === "empty after exhaustion"
                ? [...investigation, [failed], [failed], []]
                : [
                    ...investigation,
                    [read, failed],
                    [kind === "reserve then exhaust" ? failed : submit],
                  ];
  return { reservedTerminalTool, maxToolRounds, turns };
}

oracleProperty({
  id: "workspace-tool-turn-budget",
  work: { ratio: 1.01 },
  owns: ["src/agent/runtime/turnToolBudget.ts"],
  law: {
    statement:
      "For every budgeted send, investigation rounds consume their allowance once per admitted turn; the reserved tool gets one admission per turn and one repair on failure, success ends the send, and a turn with no tool result consumes nothing and ends nothing.",
    authority:
      "PR #933; test/piSession.seam.test.ts reserved terminal turns; Pi's FinishTurn contract (an empty turn has no result to finish); TASK-3 no overrun.",
    limits:
      "Pi's beforeToolCall, finishTurn, turn_end ordering, with a result for each invocation including blocked calls; no provider retries between these hooks.",
  },
  histories: {
    arbitrary: turnHistory,
    runs: 25,
    fixedSeeds: [seed],
    bases: 1,
    states: [...turnStates],
    constructed: turnStates.map((kind) => ({
      name: kind,
      enters: [kind],
      build: (base: Generated<typeof turnHistory>) => ({ ...base, kind }),
    })),
  },
  model: (history) => {
    const { reservedTerminalTool: terminal, maxToolRounds: limit, turns } = turnInputs(history);
    const journal: { searched: boolean; submission?: boolean }[] = [];
    const checkpoints: Record<string, unknown> = {};
    for (const [index, turn] of turns.entries()) {
      const searches = journal.filter((receipt) => receipt.searched).length;
      const earlier = journal.flatMap((receipt) =>
        receipt.submission === undefined ? [] : [receipt.submission],
      );
      const active = limit !== undefined;
      const terminalOnlyBefore = active && terminal !== undefined && searches >= limit;
      const stoppedBefore =
        active &&
        (terminal === undefined
          ? searches >= limit
          : earlier.length >= 2 && !earlier.includes(true));
      let submission: boolean | undefined;
      let searched = false;
      const admitted = turn.map(({ toolName, good }) => {
        if (!active) return true;
        if (earlier.includes(true) || stoppedBefore) return false;
        if (toolName === terminal) {
          if (submission !== undefined) return false;
          submission = good;
        } else {
          if (searches >= limit) return false;
          searched = true;
        }
        return true;
      });
      journal.push({ searched, submission });
      const allSubmissions = submission === undefined ? earlier : [...earlier, submission];
      const exhausted =
        active &&
        (terminal === undefined
          ? searches + Number(searched) >= limit
          : allSubmissions.length === 2 && !allSubmissions.includes(true));
      checkpoints[`turn ${index}`] = {
        terminalOnlyBefore,
        admitted,
        end: active && turn.length > 0 && (exhausted || allSubmissions.includes(true)),
        terminalOnly: active && terminal !== undefined && searches + Number(searched) >= limit,
        stopped: exhausted,
      };
    }
    return checkpoints;
  },
  driver: async (history, observe) => {
    const { turns, ...options } = turnInputs(history);
    const budget = createTurnToolBudget(options);
    for (const [index, turn] of turns.entries()) {
      let checkpoint: Record<string, unknown>;
      try {
        const terminalOnlyBefore = budget.terminalOnly;
        const admitted = turn.map(
          ({ toolName }) => budget.beforeToolCall(toolName)?.block !== true,
        );
        const toolResults = turn.map(({ toolName, good }, callIndex) => ({
          role: "toolResult" as const,
          toolCallId: String(callIndex),
          toolName,
          content: [],
          isError: !admitted[callIndex] || !good,
          timestamp: 0,
        }));
        const end =
          (
            await budget.finishTurn({
              toolResults,
              message: toolMessage,
              context: { messages: [] },
              newMessages: [],
            })
          )?.action === "end";
        budget.observeTurn(toolResults);
        checkpoint = {
          terminalOnlyBefore,
          admitted,
          end,
          terminalOnly: budget.terminalOnly,
          stopped: budget.stopped,
        };
      } catch (error) {
        checkpoint = { thrown: error instanceof Error ? error.name : String(error) };
      }
      observe(`turn ${index}`, checkpoint);
    }
    observe("reach", history.kind);
  },
  check: (_plan, trace, expected) => compare(trace, turnLaw, expected),
  calibrations: [
    {
      name: "extra submit enters the reserved slot",
      law: turnLaw,
      history: { constructed: "duplicate within reserved turn" },
      corrupt: (trace, { limit }) =>
        trace.map((entry) =>
          entry.checkpoint === `turn ${limit}`
            ? {
                ...entry,
                value: { ...(entry.value as Record<string, unknown>), admitted: [true, true] },
              }
            : entry,
        ),
    },
  ],
});

const argumentsLaw = "provider arguments are bounded before forwarding";
const argumentStates = [
  "within",
  "exact",
  "oversized",
  "malformed",
  "streamed",
  "split whitespace",
  "within execute",
  "oversized execute",
  "unregistered execute",
  "aborted stream",
] as const;
const argumentHistory = fc.record({
  kind: fc.constantFrom(...argumentStates),
  event: fc.constantFrom("toolcall_end", "done"),
  salt: fc.integer({ min: 0, max: 7 }),
  shape: fc.constantFrom("array", "null", "string", "missing"),
});

function argumentInputs({ kind, event, salt, shape }: Generated<typeof argumentHistory>) {
  const execute =
    kind === "within execute" || kind === "oversized execute" || kind === "unregistered execute";
  const name = execute ? "execute" : "fixture";
  const registered = kind !== "unregistered execute";
  const limit =
    execute && registered
      ? SESSION_CODE_MODE_ARGUMENT_MAX_CHARS
      : SESSION_TOOL_CALL_ARGUMENT_MAX_CHARS;
  const length =
    kind === "exact"
      ? limit
      : kind === "oversized" || kind === "oversized execute" || !registered
        ? limit + 1 + salt
        : kind === "within execute"
          ? SESSION_TOOL_CALL_ARGUMENT_MAX_CHARS + 1 + salt
          : 32 + salt;
  const encoded = { text: "x".repeat(length - '{"text":""}'.length) };
  const invalid = { array: [], null: null, string: "oops", missing: undefined }[shape];
  const deltas =
    kind === "streamed"
      ? ["x".repeat(limit + 1 + salt)]
      : kind === "split whitespace"
        ? [" ".repeat(limit - salt), "\t".repeat(salt + 1)]
        : [];
  return {
    name,
    registered,
    limit,
    length,
    value: kind === "malformed" ? invalid : encoded,
    deltas,
    event,
  };
}

function failingStream(error: Error) {
  const reject = () => Promise.reject(error);
  const stream = {
    next: reject,
    return: reject,
    throw: reject,
    result: reject,
    [Symbol.asyncIterator]() {
      return this;
    },
  };
  return stream as unknown as AssistantMessageEventStream;
}

oracleProperty({
  id: "workspace-final-tool-argument-guard",
  owns: ["src/agent/runtime/toolCallArgumentGuard.ts"],
  law: {
    statement:
      "For every staged tool call, refuse oversized deltas or final JSON and malformed final argument objects before forwarding the offending event, retaining provider usage and a local guard error.",
    authority: "docs/configuration.md Tool call argument limits; PR #935; TASK-3.",
    limits:
      "Single content index with deterministic provider events. The provider parser and tool-specific argument schemas are outside this law.",
  },
  histories: {
    arbitrary: argumentHistory,
    runs: 25,
    fixedSeeds: [seed],
    bases: 1,
    states: [...argumentStates, "final end", "final done"],
    constructed: [
      ...argumentStates.map((kind) => ({
        name: kind,
        enters: [kind],
        build: (base: Generated<typeof argumentHistory>) => ({ ...base, kind }),
      })),
      {
        name: "oversize at toolcall_end",
        enters: ["final end"],
        build: (base) => ({ ...base, kind: "oversized", event: "toolcall_end" }),
      },
      {
        name: "oversize at done",
        enters: ["final done"],
        build: (base) => ({ ...base, kind: "oversized", event: "done" }),
      },
    ],
  },
  model: (history) => {
    const { kind } = history;
    const { length, limit, deltas, name, registered, event } = argumentInputs(history);
    const streamed = deltas.join("");
    const charCount = Math.max(streamed.length, length);
    const malformed = kind === "malformed";
    const aborted = kind === "aborted stream";
    const oversized = charCount > limit;
    const error = malformed
      ? "provider.request_failed"
      : oversized
        ? "provider.tool_call_arguments_exceeded"
        : null;
    const events = aborted
      ? ["error"]
      : error === null
        ? [
            ...deltas.map(() => "toolcall_delta"),
            ...(event === "toolcall_end" ? [event] : []),
            "done",
          ]
        : [...deltas.slice(0, -1).map(() => "toolcall_delta"), "error"];
    return {
      events,
      reasons: aborted ? ["aborted"] : error === null ? [] : ["error"],
      settlement: {
        usage: toolMessage.usage,
        stopReason: aborted ? "aborted" : error === null ? "toolUse" : "error",
        guardError: aborted ? null : error,
        guardMessage: aborted
          ? null
          : malformed
            ? "Final tool call arguments must be a JSON object."
            : oversized
              ? `Tool call arguments exceeded ${limit} characters`
              : null,
        stops: error === null ? [] : [error],
        logs: oversized
          ? [
              {
                toolName: registered ? name : "unknown",
                argumentChars: charCount,
                whitespaceChars: streamed.match(/[ \t\r\n]/g)?.length ?? 0,
                longestWhitespaceRun: Math.max(
                  0,
                  ...(streamed.match(/[ \t\r\n]+/g) ?? []).map((part) => part.length),
                ),
              },
            ]
          : [],
      },
    };
  },
  driver: async (history, observe) => {
    const { name, registered, value, deltas, event } = argumentInputs(history);
    const aborted = history.kind === "aborted stream";
    const stream = aborted
      ? failingStream(new Error("stream aborted"))
      : createAssistantMessageEventStream();
    const stops: string[] = [];
    const logs: unknown[] = [];
    const message: AssistantMessage = { ...toolMessage };
    const toolCall = { type: "toolCall", id: "call", name, arguments: value } as ToolCall;
    message.content = [toolCall];
    const guarded = guardToolCallArguments({
      stream,
      toolNames: new Set(registered ? [name] : []),
      stop: (error) => stops.push(error.code),
      failure: (_error, usage) => ({
        ...toolMessage,
        stopReason: aborted ? "aborted" : "error",
        usage: usage ?? toolMessage.usage,
      }),
      onRunaway: (receipt) => logs.push(receipt),
    });
    if (!aborted) {
      for (const delta of deltas)
        stream.push({ type: "toolcall_delta", contentIndex: 0, delta, partial: message });
      if (event === "toolcall_end")
        stream.push({ type: event, contentIndex: 0, toolCall, partial: message });
      stream.push({ type: "done", reason: "toolUse", message });
    }
    const events = [];
    const reasons = [];
    for await (const output of guarded) {
      events.push(output.type);
      if (output.type === "error") reasons.push(output.reason);
    }
    const result = await guarded.result();
    observe("events", events);
    observe("reasons", reasons);
    observe("settlement", {
      usage: result.usage,
      stopReason: result.stopReason,
      guardError: toolCallArgumentFailure(result)?.code ?? null,
      guardMessage: toolCallArgumentFailure(result)?.message ?? null,
      stops,
      logs,
    });
    observe("reach", history.kind);
    if (history.kind === "oversized")
      observe("reach", event === "toolcall_end" ? "final end" : "final done");
  },
  check: (_plan, trace, expected) => compare(trace, argumentsLaw, expected),
  calibrations: [
    {
      name: "a final-only oversized call is forwarded",
      law: argumentsLaw,
      history: { constructed: "oversize at done" },
      corrupt: (trace) => corruptAt(trace, "events", ["done"]),
    },
  ],
});
