import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { PROMPT_ROLES } from "./lint/prompts.mjs";

const rootArgIndex = process.argv.indexOf("--root");
const ROOT =
  rootArgIndex !== -1 && process.argv[rootArgIndex + 1]
    ? path.resolve(process.argv[rootArgIndex + 1])
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const AGENTS_BUDGET = 4096;
const CLAUDE_BUDGET = 512;
const CONTEXT_BUDGET = 8192;
const AGENT_DOC_BUDGET = 8192;
const SKILL_BUDGET = 6144;
const SITE_AGENTS_BUDGET = 6144;
const ROOT_PATH_TOKENS = new Set([
  ".env.example",
  ".npmrc",
  ".oxlintrc.json",
  "AGENTS.md",
  "CLAUDE.md",
  "CONTEXT.md",
  "README.md",
  "docker-compose.dev.yml",
  "docker-compose.prod.yml",
  "docker-compose.yml",
  "package-lock.json",
  "package.json",
  "tsconfig.base.json",
  "tsconfig.build.json",
  "tsconfig.json",
]);
const MAX_REPO_POLICY_FILES = 20;
const MAX_REPO_POLICY_FILE_BYTES = 8 * 1024;
const MAX_REPO_POLICY_TOTAL_BYTES = 32 * 1024;
const MAX_REPO_POLICY_INSTRUCTION_CHARS = 1000;

const AGENT_DOC_PAGES = [
  "docs/development.md",
  "docs/ship.md",
  "docs/runtime-surfaces.md",
  "docs/local-stack.md",
  "docs/topology.md",
  "docs/public-voice.md",
];

const README_SECTIONS = [
  "Contents",
  "Features",
  "Installation",
  "Verification",
  "Examples",
  "Recommended hosts",
  "Pratham's way of hosting",
  "Local development",
  "Data privacy",
  "Documentation",
];

const README_INTRO_BANNED =
  /\b(?:web|webhook|webhooks|worker|workers|database|databases|queue|queues|postgres)\b/i;
const README_HTTP_STATUS = /(?<![\w.%])([1-5]\d{2})(?![\w.%])/;
const EM_DASH = "\u2014";
const RETIRED_ADR_PATTERN = /(?:docs\/adr\b|\bADR[- ]?\d+\b|\badrs?\b)/i;
const CONTEXT_BULLET_PATTERN = /^- \*\*([^*]+)\*\*\. [A-Z][^.!?]*\.$/;
const CONTEXT_BANNED_PATTERNS = [
  [/\d+/, "numbers"],
  [
    /(?:\b(?:src|test|docs|scripts|site|migrations)\/|\.pr-agent\/|\.(?:ts|tsx|js|mjs|cjs|sql|mdc|json|ya?ml|md)\b)/,
    "file paths",
  ],
  [/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/, "environment variables"],
  [/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/, "snake_case identifiers"],
];

const failures = [];
const fail = (msg) => failures.push(msg);

function exists(rel) {
  return fs.existsSync(path.join(ROOT, rel));
}

function read(rel) {
  if (!exists(rel)) {
    fail(`Rule: ${rel} is required. Fix: restore ${rel}.`);
    return "";
  }
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function readIfExists(rel) {
  if (!exists(rel)) return "";
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function walkFiles(dir, predicate) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(abs, predicate));
    } else if (entry.isFile() && predicate(entry.name, abs)) {
      results.push(path.relative(ROOT, abs).split(path.sep).join("/"));
    }
  }
  return results.toSorted((a, b) => a.localeCompare(b));
}

function checkBudget(rel, budget) {
  if (!exists(rel)) return;
  const bytes = Buffer.byteLength(fs.readFileSync(path.join(ROOT, rel), "utf8"), "utf8");
  console.log(`${rel} ${bytes} bytes (budget ${budget})`);
  if (bytes > budget) {
    fail(
      `Rule: ${rel} must stay at or under ${budget} bytes. Fix: move detail into the page that owns it, or delete text the code already shows. It is ${bytes} bytes.`,
    );
  }
}

