import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { API } from "tsrs/unstable/sync";
import {
  exportedSignatureTexts,
  forbiddenExportedParam,
  isCodeRowAllowed,
  sourceMatchesCodeRow,
  sourceModuleSpecifiers,
  type CodeRow,
} from "./architectureRulesHelpers.ts";

const SRC_ROOT = join(process.cwd(), "src");

export type SourceRule = {
  id: string;
  pattern: RegExp;
  allowedPaths: string[];
};

const CODE_KINDS = new Set([
  "module",
  "identifier",
  "process-env",
  "escape-call",
  "sql-status",
  "console-call",
  "call",
  "member-call",
  "optional-field",
  "fence-literal",
  "github-list",
]);

function loadCodeRows(): CodeRow[] {
  const dir = join(process.cwd(), "scripts", "guards");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as CodeRow)
    .filter((row) => CODE_KINDS.has(row.kind));
}

const SOURCE_RULES: SourceRule[] = [
  {
    id: "review-summary-comment-single-writer",
    pattern: /\.upsertProgressComment\(/,
    allowedPaths: ["src/review/publish/reviewPublish.ts", "src/agent/triage/publishTriage.ts"],
  },
];

function walkTsFiles(dir: string): string[] {
  const entries = readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...walkTsFiles(full));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".ts")) files.push(full);
  }
  return files;
}

function codeRowViolations(rows: CodeRow[]): string[] {
  const files = walkTsFiles(SRC_ROOT).map((file) => ({
    file,
    rel: relative(process.cwd(), file),
    text: readFileSync(file, "utf8"),
  }));
  const violations: string[] = [];
  for (const row of rows) {
    for (const { file, rel, text } of files) {
      if (isCodeRowAllowed(rel, row.allow)) continue;
      if (sourceMatchesCodeRow(row, file, text))
        violations.push(`${row.id}: ${rel}${row.fix == null ? "" : `: ${row.fix}`}`);
    }
  }
  return violations;
}

