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
    exactBfs: true,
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

function parseAllEnums(source) {
  const enums = new Map();
  const re =
    /\btype\s+([A-Z][A-Za-z0-9_]*)\s*=([\s\S]*?)(?=\n\n|\n(?:type|const|struct|impl|model)\b|$)/g;
  for (const match of source.matchAll(re)) {
    const variants = [...match[2].matchAll(/\|\s*([A-Z][A-Za-z0-9_]*)/g)].map((m) => m[1]);
    if (variants.length > 0) enums.set(match[1], variants);
  }
  return enums;
}

function parseEnumVariants(source, enumName) {
  const variants = parseAllEnums(source).get(enumName);
  if (!variants) {
    throw new Error(`Could not find enum type ${enumName}`);
  }
  return variants;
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
  const safeConsts = new Map();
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
      for (const c of body.matchAll(/\bconst\s+([A-Z][A-Z0-9_]*)\s*=\s*(true|false|-?\d+)\s*;/g)) {
        const parsedVal = c[2] === "true" ? true : c[2] === "false" ? false : Number(c[2]);
        safeConsts.set(c[1], parsedVal);
        if (parsedVal === false) safeFalseConsts.add(c[1]);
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
  return { models, invariants: [...invariants], safeConsts, safeFalseConsts };
}

function splitTopLevel(text, delimiter) {
  const parts = [];
  let depthParen = 0;
  let depthBrace = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "(") depthParen += 1;
    else if (ch === ")") depthParen -= 1;
    else if (ch === "{") depthBrace += 1;
    else if (ch === "}") depthBrace -= 1;
    else if (depthParen === 0 && depthBrace === 0 && text.startsWith(delimiter, i)) {
      parts.push(text.slice(start, i));
      start = i + delimiter.length;
      i += delimiter.length - 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function evalScalarExpr(rawExpr, state, env, consts) {
  const expr = rawExpr.trim();
  if (expr === "true") return true;
  if (expr === "false") return false;
  if (/^-?\d+$/.test(expr)) return Number(expr);

  const orParts = splitTopLevel(expr, "||");
  if (orParts.length > 1) {
    return orParts.some((part) => Boolean(evalScalarExpr(part, state, env, consts)));
  }
  const andParts = splitTopLevel(expr, "&&");
  if (andParts.length > 1) {
    return andParts.every((part) => Boolean(evalScalarExpr(part, state, env, consts)));
  }

  if (expr.startsWith("(") && expr.endsWith(")")) {
    let depth = 0;
    let wrapsWhole = true;
    for (let i = 0; i < expr.length - 1; i += 1) {
      if (expr[i] === "(") depth += 1;
      else if (expr[i] === ")") {
        depth -= 1;
        if (depth === 0) {
          wrapsWhole = false;
          break;
        }
      }
    }
    if (wrapsWhole) return evalScalarExpr(expr.slice(1, -1), state, env, consts);
  }

  if (expr.startsWith("!")) {
    return !evalScalarExpr(expr.slice(1), state, env, consts);
  }

  for (const op of ["==", "!=", ">=", "<=", ">", "<"]) {
    const cmp = splitTopLevel(expr, op);
    if (cmp.length === 2) {
      const lhs = evalScalarExpr(cmp[0], state, env, consts);
      const rhs = evalScalarExpr(cmp[1], state, env, consts);
      if (op === "==") return lhs === rhs;
      if (op === "!=") return lhs !== rhs;
      if (op === ">=") return lhs >= rhs;
      if (op === "<=") return lhs <= rhs;
      if (op === ">") return lhs > rhs;
      return lhs < rhs;
    }
  }

  for (const op of ["+", "-"]) {
    const arith = splitTopLevel(expr, ` ${op} `);
    if (arith.length === 2) {
      const lhs = Number(evalScalarExpr(arith[0], state, env, consts));
      const rhs = Number(evalScalarExpr(arith[1], state, env, consts));
      return op === "+" ? lhs + rhs : lhs - rhs;
    }
  }

  if (expr.startsWith("self.")) {
    return state[expr.slice("self.".length)];
  }
  if (Object.hasOwn(env, expr)) return env[expr];
  if (consts.has(expr)) return consts.get(expr);
  return expr;
}

function parseStructAssignments(blockBody, baseState, env, consts) {
  const next = { ...baseState };
  const cleaned = blockBody.replace(/^\s*\.\.self\s*,?/m, "").trim();
  for (const part of splitTopLevel(cleaned, ",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const colon = trimmed.indexOf(":");
    if (colon === -1) continue;
    const key = trimmed.slice(0, colon).trim();
    const valExpr = trimmed.slice(colon + 1).trim();
    next[key] = evalScalarExpr(valExpr, baseState, env, consts);
  }
  return next;
}

function evalBlockExpr(rawBlock, state, env, consts) {
  let cursor = 0;
  const text = rawBlock.trim();
  const localEnv = { ...env };

  while (cursor < text.length) {
    while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1;
    if (cursor >= text.length) break;

    if (text.startsWith("require ", cursor)) {
      const semi = text.indexOf(";", cursor);
      const cond = text.slice(cursor + "require ".length, semi);
      if (!evalScalarExpr(cond, state, localEnv, consts)) return null;
      cursor = semi + 1;
      continue;
    }

    if (text.startsWith("let ", cursor)) {
      const eq = text.indexOf("=", cursor);
      const name = text.slice(cursor + "let ".length, eq).trim();
      let rhsStart = eq + 1;
      while (rhsStart < text.length && /\s/.test(text[rhsStart])) rhsStart += 1;
      let depth = 0;
      let semi = rhsStart;
      while (semi < text.length) {
        if (text[semi] === "{") depth += 1;
        else if (text[semi] === "}") depth -= 1;
        else if (text[semi] === ";" && depth === 0) break;
        semi += 1;
      }
      const rhs = text.slice(rhsStart, semi).trim();
      localEnv[name] = rhs.startsWith("if ")
        ? evalBlockExpr(rhs, state, localEnv, consts)
        : evalScalarExpr(rhs, state, localEnv, consts);
      cursor = semi + 1;
      continue;
    }

    if (text.startsWith("if ", cursor)) {
      let pos = cursor;
      while (pos < text.length) {
        while (pos < text.length && /\s/.test(text[pos])) pos += 1;
        if (text.startsWith("if ", pos) || text.startsWith("else if ", pos)) {
          const isElseIf = text.startsWith("else if ", pos);
          const condStart = pos + (isElseIf ? "else if ".length : "if ".length);
          const brace = text.indexOf("{", condStart);
          const cond = text.slice(condStart, brace).trim();
          const branchBody = extractBalancedBlock(text, brace);
          pos = brace + branchBody.length + 2;
          if (evalScalarExpr(cond, state, localEnv, consts)) {
            return evalBlockExpr(branchBody, state, localEnv, consts);
          }
          continue;
        }
        if (text.startsWith("else", pos)) {
          const brace = text.indexOf("{", pos + "else".length);
          const branchBody = extractBalancedBlock(text, brace);
          return evalBlockExpr(branchBody, state, localEnv, consts);
        }
        break;
      }
      return null;
    }

    if (text.startsWith("match ", cursor)) {
      const brace = text.indexOf("{", cursor + "match ".length);
      const discExpr = text.slice(cursor + "match ".length, brace).trim();
      const discVal = evalScalarExpr(discExpr, state, localEnv, consts);
      const matchBody = extractBalancedBlock(text, brace);
      let pos = 0;
      while (pos < matchBody.length) {
        while (pos < matchBody.length && /[\s,]/.test(matchBody[pos])) pos += 1;
        if (pos >= matchBody.length) break;
        const arrow = matchBody.indexOf("=>", pos);
        if (arrow === -1) break;
        const pattern = matchBody.slice(pos, arrow).trim();
        let armStart = arrow + 2;
        while (armStart < matchBody.length && /\s/.test(matchBody[armStart])) armStart += 1;
        let armExpr;
        if (matchBody.startsWith("Self", armStart) || matchBody[armStart] === "{") {
          const open = matchBody.indexOf("{", armStart);
          const inner = extractBalancedBlock(matchBody, open);
          armExpr = matchBody.slice(armStart, open + inner.length + 2);
          pos = open + inner.length + 2;
        } else {
          const comma = matchBody.indexOf(",", armStart);
          armExpr = comma === -1 ? matchBody.slice(armStart) : matchBody.slice(armStart, comma);
          pos = comma === -1 ? matchBody.length : comma + 1;
        }
        if (pattern === discVal || pattern === "_") {
          const trimmedArm = armExpr.trim();
          const unwrapped =
            trimmedArm.startsWith("{") && trimmedArm.endsWith("}")
              ? trimmedArm.slice(1, -1)
              : trimmedArm;
          return evalBlockExpr(unwrapped, state, localEnv, consts);
        }
      }
      return null;
    }

    if (text.startsWith("Self", cursor) || text.startsWith("State", cursor)) {
      const open = text.indexOf("{", cursor);
      const inner = extractBalancedBlock(text, open);
      return parseStructAssignments(inner, state, localEnv, consts);
    }

    return evalScalarExpr(text.slice(cursor), state, localEnv, consts);
  }
  return null;
}

function buildInitialStates(initBody, enums, consts) {
  const anyHeader = /^\s*any\s+([\s\S]*?)\{/.exec(initBody);
  if (!anyHeader) {
    const open = initBody.indexOf("{");
    const inner = extractBalancedBlock(initBody, open);
    return [parseStructAssignments(inner, {}, {}, consts)];
  }
  const bindings = [...anyHeader[1].matchAll(/([a-zA-Z0-9_]+)\s*:\s*([A-Z][A-Za-z0-9_]*)/g)].map(
    (m) => ({ name: m[1], values: enums.get(m[2]) ?? [] }),
  );
  const block = extractBalancedBlock(initBody, anyHeader.index + anyHeader[0].length - 1);
  const structOpen = block.indexOf("{");
  const structInner = extractBalancedBlock(block, structOpen);

  let envs = [{}];
  for (const binding of bindings) {
    envs = envs.flatMap((env) => binding.values.map((val) => ({ ...env, [binding.name]: val })));
  }
  return envs.map((env) => parseStructAssignments(structInner, {}, env, consts));
}

function extractExactBfsStatechart(clean, specMeta) {
  const enums = parseAllEnums(clean);
  const variants = parseEnumVariants(clean, specMeta.enumName);
  const actions = parseActions(clean);
  const initAction = actions.find((a) => a.name === "init");
  if (!initAction) throw new Error(`Missing action init() in ${specMeta.spec}`);

  const { models, invariants, safeConsts } = parseModelsAndInvariants(clean);
  const initialStates = buildInitialStates(initAction.body, enums, safeConsts);
  const stepActions = actions.filter((a) => a.name !== "init" && a.name !== "next");

  const visited = new Set();
  const queue = [];
  const initStates = new Set();
  for (const state of initialStates) {
    initStates.add(state[specMeta.fieldName]);
    const key = JSON.stringify(state);
    if (!visited.has(key)) {
      visited.add(key);
      queue.push(state);
    }
  }

  const edgeKeys = new Set();
  const edges = [];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const action of stepActions) {
      const next = evalBlockExpr(action.body, current, {}, safeConsts);
      if (next == null) continue;
      const from = current[specMeta.fieldName];
      const to = next[specMeta.fieldName];
      const edgeKey = `${from}->${to}:${action.name}`;
      if (!edgeKeys.has(edgeKey)) {
        edgeKeys.add(edgeKey);
        edges.push({ from, to, action: action.name });
      }
      const nextKey = JSON.stringify(next);
      if (!visited.has(nextKey)) {
        visited.add(nextKey);
        queue.push(next);
      }
    }
  }

  return {
    ...specMeta,
    variants,
    initStates: [...initStates],
    edges,
    models,
    invariants,
  };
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
  if (specMeta.exactBfs) {
    return extractExactBfsStatechart(clean, specMeta);
  }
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
