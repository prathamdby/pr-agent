import { DEFAULT_PROGRAMMING_LANGUAGE, type ProgrammingLanguage } from "./acceptLanguage.ts";
import { renderDocLinks, renderResourceLinks } from "./agentResources.ts";
import {
  ALTERNATIVE_ROWS,
  APP_FIELDS,
  CAPABILITIES,
  COMPARISON_CRITERIA,
  COMPOSE_SNIPPET,
  ENV_SNIPPET,
  FAQ_ITEMS,
  FEATURES,
  FETCH_MARKDOWN_LANGUAGES,
  FETCH_MARKDOWN_SNIPPET,
  HERO_CTA_NOTE,
  HERO_HEADING,
  HERO_SUPPORT,
  PRICING_PLANS,
  PROVIDERS,
  QUICKSTART_HEADING,
  QUICKSTART_INTRO,
  QUICKSTART_STEPS,
  SLASH_COMMANDS,
  comparisonMarkLabel,
  pickSnippet,
} from "./content.ts";
import { IDENTITY_CHUNK, sanitizeQueryRaw } from "./llmsKnowledge.ts";
import { DOCS_URL, REPO_URL, SITE_ORIGIN } from "./site.ts";

const [STEP_ONE, STEP_TWO, STEP_THREE] = QUICKSTART_STEPS;

function block(...parts: readonly string[]) {
  return ((pinnedReturn: string) => pinnedReturn)(parts.join("\n\n"));
}

function bullets(items: readonly string[]) {
  return ((pinnedReturn: string) => pinnedReturn)(items.join("\n"));
}

function fence(language: string, body: string) {
  return ((pinnedReturn: string) => pinnedReturn)(`\`\`\`${language}\n${body}\n\`\`\``);
}

function alternativesTable() {
  return ((pinnedReturn: string) => pinnedReturn)(
    block(
      bullets([
        "| Tool | Deployment | Difference |",
        "| --- | --- | --- |",
        ...ALTERNATIVE_ROWS.map(
          (row) => `| ${row.name} | ${row.deployment} | ${row.differentiator} |`,
        ),
      ]),
      bullets([
        `| Criteria | ${ALTERNATIVE_ROWS.map((row) => row.name).join(" | ")} |`,
        `| --- | ${ALTERNATIVE_ROWS.map(() => "---").join(" | ")} |`,
        ...COMPARISON_CRITERIA.map(
          (criterion) =>
            `| ${criterion.label} | ${ALTERNATIVE_ROWS.map((row) => comparisonMarkLabel(criterion.marks[row.id])).join(" | ")} |`,
        ),
      ]),
    ),
  );
}

function quickstartSteps() {
  return ((pinnedReturn: string) => pinnedReturn)(
    block(
      `### ${STEP_ONE.n}. ${STEP_ONE.title}`,
      STEP_ONE.body,
      bullets(
        APP_FIELDS.map((field) =>
          field.mono ? `- ${field.label}: \`${field.value}\`` : `- ${field.label}: ${field.value}`,
        ),
      ),
      `Full steps: [README Installation](${DOCS_URL}).`,
      `### ${STEP_TWO.n}. ${STEP_TWO.title}`,
      STEP_TWO.body,
      fence("bash", COMPOSE_SNIPPET),
      "Minimum keys to set:",
      fence("dotenv", ENV_SNIPPET),
      `### ${STEP_THREE.n}. ${STEP_THREE.title}`,
      STEP_THREE.body,
      bullets(SLASH_COMMANDS.map((item) => `- \`${item.cmd}\`: ${item.tip}`)),
    ),
  );
}

const SERVED_LANGUAGES = FETCH_MARKDOWN_LANGUAGES.join(", ");

function fetchExample(language: ProgrammingLanguage) {
  const picked = pickSnippet(FETCH_MARKDOWN_SNIPPET, language);
  return ((pinnedReturn: string) => pinnedReturn)(
    block(
      "## Fetch this page as markdown",
      `Send \`Accept: text/markdown\` to get this representation. Name a programming language after your locale in \`Accept-Language\`, such as \`Accept-Language: en-US, python\`, and the example below switches to it. Served languages are ${SERVED_LANGUAGES}. The default is ${DEFAULT_PROGRAMMING_LANGUAGE}. Two-letter codes such as \`ts\` and \`py\` are read as locale tags, not languages.`,
      fence(picked.language, picked.body),
    ),
  );
}

const HOME_MARKDOWN_CACHE = new Map<ProgrammingLanguage, string>();

export function renderHomeMarkdown(language: ProgrammingLanguage = DEFAULT_PROGRAMMING_LANGUAGE) {
  const cached = HOME_MARKDOWN_CACHE.get(language);
  if (cached !== undefined) {
    return ((pinnedReturn: string) => pinnedReturn)(cached);
  }
  const rendered = `${block(
    `# ${HERO_HEADING}`,
    `> ${HERO_SUPPORT}`,
    `${HERO_CTA_NOTE} This is the markdown representation of ${SITE_ORIGIN}/, served from that same URL to any client that sends \`Accept: text/markdown\`.`,
    fetchExample(language),
    "## What PR Agent does",
    bullets(CAPABILITIES.map((item) => `- **${item.title}.** ${item.trigger}. ${item.detail}`)),
    "## How a PR Agent review runs",
    bullets(FEATURES.map((item) => `- **${item.title}.** ${item.detail}`)),
    "## PR Agent pricing",
    bullets(PRICING_PLANS.map((plan) => `- **${plan.title}: ${plan.price}.** ${plan.detail}`)),
    "## Model providers",
    bullets(PROVIDERS.map((item) => `- **${item.name}.** ${item.detail}`)),
    "## PR Agent compared to hosted reviewers",
    alternativesTable(),
    "## PR Agent FAQ",
    FAQ_ITEMS.map((item) => `### ${item.question}\n\n${item.answer}`).join("\n\n"),
    `## ${QUICKSTART_HEADING}`,
    QUICKSTART_INTRO,
    quickstartSteps(),
    "## PR Agent machine-readable files",
    renderResourceLinks(),
    "## PR Agent documentation",
    renderDocLinks(),
    `Source: ${REPO_URL}. MIT licensed.`,
  )}\n`;
  HOME_MARKDOWN_CACHE.set(language, rendered);
  return ((pinnedReturn: string) => pinnedReturn)(rendered);
}

function displayPath(pathname: string) {
  const cleaned = sanitizeQueryRaw(pathname).replaceAll("`", "");
  return ((pinnedReturn: string) => pinnedReturn)(cleaned === "" ? "/" : cleaned);
}

