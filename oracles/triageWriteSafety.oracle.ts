/**
 * Triage can write and stage only authorized checkout files, replay only approved
 * preview hunks, and commit only with single-line Git identities. This oracle checks
 * the write policy, preview selection and verdict mapping, diff paths, and attribution
 * at each API result.
 *
 * ```ts
 * await assertTriageWritablePath({ root, path: ".git/config", mode: "edit", implicatedPaths }) // → blocked
 * approvedPreviewHunks({ hunks, approvedIds: new Set() }) // → []
 * pathsFromUnifiedDiff("diff --git a/old.ts b/new.ts\nrename from old.ts\nrename to new.ts\n") // → ["old.ts", "new.ts"]
 * formatCoAuthoredByTrailer({ name: "Bot", email: "bot@example.com" }) // → "Co-authored-by: Bot <bot@example.com>"
 * ```
 *
 * A leaf that does not exist can still have a symlink ancestor. A preview's old
 * fix SHA cannot prove that the fix replayed, and a rename cannot be staged by
 * its destination alone.
 *
 * For every path in the fixture, normalize separators and leading "./" and refuse
 * traversal, control paths, and symlink paths even when implicated. Edits require
 * an implicated file; new files must be docs, Markdown or tests; staging accepts
 * either class, but not a directory. This includes paths that are not repository
 * relative, such as absolute, drive-prefixed or NUL-containing paths. Authority:
 * the Lane 4 assignment, the triage workspace tool contracts, and
 * docs/operations.md, "Triage", for the blocked path classes.
 *
 * For every matching preview, only current and unexcluded preview threads can be
 * approved, only their nonblank hunks can be replayed, and a fixed verdict needs
 * the actual replay commit. Every replayed patch is newline-terminated, because
 * Git refuses a patch whose last line is truncated. Applying that patch to a
 * clean checkout leaves exactly the previewed files, and a corrupt patch is
 * refused without writing. Authority: docs/operations.md, "Triage", git-apply(1),
 * and the stored-preview regression in test/triageRender.test.ts.
 *
 * For every represented Git patch, return exactly the touched file paths in
 * patch order, once each, never /dev/null or an unsafe header path. A rename
 * touches both its source and destination; a copy touches only its destination.
 * A header whose decoded name is not valid UTF-8 is refused, not decoded
 * lossily. Authority: the Lane 4 assignment and Git's diff-format patch path
 * contract.
 *
 * For every represented GitHub issuer, use the valid human identity with the App
 * as co-author, or use the App alone when the issuer cannot be resolved. Only a
 * valid identity can be serialized as one co-author trailer. Authority:
 * docs/operations.md, "Triage", and the Lane 4 attribution requirement.
 *
 * The model reads fixture path classes, ID membership, the patch's pre-encoding
 * paths and identity fields. The driver observes real files and symlinks, replay
 * transport entries and commit receipts, real `git apply` on a scratch repository,
 * and all returned values. The histories do not cover concurrent filesystem
 * mutations, preview lookup/head matching in the executor, patch conflicts, binary
 * patches, or email deliverability.
 */

import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import {
  buildTriageCommitAttribution,
  formatCoAuthoredByTrailer,
  gitPersonFromGithubUser,
} from "../src/agent/triage/commitAttribution.ts";
import { pathsFromUnifiedDiff } from "../src/agent/triage/diffPaths.ts";
import {
  applyGitDiff,
  approvedPreviewHunks,
  approvedPreviewThreads,
  previewApprovalSets,
  remapBulkPayload,
  replayPreviewHunks,
} from "../src/agent/triage/previewApproval.ts";
import {
  assertTriageStagePaths,
  assertTriageWritablePath,
  isTriageControlPath,
  isTriageSafeNewFilePath,
  normalizeRepoRelativePath,
} from "../src/agent/triage/triageWritePolicy.ts";
import type { WritablePrCheckout } from "../src/prWorkspace/writablePrCheckout.ts";
import type { BotFindingThread } from "../src/review/run/reviewPriorFeedback.ts";
import type { TriageVerdict } from "../src/review/triageSchema.ts";
import { errorMessage } from "../src/errors/errorMessage.ts";

const fixedSeeds = [725443];
const slug = fc.string({ unit: fc.constantFrom("a", "b", "Z", "7"), minLength: 1, maxLength: 6 });
type Generated<A> = A extends fc.Arbitrary<infer T> ? T : never;

const writeCases = [
  "source",
  "docs",
  "test",
  "markdown",
  "workflow",
  "git",
  "bot config",
  "dotfile",
  "secret",
  "manifest",
  "deployment",
  "jsonc",
  "traversal",
  "absolute",
  "drive absolute",
  "nul path",
  "directory",
  "linked leaf",
  "linked ancestor",
  "dangling leaf",
  "internal link",
] as const;
const writeHistory = fc.record({
  scenario: fc.constantFrom(...writeCases),
  slug,
  windows: fc.boolean(),
  prefixCount: fc.integer({ min: 0, max: 2 }),
  implicated: fc.boolean(),
});
type WriteHistory = Generated<typeof writeHistory>;