function checkContextGlossary(raw) {
  for (const [pattern, label] of CONTEXT_BANNED_PATTERNS) {
    const match = raw.match(pattern);
    if (match) {
      fail(
        `Rule: CONTEXT.md holds product vocabulary only. Fix: remove ${label} (${JSON.stringify(match[0])}) from CONTEXT.md.`,
      );
    }
  }
  if (raw.includes("`")) {
    fail(
      "Rule: CONTEXT.md must not contain inline code or fenced blocks. Fix: remove the code spans.",
    );
  }
  if (raw.includes(EM_DASH)) {
    fail(
      "Rule: CONTEXT.md must not contain em dashes. Fix: use a comma, a full stop, or parentheses.",
    );
  }
  const lines = raw.replaceAll("\r\n", "\n").trimEnd().split("\n");
  if (
    lines.length < 5 ||
    lines[0] !== "# Context glossary" ||
    lines[1] !== "" ||
    !/^[A-Z][^.!?]*\.$/.test(lines[2]) ||
    lines[3] !== ""
  ) {
    fail(
      "Rule: CONTEXT.md must start with '# Context glossary', a blank line, and a single-sentence preamble. Fix: restore that header shape.",
    );
    return;
  }
  const seenTerms = new Set();
  for (let index = 4; index < lines.length; index += 1) {
    const bulletMatch = lines[index].match(CONTEXT_BULLET_PATTERN);
    if (!bulletMatch) {
      fail(
        `Rule: every CONTEXT.md term is one '**Term**. Sentence.' bullet. Fix: rewrite line ${index + 1} as a single sentence.`,
      );
      continue;
    }
    const term = bulletMatch[1];
    if (seenTerms.has(term)) {
      fail(
        `Rule: CONTEXT.md defines each term once. Fix: remove the duplicate ${JSON.stringify(term)}.`,
      );
    }
    seenTerms.add(term);
  }
}

const agents = read("AGENTS.md");
const claude = read("CLAUDE.md");

checkBudget("AGENTS.md", AGENTS_BUDGET);
checkBudget("CLAUDE.md", CLAUDE_BUDGET);
checkBudget("CONTEXT.md", CONTEXT_BUDGET);
for (const rel of AGENT_DOC_PAGES) checkBudget(rel, AGENT_DOC_BUDGET);
checkBudget("site/AGENTS.md", SITE_AGENTS_BUDGET);
for (const rel of walkFiles(path.join(ROOT, "skills"), (name) => name === "SKILL.md")) {
  checkBudget(rel, SKILL_BUDGET);
}

const context = readIfExists("CONTEXT.md");
if (exists("CONTEXT.md")) checkContextGlossary(context);
if (!claude.includes("@AGENTS.md")) {
  fail("Rule: CLAUDE.md points at AGENTS.md. Fix: set CLAUDE.md to '@AGENTS.md'.");
}

if (fs.existsSync(path.join(ROOT, "docs", "adr"))) {
  fail(
    "Rule: docs/adr stays retired. Fix: delete the docs/adr directory; this repo has no ADR documentation.",
  );
}

function stripFencedBlocks(markdown) {
  return markdown.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1\s*$/gm, "");
}