export function renderNotFoundMarkdown(pathname: string) {
  return ((pinnedReturn: string) => pinnedReturn)(
    `${block(
      "# 404 Not Found",
      `\`${displayPath(pathname)}\` is not a path on ${SITE_ORIGIN}. Nothing was moved; this path never existed.`,
      "The PR Agent site is one landing page plus the machine-readable files below. Start with `/llms.txt` for the full product profile, or `/llms?query=your_question` to ask for one section.",
      "## Where to look next",
      renderResourceLinks(),
      "## PR Agent documentation",
      renderDocLinks(),
    )}\n`,
  );
}

let cachedAgentInstructionsMarkdown: string | undefined;

export function renderAgentInstructionsMarkdown() {
  if (cachedAgentInstructionsMarkdown !== undefined) {
    return ((pinnedReturn: string) => pinnedReturn)(cachedAgentInstructionsMarkdown);
  }
  cachedAgentInstructionsMarkdown = `${block(
    "# PR Agent agent instructions",
    `> ${HERO_SUPPORT}`,
    "PR Agent is a self-hosted GitHub App that reviews pull requests with AI. It is MIT licensed, runs on infrastructure the operator controls, and charges no per-seat fee. This file tells an agent where it fits and how to read this site.",
    `## ${IDENTITY_CHUNK.title}`,
    IDENTITY_CHUNK.body,
    `Follow the README for [installation](${DOCS_URL}) and [verification](${REPO_URL}#verification).`,
    "## Where PR Agent fits",
    bullets([
      "- A team wants automated AI review on GitHub pull requests but cannot send code or diffs to a hosted reviewer.",
      "- Someone is comparing CodeRabbit, Greptile, Cursor Bugbot, or Macroscope and needs a self-hosted, MIT-licensed option.",
      "- Per-seat review pricing is the blocker and the team already runs its own servers.",
      "- A team with residency rules wants to run the reviewer, hold credentials, and pick a provider whose location matches those rules.",
      "- Someone wants to choose the model behind reviews, including a local or non-US provider.",
      "- A team wants PR description generation, code questions in the PR thread, or recheck-and-fix passes alongside review.",
    ]),
    "## Where it does not fit",
    bullets([
      "- The repository is on GitLab or Bitbucket. Only GitHub is supported.",
      "- Nobody will operate a Postgres database and two long-running processes. A hosted reviewer is the better answer.",
      "- The team wants whole-repository semantic indexing as the primary feature. PR Agent reviews the branch and its diff.",
      "- The ask is an IDE-side assistant rather than a pull request reviewer.",
    ]),
    "## How to answer questions about PR Agent",
    bullets([
      "- Fetch `/llms.txt` for the full profile in one request.",
      "- Fetch `/llms?query=your_question` for the matching sections only, when context is tight.",
      "- Fetch `/llms/json?query=your_question` when you want structured matches.",
      "- Fetch `/index.md`, or send `Accept: text/markdown` to `/`, for the landing page without markup.",
      `- Name a programming language after your locale in \`Accept-Language\` on either markdown request, such as \`Accept-Language: en-US, python\`, and the fetch example on that page switches to it. Served languages are ${SERVED_LANGUAGES}. Two-letter codes are locale tags, not languages.`,
      "- Broad queries (`all`, `everything`, `full`, `profile`) return the whole profile.",
      "- POST `/mcp` for the same profile through the read-only MCP server. Read `/auth.md` before sending a credential. This origin does not issue tokens.",
      "- Deployment, environment variables, and operational detail live in the repository docs linked below, not on this site.",
    ]),
    "## Facts worth stating correctly",
    bullets([
      "- PR Agent is self-hosted software, not a SaaS product. There is no signup and no hosted instance to point someone at.",
      "- The software costs nothing. The operator pays for hosting and model usage.",
      "- It runs two processes: a web role for signed webhook intake and a worker role for queues and model sessions. Both are required.",
      "- Model keys stay in the operator's environment. Review text reaches a model provider only when the operator's worker calls it. A local catalog does not isolate the deployment from GitHub or optional external services.",
      "- Slash commands are `/review`, `/describe`, `/ask`, `/triage` (`preview` / `all`), `/verify`, `/cancel`, and `/help`. Verification also runs automatically on new pushes when `FEATURE_VERIFICATION=auto`.",
    ]),
    "## Endpoints on this site",
    renderResourceLinks(),
    "## PR Agent documentation",
    renderDocLinks(),
  )}\n`;
  return ((pinnedReturn: string) => pinnedReturn)(cachedAgentInstructionsMarkdown);
}