function writeFixture({ scenario, slug: name }: WriteHistory) {
  const fixtures = {
    source: `src/${name}.ts`,
    docs: `docs/nested/${name}.txt`,
    test: `src/${name}.spec.ts`,
    markdown: `notes/${name}.md`,
    workflow: `.GITHUB/workflows/${name}.yml`,
    git: ".git/config",
    "bot config": ".pr-agent/operation-intent.mdc",
    dotfile: `docs/.${name}.md`,
    secret: `docs/${name}.pem`,
    manifest: "src/package.json",
    deployment: `deploy/${name}.md`,
    jsonc: `docs/${name}.JsOnC`,
    traversal: `docs/../${name}.md`,
    absolute: `/docs/${name}.md`,
    "drive absolute": `C:/docs/${name}.md`,
    "nul path": `docs/${name}\0.md`,
    directory: "docs",
    "linked leaf": "docs/linked.md",
    "linked ancestor": `docs/redirect/missing/${name}.md`,
    "dangling leaf": "docs/dangling.md",
    "internal link": "docs/internal.md",
  };
  return fixtures[scenario];
}

const controlFixtures = new Set([
  "workflow",
  "git",
  "bot config",
  "dotfile",
  "secret",
  "manifest",
  "deployment",
  "jsonc",
]);
const invalidRepoPathFixtures = new Set(["traversal", "absolute", "drive absolute", "nul path"]);
const linkFixtures = new Set(["linked leaf", "linked ancestor", "dangling leaf", "internal link"]);
const docsFixtures = new Set([
  "docs",
  "test",
  "markdown",
  "linked leaf",
  "linked ancestor",
  "dangling leaf",
  "internal link",
]);
const writeLaw = "only authorized checkout files can be written or staged";

function checkoutRefusal(history: WriteHistory) {
  if (linkFixtures.has(history.scenario)) return "triage.symlink_escape_blocked";
  if (history.scenario === "directory") return "triage.path_not_file";
  return null;
}

function writeExpectation(history: WriteHistory, mode: "edit" | "create" | "stage") {
  const normalized = writeFixture(history);
  if (invalidRepoPathFixtures.has(history.scenario)) return "pr_workspace.path_traversal";
  if (controlFixtures.has(history.scenario)) return "triage.control_path_blocked";
  const refusal = checkoutRefusal(history);
  const safeNew = docsFixtures.has(history.scenario);
  if (mode === "create" && !safeNew) return "triage.unsafe_new_file_blocked";
  if (mode === "edit" && !history.implicated) return "triage.path_not_implicated";
  if (mode === "stage" && !safeNew && !history.implicated) return "triage.path_not_implicated";
  return refusal ?? normalized;
}

function permitModel(history: WriteHistory) {
  const normalized = writeFixture(history);
  const batch = writeExpectation(history, "stage");
  return {
    normalized,
    control: controlFixtures.has(history.scenario),
    safeNew: docsFixtures.has(history.scenario),
    edit: writeExpectation(history, "edit"),
    create: writeExpectation(history, "create"),
    stage: writeExpectation(history, "stage"),
    batch: batch === normalized ? ["src/ordinary.ts", normalized] : batch,
  };
}