function linkTargets(rel, body) {
  const dir = path.dirname(rel);
  const prose = stripFencedBlocks(body);
  for (const match of prose.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    const raw = match[1];
    if (raw.startsWith("http://") || raw.startsWith("https://") || raw.startsWith("mailto:"))
      continue;
    const [filePart] = raw.split("#");
    const targetPart = filePart.length === 0 ? path.basename(rel) : filePart;
    const abs = filePart.length === 0 ? path.join(ROOT, rel) : path.resolve(ROOT, dir, filePart);
    const rooted = path.relative(ROOT, abs);
    if (rooted.startsWith("..") || path.isAbsolute(rooted)) {
      fail(
        `Rule: ${rel} links stay inside the repo. Fix: point the link at a file in this repo: ${raw}`,
      );
      continue;
    }
    if (!fs.existsSync(abs)) {
      fail(
        `Rule: every markdown link in ${rel} resolves. Fix: restore the file or write the path as plain text: ${raw}`,
      );
      continue;
    }
    const anchor = raw.slice(filePart.length + 1);
    if (anchor.length === 0 || !targetPart.endsWith(".md")) continue;
    const slug = decodeURIComponent(anchor).toLowerCase();
    if (!headingSlugs(fs.readFileSync(abs, "utf8")).has(slug)) {
      fail(
        `Rule: every markdown anchor link in ${rel} names a heading in its target. Fix: restore the heading in ${targetPart} or drop the anchor: ${raw}`,
      );
    }
  }
}

function internalMarkdownLinks(rel, body) {
  const dir = path.dirname(rel);
  const prose = stripFencedBlocks(body);
  const targets = [];
  for (const match of prose.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    const raw = match[1];
    if (raw.startsWith("http://") || raw.startsWith("https://") || raw.startsWith("mailto:"))
      continue;
    const [filePart] = raw.split("#");
    if (filePart.length === 0) continue;
    const abs = path.resolve(ROOT, dir, filePart);
    const rooted = path.relative(ROOT, abs).split(path.sep).join("/");
    if (rooted.startsWith("..") || path.isAbsolute(rooted)) continue;
    if (!rooted.endsWith(".md")) continue;
    targets.push(rooted);
  }
  return targets;
}

