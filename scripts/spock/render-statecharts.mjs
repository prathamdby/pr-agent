import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..", "..");
const DEFAULT_OUT = path.join(REPO_ROOT, "docs", "statecharts.md");

export const STATECHART_SPECS = [
  {
    title: "Work Item Lifecycle",
    spec: "spec/work_item_lifecycle.spock",
    owner: "src/agentWork/workItemStateRepository.ts",
    enumName: "WorkStatus",
    fieldName: "status",
    summary:
      "Durable `agent_work_items` queue states from enqueue through execution, retry backoff, cancellation, superseding, or completion.",
  },
  {
    title: "Fork PR Review Admission",
    spec: "spec/review_admission.spock",
    owner: "src/agentWork/intake/workItemRepository.ts",
    enumName: "ApprovalState",
    fieldName: "approval",
    summary:
      "Approval-gated fork pull request admission from awaiting maintainer or workflow approval through review enqueue or withdrawal.",
  },
  {
    title: "Review Verdict and GitHub Surfaces",
    spec: "spec/review_verdict.spock",
    owner: "src/agentWork/reviewVerdict.ts",
    enumName: "VerdictKind",
    fieldName: "verdict",
    summary:
      "Own-verdict outcome transitions from initial review completion and post-verification verdict refreshes.",
  },
  {
    title: "Finding Reconciliation Lifecycle",
    spec: "spec/finding_lifecycle.spock",
    owner: "src/review/findingLifecycle.ts",
    enumName: "StepOutcome",
    fieldName: "outcome",
    summary:
      "Per-finding reconciliation outcomes covering overlap disambiguation, thread posting, promotion, reopening, and dismissal suppression.",
  },
  {
    title: "Publish Once Operation Intent",
    spec: "spec/operation_intent.spock",
    owner: "src/agentWork/publishOnce.ts",
    enumName: "IntentStatus",
    fieldName: "status",
    summary:
      "Crash-recovery state machine for durable `operation_intents` rows guarding external GitHub mutations.",
  },
];

function stripLineComments(source) {
  return source.replace(/\/\/[^\n]*/g, "");
}

function extractBalancedBlock(source, openBraceIndex) {
  let depth = 0;
  for (let i = openBraceIndex; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(openBraceIndex + 1, i);
    }
  }
  throw new Error("Unbalanced brace block in Spock specification");
}

function parseEnumVariants(source, enumName) {
  const match = new RegExp(
    `\\btype\\s+${enumName}\\s*=([\\s\\S]*?)(?=\\n\\n|\\n(?:type|const|struct|impl|model)\\b|$)`,
  ).exec(source);
  if (!match) {
    throw new Error(`Could not find enum type ${enumName}`);
  }
  return [...match[1].matchAll(/\|\s*([A-Z][A-Za-z0-9_]*)/g)].map((m) => m[1]);
}

function parseActions(source) {
  const actions = [];
  const headerRe = /\baction\s+([a-zA-Z0-9_]+)\s*\([^)]*\)\s*->\s*State\s*\{/g;
  let match = headerRe.exec(source);
  while (match != null) {
    const name = match[1];
    const openBrace = match.index + match[0].length - 1;
    const body = extractBalancedBlock(source, openBrace);
    actions.push({ name, body });
    headerRe.lastIndex = openBrace + body.length + 2;
    match = headerRe.exec(source);
  }
  return actions;
}