oracleProperty({
  id: "triage-write-permission",
  owns: ["src/agent/triage/triageWritePolicy.ts"],
  law: {
    statement:
      "For every represented path, edits require inventory authority, creations require safe file classes, and neither can write or stage control, traversal, directory or symlink paths.",
    authority:
      "Lane 4 assignment; docs/operations.md, Triage, for the blocked path classes; triageWorkspaceTools.ts tool contracts.",
    limits:
      "Static checkout on a POSIX filesystem; does not perform a Git write or test concurrent replacement of path components.",
  },
  histories: {
    arbitrary: writeHistory,
    runs: 25,
    fixedSeeds,
    bases: 1,
    states: [...writeCases],
    constructed: [
      ...writeCases.map((scenario) => ({
        name: scenario,
        enters: [scenario],
        build: (base: WriteHistory) => ({
          ...base,
          scenario,
          implicated: scenario !== "source",
          prefixCount: 2,
          windows: true,
        }),
      })),
      {
        name: "implicated source",
        enters: ["source"],
        build: (base: WriteHistory) => ({
          ...base,
          scenario: "source",
          implicated: true,
        }),
      },
    ],
  },
  model: permitModel,
  driver: async (history, observe) => {
    const normalized = writeFixture(history);
    const decorated = "./".repeat(history.prefixCount) + normalized;
    const path = history.windows ? decorated.split("/").join("\\") : decorated;
    observe("reach", history.scenario);
    observe("normalized", normalizeRepoRelativePath(path));
    observe("control", isTriageControlPath(path));
    observe("safeNew", isTriageSafeNewFilePath(path));

    const temp = await mkdtemp(join(tmpdir(), "triage-write-oracle-"));
    try {
      const root = join(temp, "repo");
      const outside = join(temp, "repo-sibling");
      await mkdir(join(root, "docs"), { recursive: true });
      await mkdir(join(root, "src"));
      await writeFile(join(root, "src", "ordinary.ts"), "");
      await mkdir(outside);
      await writeFile(join(outside, "linked.md"), "");
      await symlink(join(outside, "linked.md"), join(root, "docs", "linked.md"));
      await symlink(outside, join(root, "docs", "redirect"));
      await symlink(join(outside, "missing.md"), join(root, "docs", "dangling.md"));
      await symlink(join(root, "src", "ordinary.ts"), join(root, "docs", "internal.md"));

      const implicatedPaths = new Set([
        "src/ordinary.ts",
        ...(history.implicated ? [normalized] : []),
      ]);
      for (const mode of ["edit", "create", "stage"] as const) {
        const result = await assertTriageWritablePath({ root, path, mode, implicatedPaths })
          .then(({ fullPath, relativePath }) =>
            fullPath === join(root, relativePath) ? relativePath : { fullPath, relativePath },
          )
          .catch(writeRefusal);
        observe(mode, result);
      }
      observe(
        "batch",
        await assertTriageStagePaths({
          root,
          files: ["./src/ordinary.ts", path],
          implicatedPaths,
        }).catch(writeRefusal),
      );
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  },
  check: (_history, trace, expected) => {
    for (const [checkpoint, value] of Object.entries(expected)) {
      const difference = differs(
        checkpoint,
        writeLaw,
        trace.find((entry) => entry.checkpoint === checkpoint)?.value,
        value,
      );
      if (difference) return difference;
    }
    return pass;
  },
  calibrations: [
    {
      name: "creation accepts a symlink ancestor",
      law: writeLaw,
      history: { constructed: "linked ancestor" },
      corrupt: (trace, history) =>
        trace.map((entry) =>
          entry.checkpoint === "create" ? { ...entry, value: writeFixture(history) } : entry,
        ),
    },
  ],
});

function writeRefusal(error: unknown) {
  if (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    (error.code.startsWith("triage.") || error.code === "pr_workspace.path_traversal")
  ) {
    return error.code;
  }
  return error;
}

const previewCases = [
  "approved",
  "excluded",
  "unlisted",
  "unlisted and excluded",
  "no longer current",
  "blank",
  "unterminated diff",
  "no diff paths",
  "no commit",
  "report only",
] as const;
const previewHistory = fc.record({
  entries: fc.array(fc.constantFrom(...previewCases), {
    minLength: 1,
    maxLength: previewCases.length,
  }),
  first: fc.integer({ min: 1, max: 100000 }),
  slug,
  reportVerdict: fc.constantFrom("already-resolved", "skipped", "dismissed"),
});
type PreviewHistory = Generated<typeof previewHistory>;
const previewLaw = "bulk apply replays only the approved preview";
const previewSha = "a".repeat(40);
const appliedSha = "b".repeat(40);

function previewFixture({ entries, first, slug: name, reportVerdict }: PreviewHistory) {
  const rows = entries.map((scenario, index) => {
    const id = first + index;
    const path = `src/${name}-${id}.ts`;
    const thread: BotFindingThread = {
      rootCommentId: id,
      lens: "review",
      path,
      line: 1,
      severity: "P1",
      titleSnippet: name,
      humanReplies: [],
      threadUrl: `https://example.com/comments/${id}`,
    };
    const diff =
      scenario === "blank"
        ? " \t\n"
        : scenario === "no diff paths"
          ? "not a file diff"
          : scenario === "unterminated diff"
            ? `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-before\n+after`
            : `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-before\n+after\n`;
    const verdict: TriageVerdict =
      scenario !== "report only"
        ? { verdict: "fixed", threadRootCommentId: id, commitSha: previewSha, evidence: name }
        : reportVerdict === "skipped"
          ? { verdict: reportVerdict, threadRootCommentId: id, reason: name }
          : { verdict: reportVerdict, threadRootCommentId: id, evidence: name };
    return {
      id,
      path,
      scenario,
      thread,
      hunk: { threadRootCommentId: id, subject: `fix: ${name}-${id}`, diff },
      verdict,
    };
  });
  return rows;
}

function approvalModel(history: PreviewHistory) {
  const rows = previewFixture(history);
  const approvedRows = rows.filter(
    ({ scenario }) =>
      !["excluded", "unlisted", "unlisted and excluded", "no longer current"].includes(scenario),
  );
  const approvedHunkRows = approvedRows.filter(({ scenario }) => scenario !== "blank");
  const attemptedRows = approvedHunkRows.filter(({ scenario }) => scenario !== "no diff paths");
  const appliedRows = attemptedRows.filter(({ scenario }) => scenario !== "no commit");
  const approval = approvedRows.map(({ thread }) => thread);
  const hunks = approvedHunkRows.map(({ hunk }) => hunk);
  const verdicts: TriageVerdict[] = [];
  for (const { id, verdict } of approvedRows) {
    if (verdict.verdict !== "fixed") verdicts.push(verdict);
    else if (appliedRows.some((row) => row.id === id))
      verdicts.push({ ...verdict, commitSha: appliedSha });
  }
  return {
    threads: approval,
    hunks,
    approval: {
      approvedInventory: approval,
      approvedHunks: hunks,
      approvedIds: new Set(approvedRows.map(({ id }) => id)),
      excludedIds: new Set(
        rows
          .filter(({ scenario }) => scenario === "excluded" || scenario === "unlisted and excluded")
          .map(({ id }) => id),
      ),
      notInPreviewIds: new Set(
        rows
          .filter(({ scenario }) => scenario === "unlisted" || scenario === "unlisted and excluded")
          .map(({ id }) => id),
      ),
    },
    effects: attemptedRows.flatMap(({ hunk, path, scenario }) => [
      { apply: hunk.diff },
      { commit: { files: [path], subject: hunk.subject } },
      ...(scenario === "no commit" ? [{ reset: true }] : []),
    ]),
    replay: {
      commitByThreadRootCommentId: new Map(appliedRows.map(({ id }) => [id, appliedSha])),
      commitErrors: approvedHunkRows.flatMap(({ id, scenario }) =>
        scenario === "no diff paths"
          ? [{ threadRootCommentId: id, error: "preview hunk has no applyable paths" }]
          : scenario === "no commit"
            ? [{ threadRootCommentId: id, error: "commit refused" }]
            : [],
      ),
    },
    payload: { verdicts },
  };
}

oracleProperty({
  id: "triage-preview-approval",
  owns: [
    "src/agent/triage/previewApproval.ts#approvedPreviewThreads",
    "src/agent/triage/previewApproval.ts#approvedPreviewHunks",
    "src/agent/triage/previewApproval.ts#previewApprovalSets",
    "src/agent/triage/previewApproval.ts#remapBulkPayload",
    "src/agent/triage/previewApproval.ts#replayPreviewHunks",
  ],
  law: {
    statement:
      "For every matching preview, replay only nonblank hunks of current, previewed, unexcluded threads; an approved fixed verdict reports only an applied commit.",
    authority:
      "docs/operations.md, Triage; test/triageRender.test.ts, bulk preview selection and remapping; Lane 4 assignment.",
    limits:
      "Starts with the preview already matched to the current head; fake transport records replay, commit and reset calls without modifying Git.",
  },
  histories: {
    arbitrary: previewHistory,
    runs: 100,
    fixedSeeds,
    bases: 1,
    states: [...previewCases],
    constructed: [
      {
        name: "mixed approvals",
        enters: [...previewCases],
        build: (base: PreviewHistory) => ({ ...base, entries: [...previewCases] }),
      },
    ],
  },
  model: approvalModel,
  driver: async (history, observe) => {
    const rows = previewFixture(history);
    for (const { scenario } of rows) observe("reach", scenario);
    const inventory = rows
      .filter(({ scenario }) => scenario !== "no longer current")
      .map(({ thread }) => thread);
    const threadRootCommentIds = rows
      .filter(({ scenario }) => scenario !== "unlisted" && scenario !== "unlisted and excluded")
      .map(({ id }) => id);
    const excludeIds = new Set(
      rows
        .filter(({ scenario }) =>
          ["excluded", "unlisted and excluded", "no longer current"].includes(scenario),
        )
        .map(({ id }) => id),
    );
    const hunks = rows.map(({ hunk }) => hunk);
    const threads = approvedPreviewThreads({
      inventory,
      previewIds: new Set(threadRootCommentIds),
      excludeIds,
    });
    observe("threads", threads);
    observe(
      "hunks",
      approvedPreviewHunks({
        hunks,
        approvedIds: new Set(threads.map(({ rootCommentId }) => rootCommentId)),
      }),
    );
    const approval = previewApprovalSets({
      inventory,
      preview: { threadRootCommentIds, hunks },
      excludeIds,
    });
    observe("approval", approval);
    const effects: unknown[] = [];
    const checkout: WritablePrCheckout = {
      dir: "/triage-oracle-not-a-checkout",
      headRef: "main",
      baseSha: previewSha,
      get reader(): never {
        throw new Error("replay must not read the checkout");
      },
      async commit(args) {
        effects.push({ commit: args });
        if (
          rows.some(
            ({ scenario, hunk }) => scenario === "no commit" && hunk.subject === args.subject,
          )
        ) {
          throw new Error("commit refused");
        }
        return { sha: appliedSha, subject: args.subject, diff: "" };
      },
      async push() {
        throw new Error("replay must not push");
      },
      listCommittedShas: () => [],
      listCommittedDetails: () => [],
    };
    const replay = await replayPreviewHunks({
      checkout,
      hunks: approval.approvedHunks,
      applyDiff: async (_dir, diff) => {
        effects.push({ apply: diff });
      },
      resetUncommitted: async () => {
        effects.push({ reset: true });
      },
    });
    observe("effects", effects);
    observe("replay", replay);
    observe(
      "payload",
      remapBulkPayload({
        payload: { verdicts: rows.map(({ verdict }) => verdict) },
        approvedIds: approval.approvedIds,
        appliedCommits: replay.commitByThreadRootCommentId,
      }),
    );
  },
  check: (_history, trace, expected) => {
    for (const [checkpoint, value] of Object.entries(expected)) {
      const difference = differs(
        checkpoint,
        previewLaw,
        trace.find((entry) => entry.checkpoint === checkpoint)?.value,
        value,
      );
      if (difference) return difference;
    }
    return pass;
  },
  calibrations: [
    {
      name: "a fixed verdict keeps the preview hash",
      law: previewLaw,
      history: { constructed: "mixed approvals" },
      corrupt: (trace, history) =>
        trace.map((entry) =>
          entry.checkpoint === "payload"
            ? { ...entry, value: { verdicts: [previewFixture(history)[0]?.verdict] } }
            : entry,
        ),
    },
  ],
});

const diffCases = [
  "modify",
  "add",
  "delete",
  "rename",
  "copy",
  "incomplete copy",
  "ambiguous rename",
  "BOM rename",
  "body markers",
  "traversal",
  "source traversal",
  "drive path",
  "nul path",
  "destination copy",
  "invalid escape",
  "invalid utf8",
  "malformed",
] as const;
const fileStyles = [
  "plain",
  "space",
  "octal",
  "quote",
  "backslash",
  "bell escape",
  "backspace escape",
  "formfeed escape",
  "newline escape",
  "tab escape",
  "vertical tab escape",
  "named escape",
] as const;
const prefixStyles = [
  "default prefix",
  "staged prefix",
  "working prefix",
  "ours prefix",
  "stage-one prefix",
  "stage-two prefix",
  "reverse staged prefix",
  "reverse working prefix",
  "reverse index prefix",
  "reverse ours prefix",
] as const;
const diffHistory = fc.record({
  sections: fc.array(fc.constantFrom(...diffCases), { minLength: 1, maxLength: 7 }),
  fromStyle: fc.constantFrom(...fileStyles),
  toStyle: fc.constantFrom(...fileStyles),
  prefixStyle: fc.constantFrom(...prefixStyles),
  slug,
});
type DiffHistory = Generated<typeof diffHistory>;
const diffLaw = "patch paths equal the touched file set";

const gitNamedEscapes: Readonly<Record<number, string>> = {
  7: "\\a",
  8: "\\b",
  9: "\\t",
  10: "\\n",
  11: "\\v",
  12: "\\f",
  13: "\\r",
  34: '\\"',
  92: "\\\\",
};

function gitToken(path: string) {
  if (/^[\x20-\x7e]+$/.test(path) && !path.includes('"') && !path.includes("\\")) return path;
  const bytes = Array.from(
    Buffer.from(path),
    (byte) =>
      gitNamedEscapes[byte] ??
      (byte >= 32 && byte < 127
        ? String.fromCharCode(byte)
        : `\\${byte.toString(8).padStart(3, "0")}`),
  );
  return `"${bytes.join("")}"`;
}

function patchPathsFixture(kind: (typeof diffCases)[number], plan: DiffHistory) {
  const suffixes = {
    plain: "",
    space: " guide",
    octal: " é",
    quote: ' "',
    backslash: "\\",
    "bell escape": "\x07",
    "backspace escape": "\b",
    "formfeed escape": "\f",
    "newline escape": "\n",
    "tab escape": "\t",
    "vertical tab escape": "\v",
    "named escape": "\r",
  };
  const from = `docs/${plan.slug}${suffixes[plan.fromStyle]}.md`;
  const to = `docs/next-${plan.slug}${suffixes[plan.toStyle]}.md`;
  const renamed =
    kind === "rename" ||
    kind === "copy" ||
    kind === "incomplete copy" ||
    kind === "ambiguous rename" ||
    kind === "BOM rename" ||
    kind === "source traversal";
  const before =
    kind === "traversal" || kind === "source traversal"
      ? "../outside.md"
      : kind === "ambiguous rename"
        ? `docs/${plan.slug} b/nested/old.md`
        : kind === "BOM rename"
          ? `\uFEFF${from}`
          : kind === "nul path"
            ? `docs/${plan.slug}\0.md`
            : kind === "drive path"
              ? `C:/docs/${plan.slug}.md`
              : from;
  const after = kind === "traversal" ? before : renamed ? to : from;
  return { before, after, renamed };
}

function fileMarker(name: string) {
  return name.includes(" ") && !name.startsWith('"') ? `${name}\t` : name;
}

function patchSection(kind: (typeof diffCases)[number], plan: DiffHistory) {
  if (kind === "invalid utf8")
    return 'diff --git "a/docs/\\377.md" "b/docs/\\377.md"\n--- "a/docs/\\377.md"\n+++ "b/docs/\\377.md"\n@@ -1 +1 @@\n-before\n+after\n';
  if (kind === "invalid escape")
    return 'diff --git "a/docs/\\q.md" "b/docs/\\q.md"\n--- "a/docs/\\q.md"\n+++ "b/docs/\\q.md"\n@@ -1 +1 @@\n-before\n+after\n';
  if (kind === "destination copy")
    return `diff --git a/${plan.slug}.md b/next-${plan.slug}.md\ncopy to next-${plan.slug}.md\n@@ -1 +1 @@\n-before\n+after\n`;
  const { before, after, renamed } = patchPathsFixture(kind, plan);
  const [src, dst] = {
    "default prefix": ["a", "b"],
    "staged prefix": ["c", "i"],
    "working prefix": ["i", "w"],
    "ours prefix": ["o", "w"],
    "stage-one prefix": ["1", "2"],
    "stage-two prefix": ["2", "1"],
    "reverse staged prefix": ["i", "c"],
    "reverse working prefix": ["w", "i"],
    "reverse index prefix": ["w", "c"],
    "reverse ours prefix": ["w", "o"],
  }[plan.prefixStyle];
  const left = gitToken(`${src}/${before}`);
  const right = gitToken(`${dst}/${after}`);
  const bodyHeaders = `--- ${kind === "add" ? "/dev/null" : fileMarker(left)}\n+++ ${kind === "delete" ? "/dev/null" : fileMarker(right)}\n`;
  const metadata =
    kind === "incomplete copy"
      ? `copy from ${gitToken(before)}\n`
      : renamed
        ? `${kind === "copy" ? "copy" : "rename"} from ${gitToken(before)}\n${kind === "copy" ? "copy" : "rename"} to ${gitToken(after)}\n`
        : bodyHeaders;
  return kind === "malformed"
    ? 'diff --git "a/missing-close b/ignored.md\n'
    : `diff --git ${left} ${right}\n${metadata}@@ -1 +1 @@\n-before\n${kind === "body markers" ? "--- b/decoy.md\n+++ b/decoy.md\n" : ""}+after\n`;
}

oracleProperty({
  id: "triage-diff-paths",
  owns: ["src/agent/triage/diffPaths.ts"],
  law: {
    statement:
      "For every represented Git patch section, return exactly the touched repository paths, deduplicated in patch order; an unsafe or unparsable patch yields no paths, never an error.",
    authority:
      "Lane 4 assignment; git-diff(1), Generating patch text with -p; test/triageRender.test.ts, Git quoting examples.",
    limits:
      "Git's default and mnemonic checkout prefixes and standard rename/copy metadata; does not validate patch body contents, support custom/no prefixes, or stage names that are not valid UTF-8.",
  },
  histories: {
    arbitrary: diffHistory,
    runs: 100,
    fixedSeeds,
    bases: 1,
    states: [...diffCases, ...fileStyles, ...prefixStyles],
    constructed: [
      ...diffCases.map((kind) => ({
        name: kind,
        enters: [kind],
        build: (base: DiffHistory) =>
          ({
            ...base,
            sections: [kind],
            fromStyle: "plain",
            toStyle: "plain",
            prefixStyle: "default prefix",
          }) satisfies DiffHistory,
      })),
      ...fileStyles.map((style) => ({
        name: style,
        enters: [style, "rename"],
        build: (base: DiffHistory) =>
          ({
            ...base,
            sections: ["rename", "rename"],
            fromStyle: style,
            toStyle: style,
            prefixStyle: "default prefix",
          }) satisfies DiffHistory,
      })),
      ...prefixStyles.map((prefixStyle) => ({
        name: prefixStyle,
        enters: [prefixStyle, "add", "delete", "rename"],
        build: (base: DiffHistory) =>
          ({
            ...base,
            sections: ["add", "delete", "rename"],
            fromStyle: "space",
            toStyle: "octal",
            prefixStyle,
          }) satisfies DiffHistory,
      })),
    ],
  },
  model: (plan) => {
    const paths = new Set<string>();
    for (const kind of plan.sections) {
      if (
        kind === "traversal" ||
        kind === "source traversal" ||
        kind === "drive path" ||
        kind === "nul path" ||
        kind === "destination copy" ||
        kind === "invalid escape" ||
        kind === "invalid utf8" ||
        kind === "malformed" ||
        kind === "incomplete copy"
      )
        return [];
      const { before, after } = patchPathsFixture(kind, plan);
      if (
        kind === "delete" ||
        kind === "rename" ||
        kind === "ambiguous rename" ||
        kind === "BOM rename"
      )
        paths.add(before);
      if (kind !== "delete") paths.add(after);
    }
    return [...paths];
  },
  driver: (plan, observe) => {
    for (const kind of plan.sections) observe("reach", kind);
    observe("reach", plan.fromStyle);
    observe("reach", plan.toStyle);
    observe("reach", plan.prefixStyle);
    observe(
      "paths",
      patchPathOutcome(plan.sections.map((kind) => patchSection(kind, plan)).join("")),
    );
  },
  check: (_history, trace, expected) =>
    differs(
      "paths",
      diffLaw,
      trace.find((entry) => entry.checkpoint === "paths")?.value,
      expected,
    ) ?? pass,
  calibrations: [
    {
      name: "a rename loses the source file",
      law: diffLaw,
      history: { constructed: "rename" },
      corrupt: (trace, plan) =>
        trace.map((entry) =>
          entry.checkpoint === "paths"
            ? { ...entry, value: [patchPathsFixture("rename", plan).after] }
            : entry,
        ),
    },
    {
      name: "an unparsable patch reports an error",
      law: diffLaw,
      history: { constructed: "malformed" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "paths"
            ? { ...entry, value: { crashed: "TypeError: test corruption" } }
            : entry,
        ),
    },
  ],
});

const applyCases = [
  "modify",
  "add",
  "delete",
  "rename",
  "space path",
  "unterminated",
  "corrupt",
] as const;
const applyHistory = fc.record({ scenario: fc.constantFrom(...applyCases) });
type ApplyHistory = Generated<typeof applyHistory>;
const applyLaw = "a replayed patch leaves exactly the previewed files";
const git = promisify(execFile);

async function runGit(dir: string, args: readonly string[]) {
  return git("git", [...args], { cwd: dir, timeout: 30_000 });
}

function applyFixture({ scenario }: ApplyHistory) {
  const cases = {
    modify: {
      before: { "notes/a.txt": "one\n" },
      after: { "notes/a.txt": "two\n" },
    },
    add: {
      before: { "notes/a.txt": "one\n" },
      after: { "notes/a.txt": "one\n", "notes/new.txt": "new\n" },
    },
    delete: {
      before: { "notes/a.txt": "one\n", "notes/b.txt": "bye\n" },
      after: { "notes/a.txt": "one\n" },
    },
    rename: {
      before: { "notes/old.txt": "one\n" },
      after: { "notes/new name.txt": "one\n" },
    },
    "space path": {
      before: { "docs/setup guide.md": "one\n" },
      after: { "docs/setup guide.md": "two\n" },
    },
    unterminated: {
      before: { "notes/a.txt": "one\n" },
      after: { "notes/a.txt": "two\n" },
    },
    corrupt: {
      before: { "notes/a.txt": "one\n" },
      after: { "notes/a.txt": "one\n" },
    },
  };
  return cases[scenario];
}

async function writeFiles(root: string, files: Readonly<Record<string, string>>) {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true });
    await writeFile(join(root, name), content, "utf8");
  }
}