function rootMarkdown() {
  return fs
    .readdirSync(ROOT, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .toSorted((a, b) => a.localeCompare(b));
}

const markdownDocs = new Set([
  ...rootMarkdown(),
  ...walkFiles(path.join(ROOT, "docs"), (name) => name.endsWith(".md")),
  ...walkFiles(path.join(ROOT, "skills"), (name) => name.endsWith(".md")),
  ...walkFiles(path.join(ROOT, "site"), (name) => name.endsWith(".md")),
]);
for (const rel of markdownDocs) linkTargets(rel, readIfExists(rel));

const reachable = new Set();
const frontier = ["README.md", "AGENTS.md"].filter(exists);
for (const rel of frontier) reachable.add(rel);
while (frontier.length > 0) {
  const rel = frontier.shift();
  for (const target of internalMarkdownLinks(rel, readIfExists(rel))) {
    if (!exists(target) || reachable.has(target)) continue;
    reachable.add(target);
    frontier.push(target);
  }
}
for (const rel of walkFiles(path.join(ROOT, "docs"), (name) => name.endsWith(".md"))) {
  if (!reachable.has(rel)) {
    fail(
      `Rule: every docs/*.md is reachable by markdown links from README.md or AGENTS.md. Fix: link ${rel} from an indexed page, or delete it.`,
    );
  }
}

function mermaidCount(rel) {
  return (readIfExists(rel).match(/```mermaid/g) ?? []).length;
}

for (const rel of ["README.md", "AGENTS.md", "docs/development.md"]) {
  if (!exists(rel)) continue;
  const count = mermaidCount(rel);
  if (count !== 0) {
    fail(
      `Rule: ${rel} holds no mermaid diagram. Fix: move the diagram to docs/topology.md. It has ${count}.`,
    );
  }
}
if (exists("docs/topology.md")) {
  const count = mermaidCount("docs/topology.md");
  if (count !== 1) {
    fail(
      `Rule: docs/topology.md holds exactly one mermaid diagram. Fix: keep one topology diagram there. It has ${count}.`,
    );
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sectionBody(markdown, title) {
  const match = markdown.match(new RegExp(`^## ${escapeRegExp(title)}\\s*$`, "m"));
  if (!match) return null;
  const rest = markdown.slice(match.index + match[0].length);
  const next = rest.search(/^## /m);
  return next === -1 ? rest : rest.slice(0, next);
}

function tableCells(row) {
  return row
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((cell) => cell.trim());
}

function sectionTables(text) {
  const tables = [];
  let current = null;
  for (const line of text.split("\n")) {
    if (/^\s*\|/.test(line)) {
      if (!current) {
        current = [];
        tables.push(current);
      }
      current.push(line.trim());
    } else {
      current = null;
    }
  }
  return tables;
}

function linkedCellText(cell) {
  return cell
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*`]/g, "")
    .trim();
}

function checkReadmeSections(readme) {
  const actual = [...readme.matchAll(/^## (.+?)\s*$/gm)].map((match) => match[1].trim());
  if (actual.join("|") !== README_SECTIONS.join("|")) {
    fail(
      `Rule: README.md level-2 headings are exactly ${README_SECTIONS.join(", ")} in this order. Fix: restore that order, moving content to the section that owns it. Actual: ${actual.join(", ")}.`,
    );
  }
  if (/^#{1,6}\s+How it works\s*$/im.test(readme)) {
    fail(
      "Rule: README.md has no 'How it works' section. Fix: delete it; link docs/topology.md instead.",
    );
  }
  if (/^#{1,6}\s+.*analytics/im.test(readme)) {
    fail(
      "Rule: README.md has no standalone analytics heading. Fix: keep analytics traps inside the Data privacy details blocks.",
    );
  }
}

function checkReadmeIntro(readme) {
  const firstSection = readme.search(/^## /m);
  const intro = firstSection === -1 ? readme : readme.slice(0, firstSection);
  const banned = intro.match(README_INTRO_BANNED);
  if (banned) {
    fail(
      `Rule: README.md text before the first '## ' avoids web, webhook, worker, database, queue and Postgres. Fix: move ${JSON.stringify(banned[0])} into Installation or later.`,
    );
  }
  const status = intro.match(README_HTTP_STATUS);
  if (status) {
    fail(
      `Rule: README.md text before the first '## ' contains no HTTP status code. Fix: move ${JSON.stringify(status[0])} into the section that names it.`,
    );
  }
}

function checkRecommendedHosts(readme) {
  const body = sectionBody(readme, "Recommended hosts");
  if (body === null) {
    fail(
      "Rule: README.md has a Recommended hosts section. Fix: restore its heading and VPS table.",
    );
    return;
  }
  const table = sectionTables(body).find((rows) => {
    const header = tableCells(rows[0] ?? "");
    return (header[0] ?? "").toLowerCase() === "vps";
  });
  if (!table) {
    fail(
      "Rule: README.md Recommended hosts holds a VPS table. Fix: restore the table with a first column named VPS.",
    );
    return;
  }
  const hosts = table
    .slice(2)
    .map((row) => linkedCellText(tableCells(row)[0] ?? "").split(/\s+/)[0]);
  const expected = ["Hetzner", "Hostinger", "DigitalOcean"];
  if (hosts.join("|") !== expected.join("|")) {
    fail(
      `Rule: README.md Recommended hosts VPS rows are exactly Hetzner, Hostinger and DigitalOcean. Fix: keep those three rows and no others. Actual: ${hosts.join(", ")}.`,
    );
  }
}

function checkDataPrivacy(readme) {
  const body = sectionBody(readme, "Data privacy");
  if (body === null) {
    fail(
      "Rule: README.md has a Data privacy section. Fix: restore the heading and its details blocks.",
    );
    return;
  }
  const summaries = [...body.matchAll(/<summary>([\s\S]*?)<\/summary>/g)].map((match) =>
    match[1].trim(),
  );
  for (const required of ["Logging", "PostHog"]) {
    if (!summaries.some((summary) => summary.includes(required))) {
      fail(
        `Rule: README.md Data privacy holds a <details> block summarized ${required}. Fix: restore the ${required} details block.`,
      );
    }
  }
}

function checkExamples(readme) {
  const body = sectionBody(readme, "Examples");
  if (body === null) return;
  for (const tag of body.matchAll(/<img\b[^>]*>/g)) {
    if (!/\bwidth="100%"/.test(tag[0])) {
      fail(
        'Rule: every README.md Examples image sets width="100%". Fix: add width="100%" to the image tag.',
      );
    }
  }
  for (const tag of body.matchAll(/<td\b[^>]*>/g)) {
    const width = tag[0].match(/\bwidth="(\d+)%"/);
    if (!width || (width[1] !== "36" && width[1] !== "64")) {
      fail(
        'Rule: README.md Examples table cells use width="36%" or width="64%". Fix: restore the two-column table widths.',
      );
      continue;
    }
    if (width[1] === "36" && !/\bvalign="middle"/.test(tag[0])) {
      fail(
        'Rule: README.md Examples 36% cells set valign="middle". Fix: add valign="middle" to the text cell.',
      );
    }
  }
}

function checkEmDashes() {
  const files = new Set([
    "AGENTS.md",
    "CONTEXT.md",
    "README.md",
    ...walkFiles(path.join(ROOT, "docs"), (name) => name.endsWith(".md")),
    ...["site/AGENTS.md", "site/CLAUDE.md"].filter(exists),
    ...walkFiles(path.join(ROOT, "skills"), (name) => name.endsWith(".md")),
  ]);
  for (const rel of files) {
    const count = readIfExists(rel).matchAll(new RegExp(EM_DASH, "g")).toArray().length;
    if (count > 0) {
      fail(
        `Rule: ${rel} must contain no em dash. Fix: replace ${count} em dash${count === 1 ? "" : "es"} with a comma, a full stop, or parentheses.`,
      );
    }
  }
}

if (exists("README.md")) {
  const readme = readIfExists("README.md");
  checkReadmeSections(readme);
  checkReadmeIntro(readme);
  checkRecommendedHosts(readme);
  checkDataPrivacy(readme);
  checkExamples(readme);
}
checkEmDashes();

const adrBannedFiles = new Set([
  ...markdownDocs,
  ...walkFiles(path.join(ROOT, ".pr-agent"), () => true),
  ...walkFiles(path.join(ROOT, "skills"), () => true),
  ...walkFiles(path.join(ROOT, "scripts", "lint"), (name) => name.endsWith(".mjs")),
  "site/lib/llmsKnowledge.ts",
  "site/lib/agentResources.ts",
  "site/lib/agentDiscovery.ts",
  "site/public/llms.txt",
]);
for (const rel of adrBannedFiles) {
  const body = readIfExists(rel);
  const match = body.match(RETIRED_ADR_PATTERN);
  if (match) {
    fail(
      `Rule: retired ADR documentation stays deleted. Fix: remove the reference from ${rel} (${JSON.stringify(match[0])}).`,
    );
  }
}

function expandBraces(pattern) {
  const match = pattern.match(/^(.*?)\{([^{}]+)\}(.*)$/);
  if (!match) return [pattern];
  return match[2].split(",").flatMap((option) => expandBraces(`${match[1]}${option}${match[3]}`));
}

function expandPlaceholders(pattern) {
  if (!pattern.includes("<role>")) return [pattern];
  return PROMPT_ROLES.map((role) => pattern.replaceAll("<role>", role));
}

function patternResolvesInRepo(pattern) {
  const variants = expandBraces(pattern).flatMap(expandPlaceholders);
  return variants.every((variant) => {
    const clean = variant.replace(/\/$/, "");
    if (clean.length === 0) return false;
    if (!clean.includes("*")) return fs.existsSync(path.join(ROOT, clean));
    return fs.globSync(clean, { cwd: ROOT }).length > 0;
  });
}

function isRepoRootedToken(token) {
  if (ROOT_PATH_TOKENS.has(token)) return true;
  return /^(?:src|test|docs|scripts|site|migrations|\.pr-agent)\//.test(token);
}

function isRepoCodeIdentifier(token) {
  return (
    /^[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*$/.test(token) ||
    /^[A-Z][A-Z0-9]+_[A-Z0-9_]+$/.test(token) ||
    /^[A-Z][a-z]+[A-Z][A-Za-z0-9]*$/.test(token)
  );
}

function loadRepoCodeIdentifiers() {
  const roots = [
    ...walkFiles(path.join(ROOT, "src"), (name) => name.endsWith(".ts")),
    ...walkFiles(path.join(ROOT, "site"), (name) => name.endsWith(".ts") || name.endsWith(".tsx")),
    ...walkFiles(
      path.join(ROOT, "scripts"),
      (name) => name.endsWith(".mjs") || name.endsWith(".ts"),
    ),
    ...["tsconfig.base.json", "tsconfig.json", ".env.example", "package.json"].filter(exists),
  ];
  if (roots.length === 0) return null;
  const identifiers = new Set();
  for (const rel of roots) {
    const content = fs.readFileSync(path.join(ROOT, rel), "utf8");
    for (const match of content.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g)) {
      identifiers.add(match[0]);
    }
  }
  return identifiers;
}

function checkRepoPolicyRules() {
  const codeIdentifiers = loadRepoCodeIdentifiers();
  const policyDir = path.join(ROOT, ".pr-agent");
  if (!fs.existsSync(policyDir) || !fs.statSync(policyDir).isDirectory()) {
    fail("Rule: .pr-agent holds this repo's review policy. Fix: restore the .pr-agent directory.");
    return;
  }
  const mdcNames = [];
  for (const entry of fs.readdirSync(policyDir, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".mdc")) mdcNames.push(entry.name);
    else
      fail(
        `Rule: .pr-agent contains only .mdc files. Fix: remove ${entry.name} or rename it to .mdc.`,
      );
  }
  const mdcFiles = mdcNames.toSorted((a, b) => a.localeCompare(b));
  if (mdcFiles.length === 0) {
    fail(
      "Rule: .pr-agent holds at least one .mdc rule. Fix: add a .mdc rule with frontmatter and one repo path.",
    );
    return;
  }
  if (mdcFiles.length > MAX_REPO_POLICY_FILES) {
    fail(
      `Rule: .pr-agent holds at most ${MAX_REPO_POLICY_FILES} .mdc files. Fix: merge rules. It has ${mdcFiles.length}.`,
    );
  }
  let totalBytes = 0;
  for (const name of mdcFiles) {
    const rel = path.posix.join(".pr-agent", name);
    const raw = fs.readFileSync(path.join(policyDir, name), "utf8");
    const bytes = Buffer.byteLength(raw, "utf8");
    totalBytes += bytes;
    if (bytes > MAX_REPO_POLICY_FILE_BYTES) {
      fail(
        `Rule: ${rel} stays at or under ${MAX_REPO_POLICY_FILE_BYTES} bytes. Fix: cut it to one checkable instruction. It is ${bytes}.`,
      );
    }
    const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
    if (!fmMatch) {
      fail(
        `Rule: ${rel} starts with YAML frontmatter. Fix: add '---' frontmatter with globs or alwaysApply.`,
      );
      continue;
    }
    let parsed;
    try {
      parsed = parseYaml(fmMatch[1]);
    } catch (error) {
      fail(
        `Rule: ${rel} frontmatter is valid YAML. Fix: correct the syntax: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      fail(`Rule: ${rel} frontmatter is a YAML mapping. Fix: use 'globs:' or 'alwaysApply: true'.`);
      continue;
    }
    for (const key of Object.keys(parsed)) {
      if (key !== "globs" && key !== "alwaysApply") {
        fail(
          `Rule: ${rel} frontmatter uses only globs and alwaysApply. Fix: remove ${JSON.stringify(key)}.`,
        );
      }
    }
    if (Object.hasOwn(parsed, "globs")) {
      if (
        !Array.isArray(parsed.globs) ||
        parsed.globs.length === 0 ||
        parsed.globs.some((glob) => typeof glob !== "string" || glob.trim().length === 0)
      ) {
        fail(`Rule: ${rel} globs is a non-empty array of strings. Fix: list at least one glob.`);
      } else {
        for (const glob of parsed.globs) {
          if (!patternResolvesInRepo(glob)) {
            fail(`Rule: ${rel} globs match repo files. Fix: correct or remove the glob: ${glob}`);
          }
        }
      }
    } else if (parsed.alwaysApply !== true) {
      fail(`Rule: ${rel} declares globs or alwaysApply: true. Fix: add one of them.`);
    }
    const body = fmMatch[2].trim();
    if (body.length === 0) {
      fail(`Rule: ${rel} body is not empty. Fix: state one instruction and cite one repo path.`);
      continue;
    }
    if (body.length > MAX_REPO_POLICY_INSTRUCTION_CHARS) {
      fail(
        `Rule: ${rel} body stays at or under ${MAX_REPO_POLICY_INSTRUCTION_CHARS} chars. Fix: cut it. It is ${body.length} chars.`,
      );
    }
    let anchorCount = 0;
    for (const tokenMatch of body.matchAll(/`([^`\n]+)`/g)) {
      const rawToken = tokenMatch[1].trim();
      const candidate = rawToken.split("::")[0];
      if (
        !candidate.includes(" ") &&
        !candidate.startsWith("http") &&
        isRepoRootedToken(candidate)
      ) {
        anchorCount += 1;
        if (!patternResolvesInRepo(candidate)) {
          fail(
            `Rule: ${rel} cites repo paths that resolve. Fix: restore ${candidate}, or drop the backticks and cite it as plain text.`,
          );
        }
        continue;
      }
      if (codeIdentifiers !== null) {
        const cleaned = rawToken.replace(/\(\.\.\.\)$|\(\)$|\[\]$/, "");
        if (isRepoCodeIdentifier(cleaned) && !codeIdentifiers.has(cleaned)) {
          fail(
            `Rule: ${rel} cites code symbols that exist in the repo. Fix: update or remove stale symbol ${rawToken}.`,
          );
        }
      }
    }
    if (anchorCount === 0) {
      fail(
        `Rule: ${rel} cites at least one resolvable repo path. Fix: add a backticked path such as src/index.ts.`,
      );
    }
  }
  if (totalBytes > MAX_REPO_POLICY_TOTAL_BYTES) {
    fail(
      `Rule: .pr-agent total size stays at or under ${MAX_REPO_POLICY_TOTAL_BYTES} bytes. Fix: merge or cut rules. It is ${totalBytes}.`,
    );
  }
}

checkRepoPolicyRules();

function headingSlugs(markdown) {
  const slugs = new Set();
  for (const match of markdown.matchAll(/^#{1,6} +(.+)$/gm)) {
    const slug = match[1]
      .trim()
      .toLowerCase()
      .replace(/[^\w\s-]/g, "")
      .replace(/\s+/g, "-");
    slugs.add(slug);
  }
  return slugs;
}

const agentsSlugs = headingSlugs(agents);
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(abs);
      continue;
    }
    if (!entry.name.endsWith(".md") && !entry.name.endsWith(".mdc")) continue;
    const rel = path.relative(ROOT, abs);
    const body = fs.readFileSync(abs, "utf8");
    for (const match of body.matchAll(/\[[^\]]*\]\(([^)\s]*AGENTS\.md#([^)\s]+))\)/g)) {
      const slug = decodeURIComponent(match[2]).toLowerCase();
      if (!agentsSlugs.has(slug)) {
        fail(
          `Rule: every AGENTS.md anchor link resolves. Fix: point ${rel} at an existing AGENTS.md heading, or drop the anchor. Missing #${slug}.`,
        );
      }
    }
  }
}
if (agents.length > 0) walk(ROOT);

if (failures.length > 0) {
  console.error(`Agent context check failed:\n- ${failures.join("\n- ")}`);
  process.exit(1);
}
console.log("Agent context check passed.");