function parseModelsAndInvariants(source) {
  const models = [];
  const invariants = new Set();
  const safeFalseConsts = new Set();
  const modelRe = /\bmodel\s+([a-zA-Z0-9_]+)\s*\{/g;
  let match = modelRe.exec(source);
  while (match != null) {
    const name = match[1];
    const openBrace = match.index + match[0].length - 1;
    const body = extractBalancedBlock(source, openBrace);
    const isNegative = /\bexpect\s*=\s*invariant\s*\(/.test(body);
    models.push({ name, isNegative });
    if (!isNegative) {
      for (const c of body.matchAll(/\bconst\s+([A-Z][A-Z0-9_]*)\s*=\s*false\s*;/g)) {
        safeFalseConsts.add(c[1]);
      }
    }
    const invBlock = /\binvariants\s*=\s*\[([\s\S]*?)\]/.exec(body);
    if (invBlock) {
      for (const inv of invBlock[1].matchAll(/State::([a-zA-Z0-9_]+)/g)) {
        invariants.add(inv[1]);
      }
    }
    modelRe.lastIndex = openBrace + body.length + 2;
    match = modelRe.exec(source);
  }
  return { models, invariants: [...invariants], safeFalseConsts };
}

function parseConditionalSelfTransitions(body, fieldName, variantSet) {
  const pairs = [];
  const re = new RegExp(
    `\\blet\\s+([a-zA-Z0-9_]+)\\s*=\\s*if\\s+self\\.${fieldName}\\s*==\\s*([A-Z][A-Za-z0-9_]*)\\s*\\{\\s*([A-Z][A-Za-z0-9_]*)\\s*\\}\\s*else\\s*\\{\\s*self\\.${fieldName}\\s*\\}\\s*;`,
    "g",
  );
  for (const m of body.matchAll(re)) {
    const [, varName, from, to] = m;
    if (
      variantSet.has(from) &&
      variantSet.has(to) &&
      new RegExp(`\\b${fieldName}\\s*:\\s*${varName}\\b`).test(body)
    ) {
      pairs.push({ from, to });
    }
  }
  return pairs;
}

function parseTargets(body, fieldName, variantSet) {
  const targets = new Set();
  const directRe = new RegExp(`\\b${fieldName}\\s*:\\s*([A-Za-z_][A-Za-z0-9_]*)`, "g");
  for (const match of body.matchAll(directRe)) {
    const token = match[1];
    if (variantSet.has(token)) {
      targets.add(token);
    } else {
      const letRe = new RegExp(`\\blet\\s+${token}\\s*=([\\s\\S]*?);`, "g");
      for (const letMatch of body.matchAll(letRe)) {
        const rhsWithoutComparisons = letMatch[1].replace(
          new RegExp(`self\\.${fieldName}\\s*(?:==|!=)\\s*[A-Z][A-Za-z0-9_]*`, "g"),
          "",
        );
        for (const lit of rhsWithoutComparisons.matchAll(/\b([A-Z][A-Za-z0-9_]*)\b/g)) {
          if (variantSet.has(lit[1])) targets.add(lit[1]);
        }
      }
    }
  }
  return [...targets];
}

function inferBoolFlagStates(actions, fieldName, variantSet) {
  const flagStates = new Map();
  for (const action of actions) {
    if (action.name === "init" || action.name === "next") continue;
    const targets = parseTargets(action.body, fieldName, variantSet);
    if (targets.length === 0) continue;
    for (const flagMatch of action.body.matchAll(/\b([a-z][a-z0-9_]*)\s*:\s*true\b/g)) {
      const flag = flagMatch[1];
      if (flag === fieldName) continue;
      const set = flagStates.get(flag) ?? new Set();
      for (const target of targets) set.add(target);
      flagStates.set(flag, set);
    }
  }
  return flagStates;
}

function stripBugGuardedDisjuncts(req, safeFalseConsts) {
  let cleaned = req;
  for (const constName of safeFalseConsts) {
    cleaned = cleaned.replace(
      new RegExp(
        `\\(\\s*${constName}\\s*&&[^)]*\\)|${constName}\\s*&&\\s*self\\.[a-z0-9_]+\\s*==\\s*[A-Z][A-Za-z0-9_]*`,
        "g",
      ),
      "",
    );
  }
  return cleaned;
}

function parseSources(body, fieldName, variants, variantSet, flagStates, safeFalseConsts) {
  const requires = [...body.matchAll(/\brequire\s+([^;]+);/g)].map((m) =>
    stripBugGuardedDisjuncts(m[1], safeFalseConsts),
  );
  const eqMatches = new Set();
  const neqMatches = new Set();
  for (const req of requires) {
    for (const m of req.matchAll(
      new RegExp(`self\\.${fieldName}\\s*==\\s*([A-Z][A-Za-z0-9_]*)`, "g"),
    )) {
      if (variantSet.has(m[1])) eqMatches.add(m[1]);
    }
    for (const m of req.matchAll(
      new RegExp(`self\\.${fieldName}\\s*!=\\s*([A-Z][A-Za-z0-9_]*)`, "g"),
    )) {
      if (variantSet.has(m[1])) neqMatches.add(m[1]);
    }
  }
  if (eqMatches.size > 0) return [...eqMatches];
  if (neqMatches.size > 0) return variants.filter((v) => !neqMatches.has(v));

  for (const req of requires) {
    const flagOnly = /^\s*self\.([a-z][a-z0-9_]*)\s*$/.exec(req);
    if (flagOnly && flagStates.has(flagOnly[1])) {
      return [...flagStates.get(flagOnly[1])];
    }
  }
  return null;
}

export function extractStatechart(specMeta, repoRoot = REPO_ROOT) {
  const raw = fs.readFileSync(path.join(repoRoot, specMeta.spec), "utf8");
  const clean = stripLineComments(raw);
  const variants = parseEnumVariants(clean, specMeta.enumName);
  const variantSet = new Set(variants);
  const actions = parseActions(clean);
  const initAction = actions.find((a) => a.name === "init");
  if (!initAction) {
    throw new Error(`Missing action init() in ${specMeta.spec}`);
  }
  const initTargets = parseTargets(initAction.body, specMeta.fieldName, variantSet);
  if (initTargets.length === 0) {
    throw new Error(`Could not determine initial ${specMeta.fieldName} in ${specMeta.spec}`);
  }

  const { models, invariants, safeFalseConsts } = parseModelsAndInvariants(clean);
  const flagStates = inferBoolFlagStates(actions, specMeta.fieldName, variantSet);
  const edgeKeys = new Set();
  const edges = [];

  const pushEdge = (from, to, action) => {
    const key = `${from}->${to}:${action}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ from, to, action });
  };

  for (const action of actions) {
    if (action.name === "init" || action.name === "next") continue;
    const condPairs = parseConditionalSelfTransitions(action.body, specMeta.fieldName, variantSet);
    if (condPairs.length > 0) {
      for (const pair of condPairs) pushEdge(pair.from, pair.to, action.name);
      continue;
    }
    const targets = parseTargets(action.body, specMeta.fieldName, variantSet);
    if (targets.length === 0) continue;
    const parsedSources = parseSources(
      action.body,
      specMeta.fieldName,
      variants,
      variantSet,
      flagStates,
      safeFalseConsts,
    );
    const sources = parsedSources ?? initTargets;
    for (const from of sources) {
      for (const to of targets) {
        pushEdge(from, to, action.name);
      }
    }
  }

  return {
    ...specMeta,
    variants,
    initStates: initTargets,
    edges,
    models,
    invariants,
  };
}

export function renderStatechartsMarkdown(repoRoot = REPO_ROOT) {
  const sections = [
    "# Protocol statecharts",
    "",
    "Generated from `spec/*.spock` by `npm run gen:statecharts`. Do not edit this file by hand; `npm run check:spock` verifies it matches the formal specifications.",
    "",
  ];

  for (const meta of STATECHART_SPECS) {
    const chart = extractStatechart(meta, repoRoot);
    const positiveModels = chart.models.filter((m) => !m.isNegative).map((m) => `\`${m.name}\``);
    const negativeModels = chart.models.filter((m) => m.isNegative).map((m) => `\`${m.name}\``);

    sections.push(`## ${chart.title}`);
    sections.push("");
    sections.push(chart.summary);
    sections.push("");
    sections.push(
      `- Spec: [\`${chart.spec}\`](../${chart.spec}) (\`${chart.fieldName}: ${chart.enumName}\`)`,
    );
    sections.push(`- Owner: [\`${chart.owner}\`](../${chart.owner})`);
    sections.push(`- Positive models: ${positiveModels.join(", ") || "none"}`);
    sections.push(`- Negative counterexample models: ${negativeModels.join(", ") || "none"}`);
    sections.push(
      `- Checked invariants: ${chart.invariants.map((inv) => `\`${inv}\``).join(", ") || "none"}`,
    );
    sections.push("");
    sections.push("```mermaid");
    sections.push("stateDiagram-v2");
    for (const init of chart.initStates) {
      sections.push(`  [*] --> ${init}`);
    }
    for (const edge of chart.edges) {
      sections.push(`  ${edge.from} --> ${edge.to}: ${edge.action}`);
    }
    sections.push("```");
    sections.push("");
  }

  return sections.join("\n");
}

function main() {
  const args = process.argv.slice(2);
  const checkOnly = args.includes("--check");
  const positional = args.filter((arg) => !arg.startsWith("--"));
  const outPath = positional[0] ? path.resolve(positional[0]) : DEFAULT_OUT;
  const rendered = renderStatechartsMarkdown(REPO_ROOT);

  if (checkOnly) {
    if (!fs.existsSync(outPath)) {
      console.error(`Missing ${path.relative(REPO_ROOT, outPath)}. Run: npm run gen:statecharts`);
      process.exit(1);
    }
    const existing = fs.readFileSync(outPath, "utf8");
    if (existing !== rendered) {
      console.error(
        `${path.relative(REPO_ROOT, outPath)} is out of sync with spec/*.spock. Run: npm run gen:statecharts`,
      );
      process.exit(1);
    }
    console.log("Spock statecharts match spec/*.spock.");
    return;
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, rendered, "utf8");
  console.log(
    `Wrote ${path.relative(REPO_ROOT, outPath)} (${STATECHART_SPECS.length} statecharts).`,
  );
}

const isEntrypoint =
  process.argv[1] != null && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main();
}