async function syncFiles(
  root: string,
  before: Readonly<Record<string, string>>,
  after: Readonly<Record<string, string>>,
) {
  for (const name of Object.keys(before)) {
    if (!(name in after)) await rm(join(root, name), { force: true });
  }
  await writeFiles(root, after);
}

async function filesUnder(root: string) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files: Record<string, string> = {};
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const name = relative(root, join(entry.parentPath, entry.name)).split("\\").join("/");
    if (name === ".git" || name.startsWith(".git/")) continue;
    files[name] = await readFile(join(entry.parentPath, entry.name), "utf8");
  }
  return Object.fromEntries(
    Object.entries(files).toSorted(([left], [right]) => left.localeCompare(right)),
  );
}

async function runApplyProbe(history: ApplyHistory) {
  const { before, after } = applyFixture(history);
  const scratch = await mkdtemp(join(tmpdir(), "triage-apply-oracle-"));
  const source = join(scratch, "source");
  const target = join(scratch, "target");
  try {
    await mkdir(source);
    await runGit(source, ["init", "-q"]);
    await writeFiles(source, before);
    await runGit(source, ["add", "-A"]);
    await runGit(source, [
      "-c",
      "user.name=triage-oracle",
      "-c",
      "user.email=triage-oracle@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "-m",
      "base",
    ]);
    await syncFiles(source, before, after);
    await runGit(source, ["add", "-A"]);
    const patch =
      history.scenario === "corrupt"
        ? "this is not a patch\n"
        : (await runGit(source, ["diff", "--cached", "-M", "--no-color"])).stdout;
    await mkdir(target);
    await runGit(target, ["init", "-q"]);
    await writeFiles(target, before);
    let outcome = "applied";
    try {
      await applyGitDiff(target, history.scenario === "unterminated" ? patch.trimEnd() : patch);
    } catch {
      outcome = "refused";
    }
    return { files: await filesUnder(target), outcome };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

oracleProperty({
  id: "triage-preview-apply",
  owns: ["src/agent/triage/previewApproval.ts#applyGitDiff"],
  law: {
    statement:
      "For every previewed patch, applying it to a clean checkout produces exactly the previewed files, even when the patch text lacks a trailing newline, and a corrupt patch is refused without touching the checkout.",
    authority:
      "Lane 4 assignment; git-apply(1), Input format; docs/operations.md, Triage preview replay.",
    limits:
      "Constructed patches from a temporary Git repository with default prefixes; does not cover conflicts, binary patches, custom prefixes, or a checkout with existing local changes.",
  },
  histories: {
    arbitrary: applyHistory,
    runs: applyCases.length,
    fixedSeeds,
    bases: 1,
    states: [...applyCases],
    constructed: applyCases.map((scenario) => ({
      name: scenario,
      enters: [scenario],
      build: (base: ApplyHistory) => ({ ...base, scenario }),
    })),
  },
  model: (history: ApplyHistory) => {
    const { after } = applyFixture(history);
    return {
      files: Object.fromEntries(
        Object.entries(after).toSorted(([left], [right]) => left.localeCompare(right)),
      ),
      outcome: history.scenario === "corrupt" ? "refused" : "applied",
    };
  },
  driver: async (history, observe) => {
    observe("reach", history.scenario);
    const result = await runApplyProbe(history);
    observe("files", result.files);
    observe("outcome", result.outcome);
  },
  check: (_history, trace, expected) => {
    for (const [checkpoint, value] of Object.entries(expected)) {
      const difference = differs(
        checkpoint,
        applyLaw,
        trace.find((entry) => entry.checkpoint === checkpoint)?.value,
        value,
      );
      if (difference) return difference;
    }
    return pass;
  },
  calibrations: [
    {
      name: "an unterminated patch is refused",
      law: applyLaw,
      history: { constructed: "unterminated" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "outcome" ? { ...entry, value: "refused" } : entry,
        ),
    },
    {
      name: "a corrupt patch is applied",
      law: applyLaw,
      history: { constructed: "corrupt" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "outcome" ? { ...entry, value: "applied" } : entry,
        ),
    },
  ],
});

const identityCases = [
  "human",
  "fallback email",
  "no name",
  "bot type",
  "bot login",
  "bad id",
  "bad login",
  "bad email",
  "name separators",
] as const;
const identityHistory = fc.record({
  scenario: fc.constantFrom(...identityCases),
  slug,
  id: fc.integer({ min: 1, max: 10000000 }),
  separator: fc.constantFrom("\n", "\r\n", "\0", "<", ">", "\t", "\u2028"),
  badEmail: fc.constantFrom(
    "sample\n@example.com",
    "@example.com",
    "sample@",
    "a@@example.com",
    "a<@example.com",
    "a\0@example.com",
  ),
});
type IdentityHistory = Generated<typeof identityHistory>;
const identityLaw = "commit identities and co-authors stay valid and single-line";

function issuerFixture({ scenario, slug: login, id, separator, badEmail }: IdentityHistory) {
  return {
    id: scenario === "bad id" ? id + 0.5 : id,
    login:
      scenario === "bad login"
        ? `${login}\nname`
        : scenario === "bot login"
          ? `${login}[bot]`
          : ` ${login} `,
    name:
      scenario === "no name"
        ? null
        : scenario === "name separators"
          ? `Sample${separator}Name`
          : " Sample Name ",
    email:
      scenario === "fallback email"
        ? null
        : scenario === "bad email"
          ? badEmail
          : ` ${login}@example.com `,
    type: scenario === "bot type" ? "Bot" : "User",
  };
}

const botIdentity = { userId: 80, login: "pr-agent[bot]" };
const botFixture = { name: "pr-agent[bot]", email: "80+pr-agent[bot]@users.noreply.github.com" };

oracleProperty({
  id: "triage-commit-attribution",
  owns: ["src/agent/triage/commitAttribution.ts"],
  law: {
    statement:
      "For every represented issuer, use a sanitized human identity or fall back to the App; render valid identities exactly once and reject malformed trailers.",
    authority:
      "docs/operations.md, Triage authorship; Lane 4 single-line Git identity requirement; test/writablePrCheckout.test.ts.",
    limits:
      "GitHub user profiles and direct Git-person inputs; checks single-mailbox syntax and header delimiters, not email deliverability.",
  },
  histories: {
    arbitrary: identityHistory,
    runs: 100,
    fixedSeeds,
    bases: 1,
    states: [...identityCases, "unsafe direct person"],
    constructed: identityCases.map((scenario) => ({
      name: scenario,
      enters: [scenario, "unsafe direct person"],
      build: (base: IdentityHistory) => ({ ...base, scenario }),
    })),
  },
  model: ({ scenario, slug: login, id }) => {
    const unresolved = new Set(["bot type", "bot login", "bad id", "bad login", "bad email"]);
    const person = unresolved.has(scenario)
      ? null
      : {
          name: scenario === "no name" ? login : "Sample Name",
          email:
            scenario === "fallback email"
              ? `${id}+${login}@users.noreply.github.com`
              : `${login}@example.com`,
        };
    const app = { person: botFixture, coAuthoredBy: [], source: "app" };
    const attribution =
      person === null ? app : { person, coAuthoredBy: [botFixture], source: "human" };
    return {
      person,
      attribution,
      "invalid name attribution": app,
      "invalid email attribution": app,
      trailer:
        person === null
          ? `Co-authored-by: ${botFixture.name} <${botFixture.email}>`
          : `Co-authored-by: ${person.name} <${person.email}>`,
      "invalid name trailer": null,
      "invalid email trailer": null,
    };
  },
  driver: (history, observe) => {
    observe("reach", history.scenario);
    const person = gitPersonFromGithubUser(issuerFixture(history));
    observe("person", person);
    const attribution = buildTriageCommitAttribution({ botIdentity, triggerer: person });
    observe("attribution", attribution);
    observe("trailer", observeTrailer(attribution.person));

    observe("reach", "unsafe direct person");
    const invalidPeople = {
      "invalid name": { name: `Sample${history.separator}Name`, email: "sample@example.com" },
      "invalid email": { name: "Sample Name", email: history.badEmail },
    };
    for (const [reason, unsafe] of Object.entries(invalidPeople)) {
      observe(
        `${reason} attribution`,
        buildTriageCommitAttribution({ botIdentity, triggerer: unsafe }),
      );
      observe(`${reason} trailer`, observeTrailer(unsafe));
    }
  },
  check: (_history, trace, expected) => {
    for (const [checkpoint, value] of Object.entries(expected)) {
      const difference = differs(
        checkpoint,
        identityLaw,
        trace.find((entry) => entry.checkpoint === checkpoint)?.value,
        value,
      );
      if (difference) return difference;
    }
    return pass;
  },
  calibrations: [
    {
      name: "an invalid trailer is rendered",
      law: identityLaw,
      history: { constructed: "human" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "invalid name trailer"
            ? { ...entry, value: "Co-authored-by: Sample\nName <sample@example.com>" }
            : entry,
        ),
    },
  ],
});

function observeTrailer(person: Parameters<typeof formatCoAuthoredByTrailer>[0]) {
  try {
    return formatCoAuthoredByTrailer(person);
  } catch (error) {
    return error instanceof Error &&
      "code" in error &&
      error.code === "pr_workspace.commit_identity_invalid"
      ? null
      : error;
  }
}

function patchPathOutcome(diff: string) {
  try {
    return pathsFromUnifiedDiff(diff);
  } catch (error) {
    return { crashed: errorMessage(error) };
  }
}
