/**
 * Description updates replace agent-owned text without moving manual edits.
 * A publish plan changes only the fields it reports, and its durable operation
 * marker lives inside the managed block that a later plan can replace.
 *
 * ```ts
 * mergeDescriptionIntoPrBody({ currentBody: null, agentBlock: "Notes" }) // → marked Notes
 * mergeDescriptionIntoPrBody({ currentBody: markedNotesWithHumanSuffix, agentBlock: "New" }) // → same suffix in place
 * planDescriptionPublish(alreadyPublishedInputs) // → no title or body write
 * resolveDescriptionWritingPolicy({ fileCount: 5, totalChanges: 300, truncated: false }) // → M, read_first
 * validateDescriptionVisuals(sanitizedFlowchart) // → no issue for a repaired label, issues for active syntax
 * ```
 *
 * A maintainer can add notes after a generated block. The next automated run
 * does not own those notes or their whitespace. An unmatched opener is not
 * evidence that a description published, so it must not suppress an auto
 * failure notice (docs/operations.md, description publishing and notices).
 *
 * For every body built from human fragments and known managed regions, a
 * same-content merge is idempotent and a new description replaces those
 * regions alone. Complete duplicate regions coalesce; unpaired tokens and
 * markers in complete Markdown examples and ambiguous nested regions are
 * retained. Legacy unmarked
 * descriptions still migrate (test/descriptionBodyMerge.test.ts).
 * For every supported publication plan, title policy controls title changes,
 * the operation marker is inside the new block, and an identical rerun is a
 * no-op (docs/features.md and test/descriptionExecutor.test.ts).
 * For every file/change count and truncation flag, docs/configuration.md's
 * thresholds determine scale, and a read-first map selects known paths before
 * counting and capping entries.
 * For every visual in the grammar, a valid flowchart stays valid on repeat,
 * repairable fences and labels normalize, and HTML, directives, and irreparable
 * fencing do not pass the submit pipeline (TASK-3 Lane 5; description visual tests).
 *
 * The model builds body fragments without parsing, uses a size table and
 * an ordered list of paths, and builds canonical diagrams from a token.
 * Checkpoints compare each merge, title/body flag, policy, and validation result.
 * Legacy headers have no closing boundary; their suffix is reserved for legacy
 * descriptions. This covers the pure publish plan, not notice transport,
 * and Mermaid's supported syntax subset, not GitHub's renderer or a full parser.
 */
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import fc from "fast-check";
import {
  extractAgentDescriptionBlock,
  extractUserAuthoredPrBody,
  mergeDescriptionIntoPrBody,
  prBodyHasAgentDescriptionBlock,
  wrapDescriptionAgentBlock,
} from "../src/agent/description/descriptionBodyMerge.ts";
import { planDescriptionPublish } from "../src/agent/description/descriptionPublishPlan.ts";
import type {
  DescriptionPayload,
  DescriptionVisual,
} from "../src/agent/description/descriptionSchema.ts";
import {
  enforceDescriptionVisualPayload,
  formatDescriptionVisualValidationError,
  renderDescriptionVisual,
  type DescriptionVisualValidationIssue,
  sanitizeDescriptionVisual,
  validateDescriptionVisuals,
} from "../src/agent/description/descriptionVisualSanitize.ts";
import {
  enforceDescriptionMapPayload,
  resolveDescriptionBodyScale,
  resolveDescriptionWritingPolicy,
} from "../src/agent/description/descriptionWritingPolicy.ts";
import {
  sanitizeMermaidDiagram,
  validateSanitizedMermaidFence,
  type MermaidValidationCode,
  type MermaidValidationIssue,
} from "../src/agent/description/mermaidDiagram.ts";
import { makeTestConfig } from "../test/helpers/config.ts";

const begin = "<!-- PR_AGENT_DESCRIPTION_BEGIN -->";
const end = "<!-- PR_AGENT_DESCRIPTION_END -->";
const header = "## PR Agent Description";
const wrap = (body: string) => `${begin}\n${body}\n${end}`;
const token = fc.string({ unit: fc.constantFrom(..."0123456789abcdef".split("")), maxLength: 12 });
type Generated<A> = A extends fc.Arbitrary<infer T> ? T : never;
const resource = { owner: "acme", repo: "widgets", prNumber: 42 };
type Observe = (checkpoint: string, value: unknown) => void;
type Entry = { checkpoint: string; value: unknown };
const replaceAt = (checkpoint: string, wrong: unknown) => (trace: readonly Entry[]) =>
  trace.map((entry) => (entry.checkpoint === checkpoint ? { ...entry, value: wrong } : entry));

// A caller sees a throw, not a missing sample, if one pure step fails.
function observeCalls<Plan>(run: (plan: Plan, observe: Observe) => void) {
  return (plan: Plan, observe: Observe) => {
    try {
      run(plan, observe);
    } catch (error) {
      observe("throw", error instanceof Error ? error.name : typeof error);
    }
  };
}