function legacyOctokit(text: string): boolean {
  const cleaned = text.replace(/\/\*[\s\S]*?\*\//g, "");
  return /\bfrom\s+["']@octokit\//.test(cleaned) || /\bimport\s+["']@octokit\//.test(cleaned);
}

function legacyValueImport(text: string, specifier: "pg" | "pg-boss"): boolean {
  const cleaned = text.replace(/\/\*[\s\S]*?\*\//g, "");
  const quoted = `["']${specifier}["']`;
  const clauses = cleaned.split(new RegExp(`\\bfrom\\s*${quoted}`));
  for (let i = 0; i < clauses.length - 1; i += 1) {
    const before = clauses.slice(0, i + 1).join(`from "${specifier}"`);
    const head = before.match(/[\s\S]*\b(import|export)\b([\s\S]*)$/);
    if (head == null) continue;
    if (!/^\s*type\b/.test(head[2] ?? "")) return true;
  }
  return new RegExp(`\\bimport\\s*\\(\\s*${quoted}\\s*\\)`).test(cleaned);
}

function legacyPi(text: string): boolean {
  const stripped = text.replace(/^import\s+type\b[^;]*;/gm, "");
  return /\b(?:from|import)\s*(?:\(\s*)?["']@earendil-works\//.test(stripped);
}

function checkSourceRule(rule: SourceRule): string[] {
  const allowed = new Set(rule.allowedPaths);
  const violations: string[] = [];
  for (const file of walkTsFiles(SRC_ROOT)) {
    const rel = relative(process.cwd(), file);
    if (allowed.has(rel)) continue;
    const text = readFileSync(file, "utf8");
    if (rule.pattern.test(text)) violations.push(`${rule.id}: ${rel}`);
  }
  return violations;
}

function runtimeImportGraph(entry: string, options: { staticOnly?: boolean } = {}): Set<string> {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    const stripped = text
      .replace(/^import\s+type\s*\{[^}]*\}\s*from\s*["'][^"']+["'];?\s*$/gm, "")
      .replace(/^import\s+type\s+[^\n]+$/gm, "");
    for (const match of stripped.matchAll(
      /(?:\bfrom\s+["'](\.[^"']+)["']|\bimport\s*\(\s*["'](\.[^"']+)["']\s*\))/g,
    )) {
      if (options.staticOnly && match[1] == null) continue;
      let spec = match[1] ?? match[2];
      if (spec == null) continue;
      if (spec.endsWith(".js")) spec = `${spec.slice(0, -3)}.ts`;
      else if (!spec.endsWith(".ts")) spec = `${spec}.ts`;
      const resolved = relative(process.cwd(), join(file, "..", spec)).replace(/\\/g, "/");
      const normalized = resolved.startsWith("src/")
        ? resolved
        : `src/${resolved.split("src/").pop()}`;
      if (!seen.has(normalized) && existsSync(join(process.cwd(), normalized)))
        queue.push(normalized);
    }
  }
  return seen;
}

type CommentLint = { lines: Record<string, number[]>; fixed: Record<string, string> };

type LintReport = {
  diagnostics: { code: string; filename: string; labels: { span: { line: number } }[] }[];
};

type PluginRuleConfig = {
  rules: Record<string, unknown>;
  overrides?: { files: string[]; rules: Record<string, unknown> }[];
};

type PluginLint = {
  lines: (rule: string) => Record<string, number[]>;
  fixed: Record<string, string>;
};

function repoPluginRules(): PluginRuleConfig {
  const repoConfig: PluginRuleConfig = JSON.parse(
    readFileSync(join(process.cwd(), ".oxlintrc.json"), "utf8"),
  );
  return {
    rules: Object.fromEntries(
      Object.entries(repoConfig.rules ?? {}).filter(([name]) => name.startsWith("pr-agent/")),
    ),
    overrides: (repoConfig.overrides ?? [])
      .map((override) => ({
        files: override.files,
        rules: Object.fromEntries(
          Object.entries(override.rules).filter(([name]) => name.startsWith("pr-agent/")),
        ),
      }))
      .filter((override) => Object.keys(override.rules).length > 0),
  };
}

function lintWithPlugin(
  files: Record<string, string>,
  options: { fix?: boolean; config?: PluginRuleConfig } = {},
): PluginLint {
  const repoConfig: { jsPlugins?: Array<string | { name: string; specifier: string }> } =
    JSON.parse(readFileSync(join(process.cwd(), ".oxlintrc.json"), "utf8"));
  const dir = mkdtempSync(join(tmpdir(), "pr-agent-lint-"));
  try {
    const config = {
      jsPlugins: (repoConfig.jsPlugins ?? []).flatMap((entry) =>
        typeof entry === "string" ? [resolve(process.cwd(), entry)] : [],
      ),
      ...(options.config ?? repoPluginRules()),
    };
    const configPath = join(dir, "oxlintrc.json");
    writeFileSync(configPath, JSON.stringify(config));
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(dir, name, ".."), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    let raw = "";
    try {
      raw = execFileSync(
        join(process.cwd(), "node_modules", ".bin", "oxlint"),
        ["--format", "json", "-c", configPath, ...(options.fix ? ["--fix"] : []), "."],
        { encoding: "utf8", cwd: dir },
      );
    } catch (error) {
      const stdout = error instanceof Error && "stdout" in error ? error.stdout : undefined;
      raw = typeof stdout === "string" ? stdout : "";
      if (!raw.trim().startsWith("{")) throw error;
    }
    const report: LintReport = JSON.parse(raw);
    const fixed = Object.fromEntries(
      Object.keys(files).map((name) => [name, readFileSync(join(dir, name), "utf8")]),
    );
    const lines = (rule: string) => {
      const found: Record<string, number[]> = Object.fromEntries(
        Object.keys(files).map((name) => [name, []]),
      );
      for (const item of report.diagnostics) {
        if (item.code !== `pr-agent(${rule})`) continue;
        const name = item.filename.replace(/\\/g, "/");
        const list = Object.hasOwn(found, name) ? found[name] : undefined;
        if (!list) throw new Error(`lint diagnostic for unknown probe file: ${name}`);
        list.push(item.labels[0]?.span.line ?? 0);
      }
      for (const list of Object.values(found)) list.sort((a, b) => a - b);
      return found;
    };
    return { lines, fixed };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function lintComments(files: Record<string, string>, fix: boolean): CommentLint {
  const nested = Object.fromEntries(
    Object.entries(files).map(([name, text]) => [`src/${name}`, text]),
  );
  const run = lintWithPlugin(nested, { fix });
  const flat = <T>(record: Record<string, T>) =>
    Object.fromEntries(
      Object.entries(record).map(([name, value]) => [name.slice("src/".length), value]),
    );
  return {
    lines: flat(run.lines("no-comments")),
    fixed: flat(run.fixed),
  };
}

const suppression = (tool: "oxlint" | "eslint", rest: string) => `${tool}-disable${rest}`;

const VALID_SUPPRESSION = `// ${suppression("oxlint", "-next-line no-console -- Probe output.")}`;

const COMMENT_PROBE = [
  "// line",
  "/* block */",
  "/** jsdoc */",
  "export const a = 1; // trailing",
  `/* ${suppression("eslint", " no-console")} */`,
  `// ${suppression("eslint", "-next-line no-console")}`,
  `// ${suppression("oxlint", "-next-line no-console")}`,
  "// @ts-expect-error",
  'export const url = "https://example.com/* not a comment */";',
  "export const tpl = `// ${a} /* still text */`;",
  "export const re = /\\/\\*[^*]*\\//;",
  VALID_SUPPRESSION,
  "console.log(a);",
  '/// <reference types="node" />',
  "",
].join("\n");

const JSX_PROBE = "export const view = <div>{/* note */}</div>;\n";

const ASI_PROBE = "export function f() {\n  return /*\n  */ 1;\n}\n";

const PROMPT_LAYOUT_PROBE: Record<string, string> = {
  "src/prompts/policy/prompt.ts": "export const a = 1;\n",
  "src/prompts/ask/rules.ts": "export const a = 1;\n",
  "src/prompts/ask/prompt.tsx": "export const a = 1;\n",
  "src/prompts/ask/extra/prompt.ts": "export const a = 1;\n",
  "src/prompts/index.ts": "export const a = 1;\n",
  "src/prompts/featurePrompts.ts": "export const a = 1;\n",
  "src/prompts/orchestratorPrompt.ts": "export const a = 1;\n",
  "src/prompts/specialistPrompts.ts": "export const a = 1;\n",
  "src/prompts/shared.ts": "export const a = 1;\n",
  "src/agent/rules.ts": "export const a = 1;\n",
};

const PROMPT_IMPORTS_PROBE: Record<string, string> = {
  "src/review/sectionImports.ts": [
    'import { a } from "../prompts/ask/behavior.ts";',
    'export { b } from "../prompts/shared/context.ts";',
    'export const c = () => import("../prompts/triage/output.ts");',
    'import type { D } from "../prompts/other.ts";',
    "export const e = [a];",
    "",
  ].join("\n"),
  "src/agent/entryImports.ts": [
    'import { askSystemPrompt } from "../prompts/featurePrompts.ts";',
    'import { envelope } from "../prompts/shared.ts";',
    'import { specialistSharedPrefix } from "../prompts/specialistPrompts.ts";',
    'import { a } from "./prompts/ask/behavior.ts";',
    "export const e = [askSystemPrompt, envelope, specialistSharedPrefix, a];",
    "",
  ].join("\n"),
  "src/review/repairImports.ts":
    'import { repair } from "../prompts/shared.ts";\nexport const e = repair;\n',
  "src/prompts/featurePrompts.ts": [
    'import { loadRepoPolicy } from "../review/repoPolicy.ts";',
    'import { readFileSync } from "node:fs";',
    'import type { Config } from "../settings/index.ts";',
    'import { MAX_TOOL_ROUNDS } from "../settings/index.ts";',
    'import { escape } from "../util/escape.ts";',
    'import { envelope } from "./shared.ts";',
    "export const e = [loadRepoPolicy, readFileSync, MAX_TOOL_ROUNDS];",
    "export const f = [escape, envelope];",
    "export type G = Config;",
    "",
  ].join("\n"),
  "src/prompts/shared.ts": [
    'import { triageSystemPrompt } from "./featurePrompts.ts";',
    'import type { AskInput } from "./orchestratorPrompt.ts";',
    'import { escape } from "../util/escape.ts";',
    "export const e = [triageSystemPrompt, escape];",
    "export type F = AskInput;",
    "",
  ].join("\n"),
  "test/promptImports.ts": 'import { a } from "../src/prompts/ask/behavior.ts";\nexport { a };\n',
};

const PROMPT_SINKS_PROBE: Record<string, string> = {
  "src/agent/sinks.ts": [
    'import { prompt, render } from "../prompts/ask/prompt.ts";',
    'import { foreign } from "./other.ts";',
    'import * as prompts from "../prompts/ask/prompt.ts";',
    'session.send("inline", { phase: "ask" });',
    "activeSession.send(`inline ${prompt}`);",
    'session.send(prompt + "suffix");',
    'const local = "inline"; session.send(local);',
    "session.send(foreign);",
    "function shadow(prompt: string) { session.send(prompt); }",
    "session.send(render(runtime));",
    "session.send(render({ runtime, nested: runtime.value }));",
    'session.send(render("inline"));',
    "const built = render(runtime); session.send(built);",
    "let mutable = render(runtime); session.send(mutable);",
    "const alias = prompt; session.send(alias);",
    "session.send(prompt, { phase: `ask`, checkpointId: foreign });",
    'boss.send("queue", "payload"); target.send("ipc");',
    "sendWithRetry(`recon`, prompt, { checkpointId: `recon` });",
    'sendWithRetry("recon", "inline");',
    "runSubmitOnlyRound(session, prompt);",
    "runSubmitOnlyRound(session, `inline`);",
    "send(session, prompt, { phase: `specialist` });",
    'send(session, "inline");',
    "session.send(prompts.prompt);",
    "session.send(prompts.render(runtime));",
    "const namespaced = prompts.render(runtime); session.send(namespaced);",
    "function sendWithRetry(phase: string, text: string) { session.send(text); text = prompt; }",
    "function runSubmitOnlyRound(session: unknown, text: string) { activeSession.send(text); text += prompt; }",
    "const send = (session: unknown, text: string) => { session.send(text); text++; };",
    "const defaultSubmitOnlySend = (activeSession: unknown, activePrompt: string) => activeSession.send(activePrompt);",
    "function shadowBuilder(render: Function) { const text = render(runtime); session.send(text); }",
    "function sendWithRetry(phase: string, text: string) { function nested(text: string) { text = prompt; } session.send(text); }",
    "function sendWithRetry(phase: string, text: string) { ({ text } = runtime); }",
    "session.send(runtime.flag ? prompt : prompts.prompt);",
    'session.send(runtime.flag ? prompt : "inline");',
    'session.send("flag" ? prompt : prompts.prompt);',
    "session.send(prompt ?? prompts.prompt); session.send(prompt || prompts.prompt);",
    "session.send(runtime.flag ? (prompt ?? prompts.prompt) : prompts.prompt);",
    "session.send(prompt ?? foreign);",
    "const selected = runtime.flag ? render(runtime) : prompts.render(runtime); session.send(selected);",
    "const templated = `inline ${prompt}`; session.send(templated);",
    "const cyclic = cyclic; session.send(cyclic);",
    'const filtered = runtime.flag ? render({ items: runtime.items.filter((item) => item.phase !== "done") }) : prompt; session.send(filtered);',
    'const inlineCallback = render({ items: runtime.items.map(() => "inline") }); session.send(inlineCallback);',
    "runSubmitOnlyRound(session, prompt, (active, text, opts) => send(active, text, opts));",
    "runSubmitOnlyRound(session, prompt, (active, text) => { text = prompt; return activeSession.send(text); });",
    "otherWrapper(session, prompt, (active, text) => session.send(text));",
    "runSubmitOnlyRound(session, prompt, opts, (active, text) => session.send(text));",
    "runSubmitOnlyRound(session, prompt, (active, text) => { const alias = text; return activeSession.send(alias); });",
    "runSubmitOnlyRound(session, prompt, (active, text) => { function nested(text: string) { session.send(text); } return activeSession.send(text); });",
    "runSubmitOnlyRound(session, prompt, (active, text) => { ({ text } = runtime); return activeSession.send(text); });",
    "runSubmitOnlyRound(session, prompt, (active, text) => session.send(active));",
    'session.send(render({ matches: runtime.value === "done", kind: typeof "value", has: "x" in runtime }));',
    "session.send(render({ items: runtime.items.map(() => `inline`) }));",
    'session.send(render({ matches: helper("inline") === runtime.value }));',
    "",
  ].join("\n"),
  "src/agent/specs.ts": [
    'import { prompt, render } from "../prompts/ask/prompt.ts";',
    "runFeatureAgent({ userContent: prompt, nudge: prompt, repairPrompt: render }, runtime);",
    'runFeatureAgent({ userContent: "inline", nudge: prompt, repairPrompt: render }, runtime);',
    "runFeatureAgent({ userContent: prompt, nudge: `inline`, repairPrompt: render }, runtime);",
    'runFeatureAgent({ userContent: prompt, nudge: prompt, repairPrompt: () => "inline" }, runtime);',
    "const local = runtime; runFeatureAgent({ userContent: local, nudge: prompt, repairPrompt: render }, runtime);",
    "createSession({ systemPrompt: prompt, role: `ask` });",
    'createSession({ systemPrompt: "inline" });',
    "const systemPrompt = runtime; createSession({ systemPrompt });",
    'const tool = { description: "tool prose" }; v.description("schema prose");',
    "runFeatureAgent({ userContent: render({ runtime }), nudge: prompt, repairPrompt: render }, runtime);",
    "runFeatureAgent({ userContent: setup.userContent, nudge: spec.nudge, repairPrompt: spec.repairPrompt }, runtime);",
    "createSession({ systemPrompt: params.systemPrompt });",
    "runFeatureAgent({ repairPrompt: (error: string) => render(error) }, runtime);",
    "runFeatureAgent({ userContent: setup.other }, runtime);",
    'const value = { userContent: "inline" };',
    "const MAP = { ask: prompt, review: render(runtime) }; createSession({ systemPrompt: MAP[role] });",
    'const BAD_MAP = { ask: prompt, review: "inline" }; createSession({ systemPrompt: BAD_MAP[role] });',
    "function nestedMap() { const MAP = { ask: prompt }; createSession({ systemPrompt: MAP[role] }); }",
    "function createFeaturePiSession(params: { systemPrompt: string }) { params = runtime; }",
    "function runFeatureAgent(spec: unknown) { spec.userContent = prompt; }",
    "runFeatureAgent({ repairPrompt: (error: string) => { return render(error); } }, runtime);",
    'runFeatureAgent({ repairPrompt: () => { return "inline"; } }, runtime);',
    "session.send(spec.repairPrompt(runtime));",
    "session.send(render({ userContent: runtime.other }));",
    "const TYPED_MAP = { ask: prompt } satisfies Record<string, string>; createSession({ systemPrompt: TYPED_MAP[role] });",
    "const task = { briefMessage: render(runtime) }; send(session, task.briefMessage);",
    'const taskWithLiteral = { briefMessage: "inline" }; send(session, taskWithLiteral.briefMessage);',
    "send(session, params.briefMessage);",
    "",
  ].join("\n"),
  "src/agent/compaction.ts": [
    'import { prompt, render } from "../prompts/compaction/prompt.ts";',
    "streamFn(model, { messages: [{ role: `user`, content: [{ type: `text`, text: prompt }], timestamp: Date.now() }] }, { cacheRetention: `none` });",
    'streamFn(model, { messages: [{ content: [{ text: "inline" }] }] });',
    "streamFn(model, normalizeContext({ messages: [{ content: [{ text: `inline` }] }] }));",
    "const local = runtime; streamFn(model, { messages: [{ content: [{ text: local }] }] });",
    "const built = render(runtime); streamFn(model, normalizeContext({ messages: [{ content: [{ text: built }] }] }));",
    "streamFn(model, { messages: [{ content: [{ text: render(runtime) }] }] });",
    "",
  ].join("\n"),
  "src/agent/stores.ts": [
    'import { prompt, render } from "../prompts/ask/prompt.ts";',
    'spec.userContent = "inline";',
    'spec["nudge"] = `x`;',
    "spec.systemPrompt += prompt;",
    "spec.userContent = render(runtime);",
    'spec["nudge"] = prompt;',
    'const computedBad = { ["repairPrompt"]: "inline" };',
    'const computedGood = { ["userContent"]: render(runtime) };',
    "spec.userContent = foreign;",
    'spec.other = "ordinary";',
    'spec["other"] = `ordinary`;',
    'spec["briefMessage"] ||= prompt;',
    "spec.nudge ??= prompt;",
    "spec.userContent = spec.nudge;",
    "spec.systemPrompt += render(runtime);",
    'function runFeatureAgent(spec: unknown) { spec["userContent"] = prompt; }',
    "",
  ].join("\n"),
  "src/prompts/ask/prompt.ts":
    'session.send("inline"); createSession({ systemPrompt: "inline" });\n',
  "test/promptSinks.ts": 'session.send("inline"); createSession({ systemPrompt: "inline" });\n',
  "scripts/promptSinks.ts": 'session.send("inline"); createSession({ systemPrompt: "inline" });\n',
};

const PROMPT_STYLE_PROBE: Record<string, string> = {
  "src/prompts/ask/prompt.ts": [
    'export const caps = "Do SOMETHING now.";',
    "export const template = `Read CAREFULLY ${runtime}.`;",
    'export const pressure = "You MUST read this.";',
    'export const never = "NEVER skip the read.";',
    'export const always = "ALWAYS check the path.";',
    'export const critical = "This is CRITICAL.";',
    'export const important = "This is IMPORTANT.";',
    'export const phrase = "Under no circumstances skip the read.";',
    'export const bang = "Read the file!";',
    'const helper = "Read LOUDLY."; export const alias = helper;',
    'export const allowed = "Use API, JSON, PR, SOP, ASD-STE100, UTF-8, SQL/XSS and JS/TS. Report P0/P1 and AND/OR.";',
    'export const contract = "detail (required): MUST BE SHORT!";',
    'export const tag = "<UNTRUSTED_EVIDENCE>";',
    'export const flags = new RegExp(runtime, "GI");',
    'export const modal = "You must read the file. Never invent evidence. Always cite the path.";',
    'export const enums = "Use severity values P0, P1, P2, or P3, never CRITICAL, HIGH, or MEDIUM.";',
    'export const identifiers = "Read AGENTS.md, CLAUDE.md and `HEAD`. Use `SEARCH_TRUNCATED` and `TODO`.";',
    'export const sizes = "Use size values XS, XL, or XXL.";',
    'export const method = "Use GET /health and flowchart LR or TB.";',
    'export const comparison = "Use != and !==. Keep !value and https://example.com/!x.";',
    'const unused = "IGNORE this!";',
    'export type Kind = "LOUD";',
    "export const quotedBang = 'Say \"Done!\"';",
    "export const helperCall = () => helper;",
    'export const emphasizedEnum = "The risk is HIGH.";',
    "export const split = `Read ${runtime} NOW!`;",
    'export const quotedPressure = "Use `MUST` for emphasis.";',
    'export const quotedUnknown = "Use `SHOUT` for emphasis.";',
    'export const bareTag = wrapUntrustedBlock("UNTRUSTED_EVIDENCE", runtime);',
    'export const enumThenPressure = "Use severity values P0, P1. This is CRITICAL.";',
    'export default "Read FORCEFULLY.";',
    'const specifierText = "Read SOFTLY.";',
    "export { specifierText as guidance };",
    'export const bareGet = "Use GET now.";',
    'export const bareHead = "Read HEAD now.";',
    'export const bareLr = "Use LR now.";',
    'export const bareTb = "Use TB now.";',
    'export const bareXs = "Use XS now.";',
    'export const bareXl = "Use XL now.";',
    'export const bareXxl = "Use XXL now.";',
    'export const bareAgents = "Ask AGENTS now.";',
    'export const bareClaude = "Ask CLAUDE now.";',
    'export const bareGemini = "Ask GEMINI now.";',
    'export const rawTag = "<note>";',
    'export const pattern = new RegExp("IMPORTANT", "GI");',
    'export const wrappedText = wrapUntrustedBlock("note", "IMPORTANT");',
    'export const dashedContract = "- path: MUST BE RELATIVE!";',
    'export const quotedContract = "`path`: MUST BE RELATIVE!";',
    'export const joinedWords = "Hello!World";',
    'export const parenthesizedBang = "(Read now!)";',
    "",
  ].join("\n"),
  "src/prompts/ask/context.ts": [
    'export { x } from "./SHOUT.ts";',
    'import { x as importedAlias } from "./SHOUT.ts";',
    "export { importedAlias as importedPrompt };",
    "",
  ].join("\n"),
  "src/prompts/shared/safety.ts": [
    'const frozenHelper = "MUST KEEP THIS!";',
    "export const FINDING_ANTI_SUPPRESSION = frozenHelper;",
    'export function wrapUntrustedBlock() { return "NEVER CHANGE THIS!"; }',
    'export const userSupplementGuidance = "IMPORTANT!";',
    'export const active = "Read QUIETLY.";',
    'const original = "ALWAYS KEEP THIS!"; export { original as repoPolicyGuidance };',
    "",
  ].join("\n"),
  "src/agent/tools/workspaceToolset.ts": [
    'const prose = "Read CAREFULLY.";',
    "export const tool = { description: prose };",
    "export const other = { description: `Read ${runtime} LOUDLY!` };",
    'export const schema = v.description("You MUST read this.");',
    'export const allowed = { description: "Read the PR head." };',
    'export const param = v.description("path: MUST BE RELATIVE!");',
    'export const result = { error: "IMPORTANT!" };',
    'export const computed = { ["description"]: "Read SLOWLY." };',
    'export const nested = { description: flag ? "Read FAST." : "Read JSON." };',
    'const paramText = "Read DEEPLY."; export const alias = v.description(paramText);',
    "",
  ].join("\n"),

  "src/agent/description/fooSchema.ts": [
    'export const tool = { description: "Read SHOUT." };',
    'export const param = v.description("Read QUIETLY.");',
    "",
  ].join("\n"),
  "src/other.ts": 'export const value = { description: "IMPORTANT!" };\n',
  "test/promptStyle.ts": 'export const value = "IMPORTANT!";\n',
};

describe("architecture rules", () => {
  let moduleParser: API | undefined;
  afterAll(() => moduleParser?.close());

  function moduleSpecifiers(fileName: string, text: string): string[] {
    moduleParser ??= new API();
    return sourceModuleSpecifiers(moduleParser, fileName, text);
  }

  function settingsBarrelViolations(fileName: string, text: string): string[] {
    const violations = moduleSpecifiers(fileName, text)
      .filter((specifier) => {
        const settings = specifier.match(/(?:^|\/)settings(?:\/(.*))?$/);
        return settings != null && settings[1] !== "index.ts";
      })
      .map((specifier) => `${fileName}: ${specifier}`);
    return violations;
  }

  function relativeImportViolations(fileName: string, text: string): string[] {
    const violations = moduleSpecifiers(fileName, text)
      .filter((specifier) => specifier.startsWith(".") && !specifier.endsWith(".ts"))
      .map((specifier) => `${fileName}: ${specifier}`);
    return violations;
  }

  it("locks prompt wording while preserving contracts, identifiers, and frozen exports", () => {
    expect(
      lintWithPlugin(PROMPT_STYLE_PROBE, {
        config: { rules: { "pr-agent/prompt-style": "error" } },
      }).lines("prompt-style"),
    ).toEqual({
      "src/prompts/ask/prompt.ts": [
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 23, 25, 26, 26, 27, 28, 30, 31, 32, 34, 35, 36, 37, 38, 39,
        40, 41, 42, 43, 45, 46, 50,
      ],
      "src/prompts/ask/context.ts": [],
      "src/prompts/shared/safety.ts": [5],
      "src/agent/tools/workspaceToolset.ts": [1, 3, 3, 4, 8, 9, 10],
      "src/agent/description/fooSchema.ts": [1, 2],
      "src/other.ts": [],
      "test/promptStyle.ts": [],
    });
    const ratchet = Object.fromEntries(
      Object.entries(PROMPT_STYLE_PROBE).filter(([file]) => !file.startsWith("src/prompts/ask/")),
    );
    expect(lintWithPlugin(ratchet).lines("prompt-style")).toEqual({
      "src/prompts/shared/safety.ts": [5],
      "src/agent/tools/workspaceToolset.ts": [1, 3, 3, 4, 8, 9, 10],
      "src/agent/description/fooSchema.ts": [1, 2],
      "src/other.ts": [],
      "test/promptStyle.ts": [],
    });
    expect(
      repoPluginRules()
        .overrides?.filter((override) => override.rules["pr-agent/prompt-style"] === "error")
        .map((override) => override.files),
    ).toEqual([["src/**"]]);
  });

  it("keeps prompt modules at flat src/prompts/<file>.ts", () => {
    expect(lintWithPlugin(PROMPT_LAYOUT_PROBE).lines("prompt-layout")).toEqual({
      "src/prompts/policy/prompt.ts": [1],
      "src/prompts/ask/rules.ts": [1],
      "src/prompts/ask/prompt.tsx": [1],
      "src/prompts/ask/extra/prompt.ts": [1],
      "src/prompts/index.ts": [1],
      "src/prompts/featurePrompts.ts": [],
      "src/prompts/orchestratorPrompt.ts": [],
      "src/prompts/specialistPrompts.ts": [],
      "src/prompts/shared.ts": [],
      "src/agent/rules.ts": [],
    });
  });

  it("limits import edges into, inside, and out of src/prompts/", () => {
    expect(lintWithPlugin(PROMPT_IMPORTS_PROBE).lines("prompt-imports")).toEqual({
      "src/review/sectionImports.ts": [1, 2, 3, 4],
      "src/agent/entryImports.ts": [],
      "src/review/repairImports.ts": [],
      "src/prompts/featurePrompts.ts": [1, 2],
      "src/prompts/shared.ts": [1, 2],
      "test/promptImports.ts": [],
    });
  });

  it("reports prompt rules only when the config enables them", () => {
    const run = lintWithPlugin(
      { ...PROMPT_LAYOUT_PROBE, ...PROMPT_IMPORTS_PROBE, ...PROMPT_SINKS_PROBE },
      { config: { rules: { "pr-agent/prompt-imports": "error" } } },
    );
    expect(Object.values(run.lines("prompt-layout")).flat()).toEqual([]);
    expect(Object.values(run.lines("prompt-sinks")).flat()).toEqual([]);
    expect(run.lines("prompt-imports")["src/prompts/shared.ts"]).toEqual([1, 2]);
  });

  it("locks prompt arguments without treating runtime options or other sends as prompts", () => {
    expect(lintWithPlugin(PROMPT_SINKS_PROBE).lines("prompt-sinks")).toEqual({
      "src/agent/sinks.ts": [
        4, 5, 6, 7, 8, 9, 12, 14, 19, 21, 23, 27, 28, 29, 31, 33, 35, 39, 41, 42, 44, 46, 47, 48,
        50, 51, 52, 54, 55,
      ],
      "src/agent/specs.ts": [3, 4, 5, 6, 8, 9, 15, 16, 18, 19, 20, 21, 23, 28],
      "src/agent/compaction.ts": [3, 4, 5],
      "src/agent/stores.ts": [2, 3, 4, 7, 9, 12, 13, 15, 16],
      "src/prompts/ask/prompt.ts": [],
      "test/promptSinks.ts": [],
      "scripts/promptSinks.ts": [],
    });
  });

  it("reports every comment except the two machine directives", () => {
    const { lines } = lintComments(
      { "probe.ts": COMMENT_PROBE, "view.tsx": JSX_PROBE, "asi.mjs": ASI_PROBE },
      false,
    );
    expect(lines).toEqual({
      "probe.ts": [1, 2, 3, 4, 5, 6, 7, 8],
      "view.tsx": [1],
      "asi.mjs": [2],
    });
  });

  it("removes comments without changing behaviour or the machine directives", async () => {
    const { fixed } = lintComments(
      { "probe.ts": COMMENT_PROBE, "view.tsx": JSX_PROBE, "asi.mjs": ASI_PROBE },
      true,
    );
    expect(lintComments(fixed, false).lines).toEqual({
      "probe.ts": [],
      "view.tsx": [],
      "asi.mjs": [],
    });
    expect(fixed["probe.ts"]).not.toMatch(/\/\/ (line|trailing|eslint|@ts)|\/\*\*? (block|jsdoc)/);
    expect(fixed["probe.ts"]).toContain(VALID_SUPPRESSION);
    expect(fixed["probe.ts"]).toContain('/// <reference types="node" />');
    expect(fixed["probe.ts"]).toContain("https://example.com/* not a comment */");
    expect(fixed["view.tsx"]).toBe("export const view = <div></div>;\n");
    const dir = mkdtempSync(join(tmpdir(), "no-comments-asi-"));
    try {
      const file = join(dir, "asi.mjs");
      writeFileSync(file, fixed["asi.mjs"] ?? "");
      const loaded: { f: () => unknown } = await import(pathToFileURL(file).href);
      expect(loaded.f()).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps code rows inside their allowlists and catches each snippet", () => {
    const rows = loadCodeRows();
    expect(rows.length).toBeGreaterThan(0);
    const violations = codeRowViolations(rows);
    expect(violations).toEqual([]);
    for (const row of rows) {
      expect(row.mustCatch.length).toBeGreaterThan(0);
      for (const snippet of row.mustCatch) {
        expect([row.id, sourceMatchesCodeRow(row, "src/banned/probe.ts", snippet)]).toEqual([
          row.id,
          true,
        ]);
      }
    }
  });

  it("sees every legacy module hit the regex walker saw", () => {
    const rows = loadCodeRows();
    const byId = new Map(rows.map((row) => [row.id, row]));
    const checks: Array<{ id: string; hit: (text: string) => boolean }> = [
      { id: "octokit", hit: legacyOctokit },
      { id: "pi-sdk", hit: legacyPi },
      { id: "pg", hit: (text) => legacyValueImport(text, "pg") },
      { id: "pg-boss", hit: (text) => legacyValueImport(text, "pg-boss") },
    ];
    const missed: string[] = [];
    for (const file of walkTsFiles(SRC_ROOT)) {
      const rel = relative(process.cwd(), file);
      const text = readFileSync(file, "utf8");
      for (const check of checks) {
        const row = byId.get(check.id);
        if (row == null || isCodeRowAllowed(rel, row.allow)) continue;
        if (check.hit(text) && !sourceMatchesCodeRow(row, file, text))
          missed.push(`${check.id}: ${rel}`);
      }
    }
    expect(missed).toEqual([]);
  });

  it("keeps review summary progress writes inside the single-writer seam", () => {
    const violations = SOURCE_RULES.flatMap(checkSourceRule);
    expect(violations).toEqual([]);
  });

  it("keeps every code guard allowlist entry existing and live", () => {
    const rows = loadCodeRows();
    const files = walkTsFiles(SRC_ROOT).map((file) => ({
      file,
      rel: relative(process.cwd(), file).replace(/\\/g, "/"),
      text: readFileSync(file, "utf8"),
    }));
    const dead: string[] = [];
    for (const row of rows) {
      for (const entry of row.allow) {
        const clean = entry.replace(/\/$/, "");
        if (!existsSync(join(process.cwd(), clean))) {
          dead.push(`${row.id}: missing path ${entry}`);
          continue;
        }
        const matched = files.some(
          ({ file, rel, text }) =>
            isCodeRowAllowed(rel, [entry]) && sourceMatchesCodeRow(row, file, text),
        );
        if (!matched) {
          dead.push(`${row.id}: unused allowlist entry ${entry}`);
        }
      }
    }
    expect(
      dead,
      "Remove deleted or unused entries from scripts/guards/*.json allowlists so retired exceptions stay closed",
    ).toEqual([]);
  });

  it("flags multi-line exported token parameters", () => {
    const fixture = `
export function buildThing(
  owner: string,
  token: string,
): void {}
`;
    const signatures = exportedSignatureTexts(fixture);
    expect(signatures).toHaveLength(1);
    expect(forbiddenExportedParam(signatures[0] ?? "")).toBe("token: string");
  });

  it("does not export installation-token parameters outside src/github/", () => {
    const violations: Array<{ file: string; line: string; reason: string }> = [];
    for (const file of walkTsFiles(SRC_ROOT)) {
      const rel = relative(process.cwd(), file);
      if (rel.startsWith("src/github/") || rel.startsWith("src/prWorkspace/")) continue;
      const text = readFileSync(file, "utf8");
      for (const signature of exportedSignatureTexts(text)) {
        const reason = forbiddenExportedParam(signature);
        if (reason != null) violations.push({ file: rel, line: signature, reason });
      }
    }
    expect(violations).toEqual([]);
  });

  it("does not let a type-only import hide the next value import", () => {
    const rows = loadCodeRows();
    const pg = rows.find((row) => row.id === "pg");
    expect(pg).toBeDefined();
    const text = 'import type { X } from "pg"\nimport { Pool } from "pg";';
    expect(sourceMatchesCodeRow(pg!, "src/banned/probe.ts", text)).toBe(true);
  });

  it("sees guards inside template interpolation", () => {
    const rows = loadCodeRows();
    const env = rows.find((row) => row.id === "process-env");
    expect(env).toBeDefined();
    expect(
      sourceMatchesCodeRow(env!, "src/banned/probe.ts", "const x = `a ${process.env.FOO}`;"),
    ).toBe(true);
  });

  it("matches status assignment only in the SET clause", () => {
    const rows = loadCodeRows();
    const sql = rows.find((row) => row.id === "sql-status");
    expect(sql).toBeDefined();
    const hit = "const q = `UPDATE agent_work_items SET\n  status = 'failed' WHERE id = $1`;";
    const miss =
      "const q = `UPDATE agent_work_items SET updated_at = now() WHERE status = 'failed'`;";
    expect(sourceMatchesCodeRow(sql!, "src/banned/probe.ts", hit)).toBe(true);
    expect(sourceMatchesCodeRow(sql!, "src/banned/probe.ts", miss)).toBe(false);
  });

  it("treats a trailing slash as a directory prefix", () => {
    expect(isCodeRowAllowed("src/github/foo.ts", ["src/github/"])).toBe(true);
    expect(isCodeRowAllowed("src/github-extra/foo.ts", ["src/github/"])).toBe(false);
    expect(isCodeRowAllowed("src/index.ts", ["src/index.ts"])).toBe(true);
    expect(isCodeRowAllowed("src/index.ts.bak", ["src/index.ts"])).toBe(false);
  });

  it("imports shared settings through the settings barrel outside src/settings/", () => {
    const violations: string[] = [];
    for (const file of walkTsFiles(SRC_ROOT)) {
      const rel = relative(process.cwd(), file).replace(/\\/g, "/");
      if (rel.startsWith("src/settings/")) continue;
      violations.push(...settingsBarrelViolations(rel, readFileSync(file, "utf8")));
    }
    expect(
      violations,
      "Shared settings are imported through src/settings/index.ts (the barrel), not another settings module; export it from the barrel and import it there",
    ).toEqual([]);
  });

  it("flags direct settings imports through every module form", () => {
    const fixtures = [
      ["const config = require('../settings/config.ts');", "../settings/config.ts"],
      ["const slice = await import('../settings/slices/a.ts');", "../settings/slices/a.ts"],
      ["export * from '../settings/envKeys.ts';", "../settings/envKeys.ts"],
      ["import '../settings/defaults.ts';", "../settings/defaults.ts"],
      [
        "import { REVIEW_QUEUE } from '../settings/queueConstants.ts';",
        "../settings/queueConstants.ts",
      ],
    ] as const;
    for (const [fixture, specifier] of fixtures) {
      expect(settingsBarrelViolations("src/banned/probe.ts", fixture)).toEqual([
        `src/banned/probe.ts: ${specifier}`,
      ]);
    }
    expect(
      settingsBarrelViolations(
        "src/banned/probe.ts",
        "import type { Config } from '../settings/index.ts';",
      ),
    ).toEqual([]);
  });

  it("allows index.ts only as the app entry and the two barrels", () => {
    const allowed = new Set(["src/index.ts", "src/settings/index.ts", "src/analytics/index.ts"]);
    const barrels = walkTsFiles(SRC_ROOT)
      .map((file) => relative(process.cwd(), file).replace(/\\/g, "/"))
      .filter((rel) => rel.endsWith("/index.ts") && !allowed.has(rel));
    expect(
      barrels,
      "Only src/settings/index.ts and src/analytics/index.ts are barrels, and src/index.ts is the app entry; import the concrete module instead of adding another index.ts",
    ).toEqual([]);
  });

  it("keeps relative imports ending in .ts", () => {
    const violations: string[] = [];
    for (const file of [...walkTsFiles(SRC_ROOT), ...walkTsFiles(join(process.cwd(), "test"))]) {
      const rel = relative(process.cwd(), file);
      violations.push(...relativeImportViolations(rel, readFileSync(file, "utf8")));
    }
    expect(
      violations,
      "Relative imports must name a real .ts file; change each extensionless or .js specifier to end in .ts",
    ).toEqual([]);
  });

  it("keeps tsconfig files free of path aliases", () => {
    const configs = ["tsconfig.json", "tsconfig.base.json", "tsconfig.build.json"];
    const offending: string[] = [];
    for (const rel of configs) {
      const parsed = JSON.parse(readFileSync(join(process.cwd(), rel), "utf8")) as {
        compilerOptions?: { paths?: unknown };
      };
      if (parsed.compilerOptions?.paths != null) offending.push(rel);
    }
    expect(
      offending,
      "Do not add compilerOptions.paths aliases; import concrete relative .ts modules instead",
    ).toEqual([]);
  });

  it("checks relative import syntax instead of quoted fixture text", () => {
    expect(
      relativeImportViolations(
        "test/probe.ts",
        `const fixture = 'import { x } from "./module.js"';`,
      ),
    ).toEqual([]);
    for (const fixture of [
      "import { x } from './module.js';",
      "import './module.js';",
      "const module = await import('./module.js');",
      "const module = require('./module.js');",
      "export * from './module.js';",
    ]) {
      expect(relativeImportViolations("test/probe.ts", fixture)).toEqual([
        "test/probe.ts: ./module.js",
      ]);
    }
  });

  it("ignores type-only pg imports and comment-only seam names", () => {
    const rows = loadCodeRows();
    const pg = rows.find((row) => row.id === "pg");
    const octokit = rows.find((row) => row.id === "octokit");
    const ident = rows.find((row) => row.id === "installation-octokit");
    expect(pg).toBeDefined();
    expect(octokit).toBeDefined();
    expect(ident).toBeDefined();
    expect(
      sourceMatchesCodeRow(pg!, "src/banned/probe.ts", `import type { Pool } from "pg";`),
    ).toBe(false);
    const commented = `
// installationOctokit is only used under src/github/
const label = "installationOctokit";
import { foo } from "../agent/foo.ts";
`;
    expect(sourceMatchesCodeRow(ident!, "src/banned/probe.ts", commented)).toBe(false);
    expect(
      sourceMatchesCodeRow(
        octokit!,
        "src/banned/probe.ts",
        `// import { Octokit } from "@octokit/rest";`,
      ),
    ).toBe(false);
  });

  it("keeps webhook server free of worker executors and orchestrator", () => {
    const graph = runtimeImportGraph("src/server.ts");
    expect(graph.size).toBeLessThan(120);
    expect(graph.has("src/agentWork/runtime.ts")).toBe(true);
    expect(graph.has("src/agentWork/intake/delivery.ts")).toBe(true);
    expect(graph.has("src/webhook/intakeCommand.ts")).toBe(true);
    expect(graph.has("src/agentWork/worker.ts")).toBe(false);
    expect(graph.has("src/agentWork/executors/reviewExecutor.ts")).toBe(false);
    expect(graph.has("src/review/orchestrator/orchestratorRun.ts")).toBe(false);
    expect(graph.has("src/agent/runtime/piSession.ts")).toBe(false);
    expect(runtimeImportGraph("src/server.ts", { staticOnly: true })).not.toContain(
      "src/agent/runtime/modelsCatalog.ts",
    );
  });

  it("keeps worker cold boot free of static piSession and modelsCatalog imports", () => {
    const workerStatic = runtimeImportGraph("src/worker.ts", { staticOnly: true });
    expect(workerStatic.has("src/agent/runtime/piSession.ts")).toBe(false);
    expect(workerStatic.has("src/agent/runtime/modelsCatalog.ts")).toBe(false);
  });
});

describe("migration SQL parser and authoring policy", () => {
  it("accepts ordinary transactional migrations and unconditional same-file table indexes", async () => {
    const { parseMigrationSql } = await import("../src/db/migrationSql.ts");
    const plain = parseMigrationSql(
      "049_plain.sql",
      `CREATE TABLE example_records (
  id bigint PRIMARY KEY,
  created_at timestamptz NOT NULL
);

CREATE INDEX example_records_created_at_idx
  ON example_records (created_at);
`,
    );
    expect(plain.ok).toBe(true);
    if (!plain.ok || plain.migration.mode !== "transactional") return;
    expect(plain.migration.statementCount).toBe(2);

    const quoted = parseMigrationSql(
      "050_quoted.sql",
      `CREATE TABLE "AppSchema"."MixedRecords" (id bigint PRIMARY KEY);
CREATE INDEX mixed_idx ON "AppSchema"."MixedRecords" (id);`,
    );
    expect(quoted.ok).toBe(true);
  });

  it("rejects ordinary indexes on existing, conditional, mismatched-case, or later-created tables", async () => {
    const { parseMigrationSql } = await import("../src/db/migrationSql.ts");

    const existing = parseMigrationSql(
      "049_existing.sql",
      "CREATE INDEX existing_idx ON agent_work_items (status);",
    );
    expect(existing.ok).toBe(false);
    if (!existing.ok) {
      expect(existing.diagnostics[0]?.kind).toBe("migration_statement_disallowed");
      expect(existing.diagnostics[0]?.line).toBe(1);
    }

    const conditional = parseMigrationSql(
      "049_conditional.sql",
      `CREATE TABLE IF NOT EXISTS example_records (id bigint PRIMARY KEY);
CREATE INDEX example_idx ON example_records (id);`,
    );
    expect(conditional.ok).toBe(false);

    const wrongOrder = parseMigrationSql(
      "049_order.sql",
      `CREATE INDEX example_idx ON example_records (id);
CREATE TABLE example_records (id bigint PRIMARY KEY);`,
    );
    expect(wrongOrder.ok).toBe(false);

    const wrongCase = parseMigrationSql(
      "049_case.sql",
      `CREATE TABLE "MixedRecords" (id bigint PRIMARY KEY);
CREATE INDEX example_idx ON mixedrecords (id);`,
    );
    expect(wrongCase.ok).toBe(false);

    const wrongSchema = parseMigrationSql(
      "049_schema.sql",
      `CREATE TABLE app.example_records (id bigint PRIMARY KEY);
CREATE INDEX example_idx ON other.example_records (id);`,
    );
    expect(wrongSchema.ok).toBe(false);

    const dropInTx = parseMigrationSql("049_drop.sql", "DROP INDEX IF EXISTS old_idx;");
    expect(dropInTx.ok).toBe(false);

    const concurrentInTx = parseMigrationSql(
      "049_concurrent_no_directive.sql",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON example_records (id);",
    );
    expect(concurrentInTx.ok).toBe(false);

    const txControl = parseMigrationSql(
      "049_tx_control.sql",
      "BEGIN; CREATE TABLE t (id int); COMMIT;",
    );
    expect(txControl.ok).toBe(false);

    const procedural = parseMigrationSql(
      "049_procedural.sql",
      `DO $$
BEGIN
  EXECUTE 'CREATE INDEX sneaky_idx ON agent_work_items (status)';
END $$;`,
    );
    expect(procedural.ok).toBe(false);

    for (const [label, sql] of [
      ["reindex", "REINDEX TABLE agent_work_items;"],
      ["cluster", "CLUSTER agent_work_items USING agent_work_items_pkey;"],
      [
        "alter-add-unique",
        "ALTER TABLE agent_work_items ADD CONSTRAINT agent_work_items_u UNIQUE (id);",
      ],
      ["alter-add-pk", "ALTER TABLE agent_work_items ADD PRIMARY KEY (id);"],
      ["alter-add-exclude", "ALTER TABLE agent_work_items ADD EXCLUDE USING gist (id WITH =);"],
      ["alter-add-col-unique", "ALTER TABLE agent_work_items ADD COLUMN slug text UNIQUE;"],
      [
        "set-search-path",
        "SET search_path = custom, public;\nCREATE TABLE t (id int);\nCREATE INDEX idx ON t (id);",
      ],
      ["set-config-search-path", "SELECT set_config('search_path', 'custom', true);"],
      ["procedural-reindex", "DO $$ BEGIN EXECUTE 'REINDEX TABLE agent_work_items'; END $$;"],
    ] as const) {
      const res = parseMigrationSql(`049_${label}.sql`, sql);
      expect({ label, ok: res.ok }).toEqual({ label, ok: false });
    }

    for (const [label, sql] of [
      [
        "alter-using-index",
        "ALTER TABLE agent_work_items ADD CONSTRAINT agent_work_items_u UNIQUE USING INDEX existing_u_idx;",
      ],
      [
        "alter-fresh-table-unique",
        "CREATE TABLE fresh_items (id int);\nALTER TABLE fresh_items ADD CONSTRAINT fresh_items_u UNIQUE (id);",
      ],
      [
        "alter-check",
        "ALTER TABLE agent_work_items ADD CONSTRAINT agent_work_items_chk CHECK (id > 0);",
      ],
      [
        "prose-block-comment",
        "/* Notes for this migration: backfill rows */\nALTER TABLE agent_work_items ADD COLUMN note text;",
      ],
    ] as const) {
      const res = parseMigrationSql(`049_${label}.sql`, sql);
      expect({ label, ok: res.ok }).toEqual({ label, ok: true });
    }

    for (const [label, sql] of [
      [
        "strict-validated-check",
        "ALTER TABLE agent_work_items ADD CONSTRAINT agent_work_items_chk CHECK (id IS NOT NULL);",
      ],
      [
        "strict-validated-fk",
        "ALTER TABLE publish_records ADD CONSTRAINT pr_fk FOREIGN KEY (work_item_id) REFERENCES agent_work_items(id);",
      ],
      [
        "strict-not-valid-and-validate-same-file",
        "ALTER TABLE agent_work_items ADD CONSTRAINT c1 CHECK (attempt_count >= 0) NOT VALID;\nALTER TABLE agent_work_items VALIDATE CONSTRAINT c1;",
      ],
      [
        "strict-alter-then-update",
        "ALTER TABLE agent_work_items ADD COLUMN x text;\nUPDATE agent_work_items SET x = 'a';",
      ],
      ["strict-lock-table", "LOCK TABLE agent_work_items IN ACCESS EXCLUSIVE MODE;"],
      ["strict-alter-system", "ALTER SYSTEM SET work_mem = '64MB';"],
    ] as const) {
      const res = parseMigrationSql(`056_${label}.sql`, sql);
      expect({ label, ok: res.ok }).toEqual({ label, ok: false });
    }

    for (const [label, sql] of [
      [
        "strict-not-valid-check",
        "ALTER TABLE agent_work_items ADD CONSTRAINT c1 CHECK (attempt_count >= 0) NOT VALID;",
      ],
      ["strict-validate-only", "ALTER TABLE agent_work_items VALIDATE CONSTRAINT c1;"],
      [
        "strict-fresh-table-check",
        "CREATE TABLE fresh_items (id int);\nALTER TABLE fresh_items ADD CONSTRAINT c1 CHECK (id > 0);",
      ],
    ] as const) {
      const res = parseMigrationSql(`056_${label}.sql`, sql);
      expect({ label, ok: res.ok }).toEqual({ label, ok: true });
    }
  });

  it("validates exact directive placement, LF/CRLF, UTF-8 BOM, and empty files", async () => {
    const { parseMigrationSql } = await import("../src/db/migrationSql.ts");

    const lf = parseMigrationSql(
      "049_lf.sql",
      "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx_a ON public.items (created_at DESC NULLS LAST) WHERE deleted_at IS NULL;\n",
    );
    expect(lf.ok).toBe(true);
    if (lf.ok && lf.migration.mode === "no-transaction") {
      expect(lf.migration.statements).toHaveLength(1);
      expect(lf.migration.statements[0]).toMatchObject({
        kind: "create_index",
        unique: false,
        indexName: "idx_a",
        tableSchema: "public",
        tableName: "items",
        method: "btree",
        columns: [{ column: "created_at", direction: "desc", nulls: "last" }],
        predicate: { kind: "null_test", column: "deleted_at", operator: "is_null" },
      });
    }

    const crlf = parseMigrationSql(
      "049_crlf.sql",
      "-- migration: no-transaction\r\nCREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_u ON items (a, b DESC) WHERE a IS NOT NULL AND b IS NULL;\r\n",
    );
    expect(crlf.ok).toBe(true);
    if (crlf.ok && crlf.migration.mode === "no-transaction") {
      expect(crlf.migration.statements[0]).toMatchObject({
        kind: "create_index",
        unique: true,
        columns: [
          { column: "a", direction: "asc", nulls: "last" },
          { column: "b", direction: "desc", nulls: "first" },
        ],
        predicate: {
          kind: "and",
          clauses: [
            { kind: "null_test", column: "a", operator: "is_not_null" },
            { kind: "null_test", column: "b", operator: "is_null" },
          ],
        },
      });
    }

    const bom = parseMigrationSql(
      "049_bom.sql",
      "\uFEFF-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx_a ON items (a);\n",
    );
    expect(bom.ok).toBe(false);
    if (!bom.ok) expect(bom.diagnostics[0]?.kind).toBe("invalid_migration_directive");

    for (const [name, sql] of [
      ["unknown", "-- migration: unknown-mode\nCREATE TABLE t (id int);"],
      [
        "leading-space",
        " -- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON t (id);",
      ],
      [
        "trailing-text",
        "-- migration: no-transaction extra\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON t (id);",
      ],
      [
        "line-two",
        "\n-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON t (id);",
      ],
      [
        "duplicate",
        "-- migration: no-transaction\n-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON t (id);",
      ],
      [
        "block-comment",
        "/* migration: no-transaction */\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON t (id);",
      ],
    ] as const) {
      const res = parseMigrationSql(`049_${name}.sql`, sql);
      expect({ name, ok: res.ok }).toEqual({ name, ok: false });
      if (!res.ok) {
        expect({ name, kind: res.diagnostics[0]?.kind }).toEqual({
          name,
          kind: "invalid_migration_directive",
        });
      }
    }

    expect(parseMigrationSql("049_empty.sql", "   \n-- comment only\n").ok).toBe(false);
    expect(
      parseMigrationSql("049_empty_notx.sql", "-- migration: no-transaction\n-- only comment\n").ok,
    ).toBe(false);
  });

  it("handles SQL lexical boundaries and rejects unterminated constructs", async () => {
    const { parseMigrationSql, tokenizeSql } = await import("../src/db/migrationSql.ts");

    const lexComplex = parseMigrationSql(
      "049_lex.sql",
      `CREATE TABLE "semi;table" (
  id bigint PRIMARY KEY,
  note text DEFAULT 'a; ''b''; -- not a comment'
);
/* outer /* nested ; comment */ still comment ; */
INSERT INTO "semi;table" (id, note) VALUES (1, E'esc\\';still string'), (2, $tag$body; -- migration: no-transaction $tag$);
CREATE INDEX "semi;idx" ON "semi;table" (id);`,
    );
    expect(lexComplex.ok).toBe(true);
    if (lexComplex.ok && lexComplex.migration.mode === "transactional") {
      expect(lexComplex.migration.statementCount).toBe(3);
    }

    expect(tokenizeSql("/* outer /* inner */").ok).toBe(false);
    expect(tokenizeSql("SELECT 'unterminated").ok).toBe(false);
    expect(tokenizeSql("SELECT E'unterminated\\'").ok).toBe(false);
    expect(tokenizeSql('SELECT "unterminated').ok).toBe(false);
    expect(tokenizeSql('SELECT ""').ok).toBe(false);
    expect(tokenizeSql("SELECT $tag$unterminated").ok).toBe(false);
  });

  it("rejects unsupported concurrent syntax, duplicates, conflicts, and partial files", async () => {
    const { parseMigrationSql } = await import("../src/db/migrationSql.ts");

    const invalidCases: Array<[string, string]> = [
      [
        "missing-concurrently",
        "-- migration: no-transaction\nCREATE INDEX IF NOT EXISTS idx ON t (a);",
      ],
      [
        "missing-if-not-exists",
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY idx ON t (a);",
      ],
      [
        "unnamed",
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS ON t (a);",
      ],
      [
        "schema-on-index",
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS public.idx ON public.t (a);",
      ],
      [
        "on-only",
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON ONLY public.t (a);",
      ],
      [
        "expression",
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON t ((lower(a)));",
      ],
      [
        "func-key",
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON t (lower(a));",
      ],
      [
        "opclass",
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON t (a text_pattern_ops);",
      ],
      [
        "gin",
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON t USING gin (a);",
      ],
      [
        "include",
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON t (a) INCLUDE (b);",
      ],
      [
        "with-opt",
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON t (a) WITH (fillfactor = 80);",
      ],
      [
        "nulls-not-distinct",
        "-- migration: no-transaction\nCREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx ON t (a) NULLS NOT DISTINCT;",
      ],
      [
        "where-eq",
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON t (a) WHERE status = 'open';",
      ],
      [
        "where-or",
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON t (a) WHERE a IS NOT NULL OR b IS NULL;",
      ],
      ["drop-no-concurrently", "-- migration: no-transaction\nDROP INDEX IF EXISTS idx;"],
      ["drop-no-if-exists", "-- migration: no-transaction\nDROP INDEX CONCURRENTLY idx;"],
      ["drop-multi", "-- migration: no-transaction\nDROP INDEX CONCURRENTLY IF EXISTS idx1, idx2;"],
      [
        "drop-cascade",
        "-- migration: no-transaction\nDROP INDEX CONCURRENTLY IF EXISTS idx CASCADE;",
      ],
      ["session-set", "-- migration: no-transaction\nSET statement_timeout = 0;"],
      [
        "tx-begin",
        "-- migration: no-transaction\nBEGIN;\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON t (a);",
      ],
      ["alter-table", "-- migration: no-transaction\nALTER TABLE t ADD COLUMN x int;"],
      [
        "duplicate-create",
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON t (a);\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON t (b);",
      ],
      [
        "drop-and-recreate",
        "-- migration: no-transaction\nDROP INDEX CONCURRENTLY IF EXISTS public.idx;\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON public.t (a);",
      ],
      [
        "valid-then-invalid",
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx_ok ON t (a);\nALTER TABLE t ADD COLUMN bad int;",
      ],
      [
        "unterminated-col-comma-eof",
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON items (a,",
      ],
      [
        "unterminated-col-eof",
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON items (a",
      ],
      [
        "unterminated-col-empty-eof",
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON items (",
      ],
    ];

    for (const [label, sql] of invalidCases) {
      const res = parseMigrationSql(`049_${label}.sql`, sql);
      expect({ label, ok: res.ok }).toEqual({ label, ok: false });
    }

    const validDrop = parseMigrationSql(
      "049_drop_ok.sql",
      "-- migration: no-transaction\nDROP INDEX CONCURRENTLY IF EXISTS public.old_idx;\n",
    );
    expect(validDrop.ok).toBe(true);
    if (validDrop.ok && validDrop.migration.mode === "no-transaction") {
      expect(validDrop.migration.statements).toEqual([
        expect.objectContaining({
          kind: "drop_index",
          indexSchema: "public",
          indexName: "old_idx",
        }),
      ]);
    }
  });
});

describe("concurrent index domain guards and migration generator", () => {
  const domainGuardsUrl = pathToFileURL(
    join(process.cwd(), "scripts", "check-domain-guards.mjs"),
  ).href;
  const genMigrationUrl = pathToFileURL(join(process.cwd(), "scripts", "gen-migration.mjs")).href;

  it("enforces released migration immutability, numbering, and 049+ authoring policy on planted fixtures", async () => {
    const { checkMigrationsGuard } = (await import(domainGuardsUrl)) as {
      checkMigrationsGuard: (opts?: { migrationsDir?: string; baselinePath?: string }) => string[];
    };
    expect(checkMigrationsGuard()).toEqual([]);

    const tmp = mkdtempSync(join(tmpdir(), "mig-guard-"));
    try {
      const migDir = join(tmp, "migrations");
      mkdirSync(migDir, { recursive: true });
      const realMigDir = join(process.cwd(), "migrations");
      const baselinePath = join(process.cwd(), "scripts", "baselines", "released-migrations.json");
      const baselineFiles = Object.keys(
        JSON.parse(readFileSync(baselinePath, "utf8")) as Record<string, string>,
      ).toSorted((a, b) => a.localeCompare(b));
      for (const file of baselineFiles) {
        writeFileSync(join(migDir, file), readFileSync(join(realMigDir, file)));
      }

      expect(checkMigrationsGuard({ migrationsDir: migDir, baselinePath })).toEqual([]);

      writeFileSync(
        join(migDir, "052_good_concurrent.sql"),
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS good_idx ON public.agent_work_items (status);\n",
      );
      expect(checkMigrationsGuard({ migrationsDir: migDir, baselinePath })).toEqual([]);

      writeFileSync(
        join(migDir, "052_good_concurrent.sql"),
        "CREATE INDEX bad_blocking_idx ON public.agent_work_items (status);\n",
      );
      expect(checkMigrationsGuard({ migrationsDir: migDir, baselinePath })).toEqual([
        expect.stringContaining("052_good_concurrent.sql"),
      ]);

      writeFileSync(
        join(migDir, "052_good_concurrent.sql"),
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS good_idx_a ON public.agent_work_items (status);\n",
      );
      writeFileSync(
        join(migDir, "052_second_concurrent.sql"),
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS good_idx_b ON public.agent_work_items (status);\n",
      );
      expect(
        checkMigrationsGuard({ migrationsDir: migDir, baselinePath }).some((m: string) =>
          m.includes("duplicate migration numbers: 52"),
        ),
      ).toBe(true);
      rmSync(join(migDir, "052_good_concurrent.sql"));
      rmSync(join(migDir, "052_second_concurrent.sql"));

      writeFileSync(
        join(migDir, "052_Bad.sql"),
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS bad_name_idx ON public.agent_work_items (status);\n",
      );
      expect(
        checkMigrationsGuard({ migrationsDir: migDir, baselinePath }).some((m: string) =>
          m.includes("invalid migration filename: 052_Bad.sql"),
        ),
      ).toBe(true);
      rmSync(join(migDir, "052_Bad.sql"));

      const orig001 = readFileSync(join(migDir, "001_agent_work.sql"));
      writeFileSync(join(migDir, "001_agent_work.sql"), Buffer.concat([orig001, Buffer.from(" ")]));
      expect(checkMigrationsGuard({ migrationsDir: migDir, baselinePath })).toEqual([
        expect.stringContaining("released migration modified (immutable): 001_agent_work.sql"),
      ]);
      writeFileSync(join(migDir, "001_agent_work.sql"), orig001);

      const lastHistorical = baselineFiles.at(-1);
      if (lastHistorical === undefined) throw new Error("expected historical migrations");
      const origLast = readFileSync(join(migDir, lastHistorical));
      rmSync(join(migDir, lastHistorical));
      writeFileSync(join(migDir, "051_renamed.sql"), origLast);
      const renamedFailures = checkMigrationsGuard({ migrationsDir: migDir, baselinePath });
      expect(
        renamedFailures.some((m: string) =>
          m.includes(`released migration missing or renamed: ${lastHistorical}`),
        ),
      ).toBe(true);
      expect(
        renamedFailures.some((m: string) =>
          m.includes("unexpected historical migration outside baseline: 051_renamed.sql"),
        ),
      ).toBe(true);
      rmSync(join(migDir, "051_renamed.sql"));

      writeFileSync(
        join(migDir, "052_after_gap.sql"),
        "-- migration: no-transaction\nCREATE INDEX CONCURRENTLY IF NOT EXISTS gap_idx ON public.agent_work_items (status);\n",
      );
      expect(
        checkMigrationsGuard({ migrationsDir: migDir, baselinePath }).some((m: string) =>
          m.includes("migration numbering gap: expected 051"),
        ),
      ).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("catches planted blocking index DDL in TypeScript source while allowing only the exact pg-boss ON ONLY statement", async () => {
    const { checkSourceIndexDdlGuard } = (await import(domainGuardsUrl)) as {
      checkSourceIndexDdlGuard: (opts?: {
        rootDir?: string;
        srcDir?: string;
        tsconfigPath?: string;
      }) => string[];
    };
    expect(checkSourceIndexDdlGuard()).toEqual([]);

    const tmp = mkdtempSync(join(tmpdir(), "src-ddl-guard-"));
    try {
      const srcDir = join(tmp, "src");
      mkdirSync(join(srcDir, "agentWork"), { recursive: true });
      const tsconfigPath = join(tmp, "tsconfig.json");
      writeFileSync(
        tsconfigPath,
        JSON.stringify({
          compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext" },
          include: ["src/**/*.ts"],
        }),
      );

      writeFileSync(
        join(srcDir, "agentWork", "boss.ts"),
        `export const okParent = "CREATE INDEX IF NOT EXISTS job_name_singleton_key_idx ON ONLY pgboss.job (name, singleton_key) WHERE singleton_key IS NOT NULL";
export const okConcurrent = \`CREATE INDEX CONCURRENTLY IF NOT EXISTS c_idx ON pgboss.job (name)\`;
export const okDrop = "DROP INDEX CONCURRENTLY IF EXISTS c_idx";
export const okReindex = "REINDEX TABLE CONCURRENTLY pgboss.job";
export const okReindexOpt = "REINDEX (CONCURRENTLY true) TABLE pgboss.job";
export const okReindexOptBare = "REINDEX (CONCURRENTLY) TABLE pgboss.job";
export const okApostropheProse = "it's not SQL at all";
`,
      );
      expect(checkSourceIndexDdlGuard({ rootDir: tmp, srcDir, tsconfigPath })).toEqual([]);

      writeFileSync(
        join(srcDir, "bad.ts"),
        `export const s1 = "CREATE INDEX bad_idx ON items (id)";
export const s2 = \`CREATE UNIQUE INDEX IF NOT EXISTS \${"u_idx"} ON items (id)\`;
export const s3 = "CREATE " + "INDEX concat_idx ON items (id)";
export const s4 = "DROP INDEX IF EXISTS bad_idx";
export const s5 = "REINDEX TABLE items";
export const s6 = "CREATE INDEX IF NOT EXISTS job_name_singleton_key_idx ON ONLY pgboss.job (name, singleton_key) WHERE singleton_key IS NOT NULL";
export const s7 = "CREATE /* sneak */ INDEX sneaky_idx ON items (id)";
export const s8 = "CREATE " + ("INDEX paren_idx ON items (id)");
export const s9 = "REINDEX (CONCURRENTLY false) TABLE items";
export const s10 = "REINDEX (CONCURRENTLY off) INDEX items_idx";
export const s11 = "DO $$ BEGIN EXECUTE 'CREATE INDEX sneaky_do_idx ON items (id)'; END $$;";
export const s12 = "CREATE INDEX unclosed_idx ON items (id); it's bad";
export const s13 = "CREATE TABLE t (id int); CREATE INDEX multi_idx ON t (id)";
export const s14 = "DROP INDEX old_idx";
export function runSql(pool: { query: (sql: string) => unknown }, schema: string) {
  pool.query(\`\${schema} CREATE INDEX in_call_idx ON items (id)\`);
  pool.query(\`\${schema}CREATE INDEX fused_tpl_idx ON items (id)\`);
  pool.query(schema + "CREATE INDEX fused_concat_idx ON items (id)");
}
`,
      );

      const failures = checkSourceIndexDdlGuard({ rootDir: tmp, srcDir, tsconfigPath });
      expect(failures).toHaveLength(17);
      expect(failures.every((msg: string) => msg.includes("src/bad.ts:"))).toBe(true);
      expect(
        failures.filter((msg: string) => msg.includes("blocking CREATE INDEX without CONCURRENTLY"))
          .length,
      ).toBe(12);
      expect(
        failures.filter((msg: string) => msg.includes("blocking DROP INDEX without CONCURRENTLY"))
          .length,
      ).toBe(2);
      expect(
        failures.filter((msg: string) => msg.includes("blocking REINDEX without CONCURRENTLY"))
          .length,
      ).toBe(3);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports --no-transaction in either position with strict arg validation and exclusive creation", async () => {
    const { generateMigration, parseGenMigrationArgs } = (await import(genMigrationUrl)) as {
      generateMigration: (
        argv: string[],
        opts?: { rootDir?: string; migrationsDir?: string },
      ) => { ok: boolean; fileName?: string; noTransaction?: boolean; error?: string };
      parseGenMigrationArgs: (argv: string[]) => {
        ok: boolean;
        slug?: string;
        noTransaction?: boolean;
        error?: string;
      };
    };

    expect(parseGenMigrationArgs(["add_foo"])).toEqual({
      ok: true,
      slug: "add_foo",
      noTransaction: false,
    });
    expect(parseGenMigrationArgs(["--no-transaction", "add_foo_idx"])).toEqual({
      ok: true,
      slug: "add_foo_idx",
      noTransaction: true,
    });
    expect(parseGenMigrationArgs(["add_foo_idx", "--no-transaction"])).toEqual({
      ok: true,
      slug: "add_foo_idx",
      noTransaction: true,
    });

    for (const bad of [
      [],
      ["--unknown", "add_foo"],
      ["--no-transaction", "--no-transaction", "add_foo"],
      ["--no-transaction"],
      ["add_foo", "extra"],
      ["BadSlug"],
    ]) {
      expect(parseGenMigrationArgs(bad).ok).toBe(false);
    }

    const tmp = mkdtempSync(join(tmpdir(), "gen-mig-"));
    try {
      const migDir = join(tmp, "migrations");
      mkdirSync(migDir, { recursive: true });
      writeFileSync(join(migDir, "001_init.sql"), "-- 001_init\n");

      const txRes = generateMigration(["add_table"], { rootDir: tmp, migrationsDir: migDir });
      expect(txRes).toMatchObject({
        ok: true,
        fileName: "002_add_table.sql",
        noTransaction: false,
      });
      expect(readFileSync(join(migDir, "002_add_table.sql"), "utf8")).toBe("-- 002_add_table\n");

      const noTxRes = generateMigration(["--no-transaction", "add_idx"], {
        rootDir: tmp,
        migrationsDir: migDir,
      });
      expect(noTxRes).toMatchObject({ ok: true, fileName: "003_add_idx.sql", noTransaction: true });
      const rawBytes = readFileSync(join(migDir, "003_add_idx.sql"));
      expect(rawBytes[0]).not.toBe(0xef);
      expect(rawBytes.toString("utf8")).toBe("-- migration: no-transaction\n-- 003_add_idx\n");

      const dupRes = generateMigration(["add_idx"], { rootDir: tmp, migrationsDir: migDir });
      expect(dupRes.ok).toBe(false);

      const gapDir = join(tmp, "migrations-gap");
      mkdirSync(gapDir, { recursive: true });
      writeFileSync(join(gapDir, "001_init.sql"), "-- 001_init\n");
      writeFileSync(join(gapDir, "003_gap.sql"), "-- 003_gap\n");
      const gapRes = generateMigration(["add_thing"], { rootDir: tmp, migrationsDir: gapDir });
      expect(gapRes.ok).toBe(false);
      expect(gapRes.error).toContain("Migration numbering has a gap at 002");

      const emptyDir = join(tmp, "migrations-empty");
      mkdirSync(emptyDir, { recursive: true });
      const firstRes = generateMigration(["first"], { rootDir: tmp, migrationsDir: emptyDir });
      expect(firstRes).toMatchObject({ ok: true, fileName: "001_first.sql", noTransaction: false });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("site drift domain guard", () => {
  const domainGuardsUrl = pathToFileURL(
    join(process.cwd(), "scripts", "check-domain-guards.mjs"),
  ).href;

  it("reports missing, malformed, and key-drifted generatedRegistry.json and llms.txt without throwing on load", async () => {
    const { checkSiteDrift } = (await import(domainGuardsUrl)) as {
      checkSiteDrift: (opts: {
        registryText: string | null;
        llmsText: string | null;
        expectedFeatureKeys?: readonly string[];
      }) => string[];
    };

    const realRegistry = readFileSync(
      join(process.cwd(), "site", "lib", "generatedRegistry.json"),
      "utf8",
    );
    const realLlms = readFileSync(join(process.cwd(), "site", "public", "llms.txt"), "utf8");
    expect(checkSiteDrift({ registryText: realRegistry, llmsText: realLlms })).toEqual([]);

    expect(checkSiteDrift({ registryText: null, llmsText: realLlms })).toEqual([
      "site drift: site/lib/generatedRegistry.json is missing; run npm run gen:surfaces",
    ]);

    expect(checkSiteDrift({ registryText: "<<<<<<< HEAD\n{bad", llmsText: realLlms })).toEqual([
      "site drift: site/lib/generatedRegistry.json is malformed JSON; run npm run gen:surfaces",
    ]);

    const parsed = JSON.parse(realRegistry) as {
      features: Array<{ key: string }>;
    };
    const missingFeatureRegistry = JSON.stringify({
      ...parsed,
      features: parsed.features.filter((entry) => entry.key !== "FEATURE_REVIEW"),
    });
    expect(checkSiteDrift({ registryText: missingFeatureRegistry, llmsText: realLlms })).toEqual([
      "site drift: FEATURE_REVIEW missing from site/lib/generatedRegistry.json",
    ]);

    const duplicateAndUnknown = JSON.stringify({
      ...parsed,
      features: [
        ...parsed.features,
        parsed.features[0],
        { key: "FEATURE_UNKNOWN", label: "Unknown", values: ["off"], defaultValue: "off" },
      ],
    });
    const dupFailures = checkSiteDrift({
      registryText: duplicateAndUnknown,
      llmsText: realLlms,
    });
    expect(dupFailures).toContain(
      "site drift: site/lib/generatedRegistry.json contains duplicate feature keys",
    );
    expect(dupFailures).toContain(
      "site drift: unknown feature FEATURE_UNKNOWN in site/lib/generatedRegistry.json",
    );

    expect(checkSiteDrift({ registryText: realRegistry, llmsText: null })).toEqual([
      "site drift: site/public/llms.txt is missing; run npm run gen:surfaces",
    ]);
  });
});

const DESIGN_SITE = join(process.cwd(), "site");
const DESIGN_SCRIPT = join(process.cwd(), "scripts", "check-site-design.mjs");
const DESIGN_BASELINE = join(process.cwd(), "scripts", "baselines", "site-design-baseline.json");
const DESIGN_EXCLUDED = new Set([
  "node_modules",
  "dist",
  ".ssr",
  ".tanstack",
  ".vercel",
  ".output",
]);

function designFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "site-design-check-"));
  cpSync(DESIGN_SITE, join(root, "site"), {
    recursive: true,
    filter: (source) => {
      const rel = relative(DESIGN_SITE, source);
      if (rel === "") return true;
      const top = rel.split(sep)[0] ?? "";
      return !DESIGN_EXCLUDED.has(top) && !rel.endsWith(".tsbuildinfo");
    },
  });
  mkdirSync(join(root, "scripts", "baselines"), { recursive: true });
  copyFileSync(DESIGN_BASELINE, join(root, "scripts", "baselines", "site-design-baseline.json"));
  return root;
}

function withDesignFixture<T>(run: (root: string) => T): T {
  const root = designFixture();
  try {
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runDesignCheck(root: string, extra: string[] = [], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(process.execPath, [DESIGN_SCRIPT, "--root", root, ...extra], {
    cwd: process.cwd(),
    encoding: "utf8",
    env,
  });
}

describe("site design check", () => {
  it("passes on the current tree", () => {
    withDesignFixture((root) => {
      const result = runDesignCheck(root);
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("Site design check passed.");
    });
  });

  it("flags responsive object-form StyleX values", () => {
    withDesignFixture((root) => {
      writeFileSync(
        join(root, "site", "components", "planted.tsx"),
        `import * as stylex from "@stylexjs/stylex";

export const styles = stylex.create({
  box: {
    padding: { default: "7px", "@media (width >= 40rem)": "9px" },
    fontSize: { default: "18px" },
    lineHeight: { default: "1.33" },
    boxShadow: { default: "0 0 0 1px #000" },
  },
});
`,
      );
      const result = runDesignCheck(root);
      expect(result.status).toBe(1);
      for (const rule of [
        "non-token-spacing",
        "arbitrary-type-size",
        "line-height-precision",
        "raw-box-shadow",
      ]) {
        expect(result.stdout).toContain(`FAIL ${rule}`);
      }
    });
  });

  it("flags shadow recipe reads in global CSS", () => {
    withDesignFixture((root) => {
      appendFileSync(
        join(root, "site", "app", "globals.css"),
        "\n.planted-shadow {\n  box-shadow: var(--shadow-button);\n}\n",
      );
      const result = runDesignCheck(root);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("FAIL shadow-var");
      expect(result.stdout).toContain("var(--shadow-button)");
    });
  });

  it("flags html-lang when lang=en is removed from site/lib/htmlDocument.ts", () => {
    withDesignFixture((root) => {
      const docPath = join(root, "site", "lib", "htmlDocument.ts");
      const original = readFileSync(docPath, "utf8");
      writeFileSync(docPath, original.replace('<html lang="en"', "<html"));
      const result = runDesignCheck(root);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("FAIL html-lang");
      expect(result.stdout).toContain("site/lib/htmlDocument.ts");
    });
  });

  it("refuses to bootstrap the baseline under CI", () => {
    withDesignFixture((root) => {
      const result = runDesignCheck(root, ["--bootstrap"], { ...process.env, CI: "true" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Refusing --bootstrap under CI=true");
    });
  });
});