function compare(
  law: string,
  trace: readonly Entry[],
  checkpoints: readonly string[],
  values: readonly unknown[],
) {
  const thrown = trace.find((entry) => entry.checkpoint === "throw");
  if (thrown) return differs("return without throwing", law, thrown.value, null) ?? pass;
  for (const [i, checkpoint] of checkpoints.entries()) {
    const issue = differs(
      checkpoint,
      law,
      trace.find((entry) => entry.checkpoint === checkpoint)?.value,
      values[i],
    );
    if (issue) return issue;
  }
  return pass;
}

// Parts are human text, a known managed slot, and marker-shaped human text.
// Histories construct their ownership before rendering any input string.
const layouts = [
  "null",
  "undefined",
  "empty",
  "human",
  "bounded",
  "legacy heading suffix",
  "crlf",
  "orphan begin",
  "orphan end",
  "inline marker",
  "duplicate",
  "nested",
  "legacy",
  "generated marker",
  "fenced markers",
  "short closer inside fence",
  "invalid code opener",
  "literal legacy heading",
  "empty managed",
] as const;
const mergeCases = fc.record({ layout: fc.constantFrom(...layouts), text: token });
type MergeCase = Generated<typeof mergeCases>;

type BodyParts = {
  currentBody: string | null | undefined;
  user: string;
  previous: string | null;
  replace: (content: string) => string;
};

const previousDescription = "Previous description";
const previousBlock = wrap(previousDescription);

const bareParts: (raw: string | null | undefined) => BodyParts = (raw) => ({
  currentBody: raw,
  user: raw?.trim() ?? "",
  previous: null,
  replace: (block) => (raw ? `${raw}\n\n${block}` : block),
});

const slotParts: (
  prefix: string,
  suffix: string,
  source?: string,
  previous?: string,
) => BodyParts = (prefix, suffix, source = previousBlock, previous = previousDescription) => ({
  currentBody: prefix + source + suffix,
  user: (prefix + suffix).trim(),
  previous,
  replace: (block) => prefix + block + suffix,
});

const bodyParts: (mergeCase: MergeCase) => BodyParts = ({ layout, text }) => {
  const before = `  Before ${text}  \n\n`;
  const after = `\n\n  After ${text}  `;
  switch (layout) {
    case "null":
      return bareParts(null);
    case "undefined":
      return bareParts(undefined);
    case "empty":
      return bareParts("");
    case "human":
    case "generated marker":
      return bareParts(before + "Manual only" + after);
    case "bounded":
      return slotParts(before, after);
    case "legacy heading suffix":
      return slotParts(before, `\n\n${header}\nHuman heading`);
    case "crlf":
      return slotParts(
        before.replaceAll("\n", "\r\n"),
        after.replaceAll("\n", "\r\n"),
        previousBlock.replaceAll("\n", "\r\n"),
      );
    case "orphan begin":
      return bareParts(before + begin + after);
    case "orphan end":
      return bareParts(before + end + after);
    case "inline marker":
      return bareParts(before + `Literal ${begin} is not a block.` + after);
    case "fenced markers":
      return bareParts(before + "~~~markdown\n" + previousBlock + "\n~~~" + after);
    case "short closer inside fence":
      return bareParts(before + "````markdown\n```\n" + previousBlock + "\n````" + after);
    case "invalid code opener":
      return slotParts(before + "```markdown`typo\n", "\n```" + after);
    case "literal legacy heading":
      return bareParts(before + "```markdown\n" + header + "\n```" + after);
    case "empty managed":
      return { ...slotParts(before, after, wrap("")), previous: null };
    case "nested":
      return bareParts(
        before + begin + "\nManual inside\n" + previousBlock + "\nMore manual\n" + end + after,
      );
    case "legacy":
      return slotParts(
        before,
        "",
        header + "\n\nOld legacy description",
        header + "\n\nOld legacy description",
      );
    case "duplicate": {
      const middle = "\nManual between duplicate regions\n";
      return {
        ...slotParts(before, middle + wrap("Duplicate") + after),
        user: (before + middle + after).trim(),
        replace: (block) => before + block + middle + after,
      };
    }
    default: {
      const unreachable: never = layout;
      return unreachable;
    }
  }
};

const mergeLaw = "description merges preserve human bytes and replace managed slots";
oracleProperty({
  id: "description-managed-body-merge",
  owns: [
    "src/agent/description/descriptionBodyMerge.ts#wrapDescriptionAgentBlock",
    "src/agent/description/descriptionBodyMerge.ts#extractUserAuthoredPrBody",
    "src/agent/description/descriptionBodyMerge.ts#extractAgentDescriptionBlock",
    "src/agent/description/descriptionBodyMerge.ts#prBodyHasAgentDescriptionBlock",
    "src/agent/description/descriptionBodyMerge.ts#mergeDescriptionIntoPrBody",
  ],
  law: {
    statement:
      "For every body with a known human/agent layout, merging preserves all human bytes in place and keeps exactly one current agent block across updates and repeats.",
    authority:
      "docs/operations.md: description leaves text outside the marked block; test/descriptionBodyMerge.test.ts: legacy migration; TASK-3 Lane 5: empty, malformed, duplicate, nested, and updates.",
    limits:
      "Standalone boundary tokens; balanced nested groups are ambiguous and not managed. An unmatched ancestor does not prevent a complete flat block from being recognized. An unmarked legacy heading reserves the rest of its body.",
  },
  histories: {
    arbitrary: mergeCases,
    runs: 32,
    fixedSeeds: [725443],
    bases: 1,
    states: [...layouts],
    constructed: layouts.map((layout) => ({
      name: layout,
      enters: [layout],
      build: (base: MergeCase) => ({ ...base, layout }),
    })),
  },
  // Only the fixture's managed slots can be replaced. Expected extraction
  // comes from the same independently labeled fragments, not a second scanner.
  model: (plan) => {
    const parts = bodyParts(plan);
    const first = wrap(
      plan.layout === "generated marker"
        ? `New ${plan.text}\n&lt;!-- PR_AGENT_DESCRIPTION_END -->\n&lt;!-- PR_AGENT_DESCRIPTION_BEGIN -->\nstill generated`
        : `New ${plan.text}`.trim(),
    );
    const next = wrap(`Updated ${plan.text}`.trim());
    return [
      {
        user: parts.user,
        previous: parts.previous,
        has: plan.layout === "empty managed" || parts.previous != null,
      },
      first,
      parts.replace(first),
      parts.replace(first),
      parts.replace(next),
    ];
  },
  driver: observeCalls((plan: MergeCase, observe) => {
    const { currentBody } = bodyParts(plan);
    const first =
      plan.layout === "generated marker"
        ? `New ${plan.text}\n${end}\n${begin}\nstill generated`
        : `  New ${plan.text}  `;
    const second = `Updated ${plan.text}`;
    observe("reach", plan.layout);
    observe("existing", {
      user: extractUserAuthoredPrBody(currentBody),
      previous: extractAgentDescriptionBlock(currentBody),
      has: prBodyHasAgentDescriptionBlock(currentBody),
    });
    observe("wrap", wrapDescriptionAgentBlock(first));
    const merged = mergeDescriptionIntoPrBody({ currentBody, agentBlock: first });
    observe("merge", merged);
    observe("repeat", mergeDescriptionIntoPrBody({ currentBody: merged, agentBlock: first }));
    observe("update", mergeDescriptionIntoPrBody({ currentBody: merged, agentBlock: second }));
  }),
  check: (_plan, trace, expected) =>
    compare(mergeLaw, trace, ["existing", "wrap", "merge", "repeat", "update"], expected),
  calibrations: [
    {
      name: "a rerun drops the human suffix",
      law: mergeLaw,
      history: { constructed: "bounded" },
      corrupt: replaceAt("update", wrap("Updated")),
    },
  ],
});

const publishLaw = "description plans report real edits and recognize exact replay";
const publishStates = [
  "rewrite",
  "keep title",
  "missing title",
  "different operation",
  "no marker",
] as const;
const publishCases = fc.record({ mode: fc.constantFrom(...publishStates), text: token });
type PublishCase = Generated<typeof publishCases>;
const payloadFor = (text: string) => {
  const payload: DescriptionPayload = {
    title: `  New title ${text}  `,
    type: ["Enhancement"],
    description: `Main change ${text}`,
  };
  return payload;
};

oracleProperty({
  id: "description-publish-plan",
  owns: ["src/agent/description/descriptionPublishPlan.ts#planDescriptionPublish"],
  law: {
    statement:
      "For every supported title policy and operation marker, a publish plan reports actual edits, keeps the marker with the managed block, and does not schedule a write for identical input and operation.",
    authority:
      "docs/features.md: title rewrite; docs/operations.md: suppress an unpublished notice when the same run already wrote; test/descriptionExecutor.test.ts: recovered and separate operation markers.",
    limits:
      "The pure plan does not send or recover notices. The driver uses a simple payload with no optional visual or map; those have separate laws.",
  },
  histories: {
    arbitrary: publishCases,
    runs: 22,
    fixedSeeds: [725443],
    bases: 1,
    states: [...publishStates],
    constructed: publishStates.map((mode) => ({
      name: mode,
      enters: [mode],
      build: (base: PublishCase) => ({ ...base, mode }),
    })),
  },
  // The minimal public rendering format is part of the fixture, and exact
  // whole-body snapshots ensure an old operation marker cannot linger.
  model: ({ mode, text }) => {
    const title = mode === "keep title" ? "Existing title" : `New title ${text}`.trim();
    const description = [
      header,
      "",
      "### PR Type",
      "",
      "Enhancement",
      "",
      "### Description",
      "",
      `Main change ${text}`.trim(),
    ].join("\n");
    const bodyWith = (marker: string | undefined) =>
      `Author writes this.\n\n${wrap(marker ? `${description}\n${marker}` : description)}`;
    const body = bodyWith(mode === "no marker" ? undefined : "<!-- operation-a -->");
    const finalBody = mode === "different operation" ? bodyWith("<!-- operation-b -->") : body;
    return [
      { title, body, titleUpdated: mode !== "keep title", bodyUpdated: true },
      { title, body, titleUpdated: false, bodyUpdated: false },
      { title, body: finalBody, titleUpdated: false, bodyUpdated: finalBody !== body },
    ];
  },
  driver: observeCalls(({ mode, text }: PublishCase, observe) => {
    const cfg = makeTestConfig({ features: { titleRewrite: mode !== "keep title" } });
    const payload = payloadFor(text);
    const operationMarker = mode === "no marker" ? undefined : "<!-- operation-a -->";
    const initial = {
      title: mode === "missing title" ? "" : "Existing title",
      body: "Author writes this.",
    };
    const inputs = { cfg, resource, payload, operationMarker };
    observe("reach", mode);
    const first = planDescriptionPublish({ ...inputs, pullRequest: initial });
    observe("plan", first);
    observe("same operation", planDescriptionPublish({ ...inputs, pullRequest: first }));
    observe(
      "next operation",
      planDescriptionPublish({
        ...inputs,
        pullRequest: first,
        operationMarker: mode === "different operation" ? "<!-- operation-b -->" : operationMarker,
      }),
    );
  }),
  check: (_plan, trace, expected) =>
    compare(publishLaw, trace, ["plan", "same operation", "next operation"], expected),
  calibrations: [
    {
      name: "an identical plan proposes another body write",
      law: publishLaw,
      history: { constructed: "rewrite" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "same operation"
            ? { ...entry, value: { ...(entry.value as object), bodyUpdated: true } }
            : entry,
        ),
    },
  ],
});

const policyLaw = "description size selects scale and known paths are capped in order";
const policyCombinations = [
  [5, 299, false, "S boundary"],
  [5, 300, false, "M by changes"],
  [6, 1, false, "M by files"],
  [20, 1499, false, "M boundary"],
  [20, 1500, false, "L by changes"],
  [21, 1, false, "L by files"],
  [1, 1, true, "L by truncation"],
] as const;
const mapCases = [
  "absent",
  "omit",
  "omit absent",
  "omit empty list",
  "filtered before cap",
  "default cap",
  "zero cap",
  "all unknown",
  "exact cap",
  "empty list",
] as const;
const policyCases = fc.record({
  fileCount: fc.integer({ min: 0, max: 30 }),
  totalChanges: fc.integer({ min: 0, max: 2000 }),
  truncated: fc.boolean(),
  mapCase: fc.constantFrom(...mapCases),
  sizeCase: fc.option(fc.constantFrom(...policyCombinations.map((row) => row[3])), {
    nil: undefined,
  }),
  title: token,
});
type PolicyCase = Generated<typeof policyCases>;
const scaleTable = [
  {
    files: 5,
    changes: 299,
    bodyScale: "S",
    bulletMin: 2,
    bulletMax: 5,
    maxWordsPerBullet: 25,
    technicalDepth: "what_why",
    mapMode: "omit",
  },
  {
    files: 20,
    changes: 1499,
    bodyScale: "M",
    bulletMin: 4,
    bulletMax: 8,
    maxWordsPerBullet: 30,
    technicalDepth: "what_why_risk",
    mapMode: "read_first",
  },
  {
    files: Infinity,
    changes: Infinity,
    bodyScale: "L",
    bulletMin: 6,
    bulletMax: 12,
    maxWordsPerBullet: 35,
    technicalDepth: "what_why_how",
    mapMode: "read_first",
  },
] as const;

function sizeInputs(plan: PolicyCase) {
  const boundary = policyCombinations.find((row) => row[3] === plan.sizeCase);
  return boundary
    ? { fileCount: boundary[0], totalChanges: boundary[1], truncated: boundary[2] }
    : { fileCount: plan.fileCount, totalChanges: plan.totalChanges, truncated: plan.truncated };
}

function mapInputs({ mapCase, title }: PolicyCase) {
  const paths = [
    "src/one.ts",
    "src/two.ts",
    "src/three.ts",
    "src/four.ts",
    "src/five.ts",
    "src/six.ts",
  ];
  const entries = paths.map((filename) => ({ filename, changesTitle: `Inspect ${filename}` }));
  const payload = payloadFor(title);
  const prFiles =
    mapCase === "absent" || mapCase === "omit absent"
      ? undefined
      : mapCase === "empty list" || mapCase === "omit empty list"
        ? []
        : entries;
  const mode = mapCase.startsWith("omit") ? "omit" : "read_first";
  const only =
    mapCase === "filtered before cap"
      ? [paths[3], paths[5]]
      : mapCase === "all unknown"
        ? ["docs/README.md"]
        : undefined;
  const cap =
    mapCase === "zero cap"
      ? 0
      : mapCase === "filtered before cap"
        ? 1
        : mapCase === "exact cap"
          ? entries.length
          : undefined;
  return { payload, prFiles, only, cap, mode } as const;
}

oracleProperty({
  id: "description-writing-policy",
  owns: [
    "src/agent/description/descriptionWritingPolicy.ts#resolveDescriptionBodyScale",
    "src/agent/description/descriptionWritingPolicy.ts#resolveDescriptionWritingPolicy",
    "src/agent/description/descriptionWritingPolicy.ts#enforceDescriptionMapPayload",
  ],
  law: {
    statement:
      "For every workspace size and map request in the grammar, scale follows the documented size table and read-first returns the initial known entries up to the cap.",
    authority:
      "docs/configuration.md: PR description writing policy; test/descriptionWritingPolicy.test.ts: drop unknown paths before capping.",
    limits:
      "Counts and custom caps are nonnegative integers. Empty known-path sets are an unbound input here: the docs do not distinguish an unknown inventory from an available empty one.",
  },
  histories: {
    arbitrary: policyCases,
    runs: 28,
    fixedSeeds: [725443],
    bases: 1,
    states: [...mapCases, ...policyCombinations.map((row) => row[3])],
    constructed: [
      ...policyCombinations.map(([, , , sizeCase]) => ({
        name: sizeCase,
        enters: [sizeCase],
        build: (base: PolicyCase) => ({ ...base, sizeCase }),
      })),
      ...mapCases.map((mapCase) => ({
        name: mapCase,
        enters: [mapCase],
        build: (base: PolicyCase) => ({ ...base, mapCase }),
      })),
    ],
  },
  model: (plan) => {
    const size = sizeInputs(plan);
    const {
      files: _files,
      changes: _changes,
      ...policy
    } = scaleTable.find(
      ({ files, changes }) =>
        !size.truncated && size.fileCount <= files && size.totalChanges <= changes,
    ) ?? scaleTable[2];
    const { payload, prFiles, only, cap = 5, mode } = mapInputs(plan);
    const accepted = (prFiles ?? []).filter(
      (entry) => only == null || only.includes(entry.filename),
    );
    const retained = mode === "omit" ? [] : accepted.slice(0, cap);
    return {
      policy,
      scale: policy.bodyScale,
      mapped: {
        payload: retained.length > 0 ? { ...payload, prFiles: retained } : payload,
        strippedCount: mode === "omit" ? (prFiles?.length ?? 0) : 0,
        ...(mode === "read_first" && accepted.length > cap ? { cappedFrom: accepted.length } : {}),
      },
    };
  },
  driver: observeCalls((plan: PolicyCase, observe) => {
    const size = sizeInputs(plan);
    const { payload, prFiles, only, cap, mode } = mapInputs(plan);
    if (plan.sizeCase) observe("reach", plan.sizeCase);
    observe("reach", plan.mapCase);
    const policy = resolveDescriptionWritingPolicy(size);
    const scale = resolveDescriptionBodyScale(size);
    const result = enforceDescriptionMapPayload(
      prFiles === undefined ? payload : { ...payload, prFiles },
      mode,
      { maxEntries: cap, knownPaths: only && new Set(only) },
    );
    observe("policy and map", {
      policy,
      scale,
      mapped: {
        payload: result.payload,
        strippedCount: result.strippedCount,
        ...(result.cappedFrom === undefined ? {} : { cappedFrom: result.cappedFrom }),
      },
    });
  }),
  check: (_plan, trace, expected) => compare(policyLaw, trace, ["policy and map"], [expected]),
  calibrations: [
    {
      name: "a filtered map reports the original count and loses its first known file",
      law: policyLaw,
      history: { constructed: "filtered before cap" },
      corrupt: (trace) =>
        trace.map((entry) =>
          entry.checkpoint === "policy and map"
            ? {
                ...entry,
                value: { ...(entry.value as object), mapped: { cappedFrom: 6, strippedCount: 0 } },
              }
            : entry,
        ),
    },
  ],
});

const visualLaw = "description visuals publish only stable safe fences";
const visualCases = [
  "valid bare",
  "valid fenced",
  "safe unquoted labels",
  "unquoted parens label",
  "valid node limit",
  "repair missing close",
  "repair slash and backticks",
  "repair leading slash",
  "repair bracket slash",
  "label trailing slash",
  "HTML label",
  "config directive",
  "click directive",
  "premature close",
  "nested fence",
  "invalid header",
  "node limit",
  "no edges",
  "empty",
  "plain code fence",
  "plain single-line fence",
  "plain open fence",
  "plain diff",
  "plain text",
  "missing fence language",
  "fence header only",
  "no visuals",
] as const;
const visualHistory = fc.record({
  mode: fc.constantFrom(...visualCases),
  text: token,
  fullBlock: fc.boolean(),
  position: fc.constantFrom("only" as const, "second" as const),
  direction: fc.constantFrom("LR", "RL", "TB", "BT", "TD"),
});
type VisualCase = Generated<typeof visualHistory>;
const ticks = "```";
const mermaidFence = (content: string) => [ticks + "mermaid", content, ticks].join("\n");
const nodeChain = (count: number) =>
  Array.from({ length: count }, (_, index) => `N${index}[Node]`).join(" --> ");

const contentless = "";

function visualInput({ mode, text, direction }: VisualCase) {
  const title = `flowchart ${direction}`;
  const edge = `A["api/${text}"] --> B["done"]`;
  switch (mode) {
    case "valid bare":
      return [title, edge].join("\n");
    case "valid fenced":
      return mermaidFence([title, edge].join("\n"));
    case "safe unquoted labels":
      return `${title}\nA[done] --> B[ok]`;
    case "unquoted parens label":
      return `${title}\nA[api (${text})] --> B[done]`;
    case "valid node limit":
      return `${title}\n${nodeChain(12)}`;
    case "repair missing close":
      return [ticks + "mermaid", title, edge].join("\n");
    case "repair slash and backticks":
      return `${title}\nA[api/${text}] --> B["\`done\`"]`;
    case "repair leading slash":
      return `${title}\nA[/api${text}] --> B["done"]`;
    case "repair bracket slash":
      return `${title}\nA[/api${text}/] --> B["done"]`;
    case "label trailing slash":
      return `${title}\nA[x${text}/] --> B[done]`;
    case "HTML label":
      return `${title}\nA["<b>${text}</b>"] --> B["done"]`;
    case "config directive":
      return `${title}\n%%{init: {}}%%\n${edge}`;
    case "click directive":
      return `${title}\n${edge}\nclick A "https://example.com/"`;
    case "premature close":
      return `${mermaidFence(`${title}\n${edge}`)}\nNot part of the diagram\n${ticks}`;
    case "nested fence":
      return mermaidFence(`${title}\n${edge}\n${ticks}text\nexample\n${ticks}`);
    case "invalid header":
      return `sequenceDiagram\n${edge}`;
    case "node limit":
      return `${title}\n${nodeChain(13)}`;
    case "no edges":
      return `${title}\nA[one]`;
    case "empty":
      return "   ";
    case "plain code fence":
      return [ticks + "ts", `const sample = "${ticks}${text}";`, ticks].join("\n");
    case "plain single-line fence":
      return ticks;
    case "plain open fence":
      return ticks + "ts\nconst sample = " + text + ";";
    case "plain diff":
      return `+ Line ${text}`;
    case "plain text":
      return ticks + "\ntext " + text + "\n" + ticks;
    case "missing fence language":
      return ticks + "\n" + title + "\n" + edge + "\n" + ticks;
    case "fence header only":
      return ticks + "mermaid";
    case "no visuals":
      return contentless;
    default: {
      const unreachable: never = mode;
      return unreachable;
    }
  }
}

const quotedEdgeFor = ({ text }: VisualCase) => `A["api/${text}"] --> B["done"]`;

const visualRepairForm = (issues: readonly DescriptionVisualValidationIssue[]) => {
  const text = formatDescriptionVisualValidationError(issues);
  return {
    header: text.startsWith("visuals validation failed:"),
    bullets: text.split("\n").filter((line) => line.startsWith("- visuals[")).length,
    skipped:
      issues.length - text.split("\n").filter((line) => line.startsWith("- visuals[")).length,
  };
};

const issueKey = (issue: MermaidValidationIssue) =>
  `${issue.code}@${issue.line}${issue.nodes === undefined ? "" : `#${issue.nodes}`}`;

const issueKeys = (issues: readonly MermaidValidationIssue[]) => issues.map(issueKey).toSorted();

const at = (code: MermaidValidationCode, line: number, nodes?: number) =>
  issueKey(nodes === undefined ? { code, line } : { code, line, nodes });

const owedIssues = (...keys: string[]) => [...keys].toSorted();

const visualRejected = (index: number, ...keys: string[]) => ({
  kind: "rejected",
  index,
  issues: owedIssues(...keys),
  form: { header: true, bullets: keys.length, skipped: 0 },
});

oracleProperty({
  id: "description-visual-safety",
  owns: [
    "src/agent/description/descriptionVisualSanitize.ts#sanitizeDescriptionVisual",
    "src/agent/description/descriptionVisualSanitize.ts#validateDescriptionVisuals",
    "src/agent/description/descriptionVisualSanitize.ts#formatDescriptionVisualValidationError",
    "src/agent/description/descriptionVisualSanitize.ts#enforceDescriptionVisualPayload",
    "src/agent/description/descriptionVisualSanitize.ts#renderDescriptionVisual",
    "src/agent/description/mermaidDiagram.ts#sanitizeMermaidDiagram",
    "src/agent/description/mermaidDiagram.ts#validateSanitizedMermaidFence",
  ],
  law: {
    statement:
      "For every visual in the supported grammar, safe diagrams survive sanitization and repeat exactly, validated diagrams report exactly the diagnostics their family owes at the line that owes them, and plain examples cannot close their output fence.",
    authority:
      "TASK-3 Lane 5: unsafe HTML, directives, broken fences; test/descriptionRender.test.ts and test/submitDescriptionTool.test.ts: repair a missing closer and label syntax, validate before publishing.",
    limits:
      "Static supported flowchart forms and fixed malformed families. The node limit is checked on both sides (12 accepted, 13 rejected) and counts bracket labels only. Diagnostics are observed by code, line and node count, never by wording. Mermaid renderer behavior, optional whitespace-only payloads (dropped before validation), and a visual list of more than two entries are outside the grammar.",
  },
  histories: {
    arbitrary: visualHistory,
    runs: 30,
    fixedSeeds: [725443],
    bases: 1,
    states: [...visualCases, "full-block mermaid", "second visual"],
    constructed: [
      ...visualCases.map((mode) => ({
        name: mode,
        enters: [mode],
        build: (base: VisualCase) => {
          const built: VisualCase = { ...base, mode, position: "only" };
          return built;
        },
      })),
      {
        name: "full-block mermaid",
        enters: ["full-block mermaid"],
        build: (base: VisualCase) => {
          const built: VisualCase = { ...base, mode: "config directive", fullBlock: true };
          return built;
        },
      },
      {
        name: "second visual",
        enters: ["second visual"],
        build: (base: VisualCase) => {
          const built: VisualCase = { ...base, mode: "HTML label", position: "second" };
          return built;
        },
      },
    ],
  },
  // Expected diagnostics and canonical content are written from the law per
  // input family; no production parser supplies an answer.
  model: ({ mode, text, direction, position }) => {
    const rejected = (index: number, ...keys: string[]) => visualRejected(index, ...keys);
    const keepsVisuals = position === "second";
    const atIndex = keepsVisuals ? 1 : 0;
    const title = `flowchart ${direction}`;
    const quotedEdge = `A["api/${text}"] --> B["done"]`;
    const safe = (content: string) => ({
      kind: "safe",
      language: "mermaid",
      content,
      rendered: mermaidFence(content),
      repeat: content,
      direct: [],
    });
    if (mode === "empty")
      return [owedIssues(at("empty", 1)), { kind: "dropped", visuals: keepsVisuals }];
    if (mode === "no visuals") return [null, { kind: "absent", visuals: false }];
    if (mode === "plain single-line fence")
      return [null, { kind: "dropped", visuals: keepsVisuals }];
    if (mode === "plain open fence") {
      const content = `const sample = ${text};`;
      return [
        null,
        { kind: "plain", content, rendered: [ticks + "ts", content, ticks].join("\n") },
      ];
    }
    if (mode === "plain code fence" || mode === "plain diff" || mode === "plain text") {
      const [language, content] =
        mode === "plain code fence"
          ? ["ts", `const sample = "\\\`\\\`\\\`${text}";`]
          : mode === "plain diff"
            ? ["diff", `+ Line ${text}`.trim()]
            : ["text", `text ${text}`.trim()];
      return [
        null,
        { kind: "plain", content, rendered: [ticks + language, content, ticks].join("\n") },
      ];
    }
    switch (mode) {
      case "valid bare":
      case "valid fenced":
        return [owedIssues(), safe(`${title}\n${quotedEdge}`)];
      case "safe unquoted labels":
        return [owedIssues(), safe(`${title}\nA[done] --> B[ok]`)];
      case "unquoted parens label":
        return [
          owedIssues(at("label-parens", 2)),
          safe(`${title}\nA["api (${text})"] --> B[done]`),
        ];
      case "valid node limit":
        return [owedIssues(), safe(`${title}\n${nodeChain(12)}`)];
      case "repair missing close":
        return [owedIssues(at("incomplete-fence", 1)), safe(`${title}\n${quotedEdge}`)];
      case "repair slash and backticks":
        return [
          owedIssues(at("backtick", 1), at("label-slash", 2)),
          safe(`${title}\nA["api/${text}"] --> B["done"]`),
        ];
      case "repair leading slash":
        return [
          owedIssues(at("label-leading-slash", 2)),
          safe(`${title}\nA["api${text}"] --> B["done"]`),
        ];
      case "repair bracket slash":
        return [owedIssues(at("label-slash", 2)), safe(`${title}\nA["api${text}"] --> B["done"]`)];
      case "label trailing slash":
        return [owedIssues(at("label-slash", 2)), safe(`${title}\nA["x${text}/"] --> B[done]`)];
      case "HTML label":
        return [owedIssues(at("html", 1)), rejected(atIndex, at("html", 1))];
      case "config directive":
      case "click directive":
        return [owedIssues(at("directive", 1)), rejected(atIndex, at("directive", 1))];
      case "premature close":
      case "nested fence":
      case "missing fence language":
        return [
          owedIssues(at("incomplete-fence", 1)),
          rejected(atIndex, at("incomplete-fence", 1)),
        ];
      case "invalid header":
        return [owedIssues(at("header", 1)), rejected(atIndex, at("header", 1))];
      case "node limit":
        return [owedIssues(at("node-limit", 1, 13)), rejected(atIndex, at("node-limit", 1, 13))];
      case "fence header only":
        return [owedIssues(at("incomplete-fence", 1)), { kind: "dropped", visuals: keepsVisuals }];
      case "no edges":
        return [owedIssues(at("missing-edge", 1, 1)), rejected(atIndex, at("missing-edge", 1, 1))];
      default: {
        const unreachable: never = mode;
        return unreachable;
      }
    }
  },
  driver: observeCalls((plan: VisualCase, observe) => {
    const content = visualInput(plan);
    const plain = plan.mode.startsWith("plain ");
    const mermaidVisual: DescriptionVisual =
      plan.mode.startsWith("plain ") && plan.mode !== "plain diff" && plan.mode !== "plain text"
        ? { kind: "component_tree", language: "ts", content }
        : plan.mode === "plain diff"
          ? { kind: "diff", content }
          : plan.mode === "plain text"
            ? { kind: "pseudocode", content }
            : plan.fullBlock
              ? { kind: "full_block", language: "mermaid", content }
              : { kind: "mermaid", content };
    const title = `flowchart ${plan.direction}`;
    const leading: DescriptionVisual[] =
      plan.position === "second"
        ? [{ kind: "mermaid", content: `${title}\n${quotedEdgeFor(plan)}` }]
        : [];
    observe("reach", plan.mode);
    if (plan.fullBlock && !plain) observe("reach", "full-block mermaid");
    if (plan.position === "second") observe("reach", "second visual");
    const directFence = content.startsWith(ticks) ? content : mermaidFence(content);
    observe(
      "original fence",
      plan.mode === "no visuals"
        ? null
        : plain
          ? null
          : issueKeys(validateSanitizedMermaidFence(directFence)),
    );
    const payload =
      plan.mode === "no visuals"
        ? payloadFor(plan.text)
        : { ...payloadFor(plan.text), visuals: [...leading, mermaidVisual] };
    const enforced = enforceDescriptionVisualPayload(payload);
    const expectedIndex = leading.length;
    const prepared = enforced.visuals?.[expectedIndex];
    if (plan.mode === "no visuals") {
      observe("visual", { kind: "absent", visuals: "visuals" in enforced });
      return;
    }
    if (!prepared) {
      observe("visual", { kind: "dropped", visuals: "visuals" in enforced });
      return;
    }
    const issues = validateDescriptionVisuals(enforced.visuals ?? []);
    if (issues.length > 0) {
      observe("visual", {
        kind: "rejected",
        index: issues[0]?.index,
        form: visualRepairForm(issues),
        issues: issues
          .map(
            (issue) =>
              `${issue.code}@${issue.line}${issue.nodes === undefined ? "" : `#${issue.nodes}`}`,
          )
          .toSorted(),
      });
      return;
    }
    const rendered = renderDescriptionVisual(prepared);
    if (plain) {
      observe("visual", { kind: "plain", content: prepared.content, rendered });
      return;
    }
    observe("visual", {
      kind: "safe",
      language: prepared.language,
      content: prepared.content,
      rendered,
      repeat: sanitizeDescriptionVisual(prepared).content,
      direct: issueKeys(validateSanitizedMermaidFence(sanitizeMermaidDiagram(directFence))),
    });
  }),
  check: (_plan, trace, expected) =>
    compare(visualLaw, trace, ["original fence", "visual"], expected as readonly unknown[]),
  calibrations: [
    {
      name: "an active Mermaid directive is admitted",
      law: visualLaw,
      history: { constructed: "config directive" },
      corrupt: replaceAt("visual", { kind: "safe" }),
    },
    {
      name: "the node limit is silently accepted",
      law: visualLaw,
      history: { constructed: "node limit" },
      corrupt: replaceAt("original fence", []),
    },
    {
      name: "a diagnostic names the wrong visual",
      law: visualLaw,
      history: { constructed: "second visual" },
      corrupt: replaceAt("visual", {
        kind: "rejected",
        index: 0,
        issues: ["html@1"],
        form: { header: true, bullets: 1, skipped: 0 },
      }),
    },
  ],
});
