import { escapeCodeFence } from "../../github/markdownFormat.ts";
import type { DescriptionPayload, DescriptionVisual } from "./descriptionSchema.ts";
import {
  extractMermaidDiagramBody,
  MAX_MERMAID_NODES,
  sanitizeMermaidDiagram,
  validateSanitizedMermaidFence,
  type MermaidValidationCode,
} from "./mermaidDiagram.ts";

export function fenceLanguageForVisual(visual: DescriptionVisual) {
  switch (visual.kind) {
    case "pseudocode":
    case "call_tree":
    case "file_tree":
      return ((pinnedReturn: string) => pinnedReturn)("text");
    case "component_tree":
      return ((pinnedReturn: string) => pinnedReturn)(visual.language === "ts" ? "ts" : "tsx");
    case "mermaid":
      return ((pinnedReturn: string) => pinnedReturn)("mermaid");
    case "diff":
      return ((pinnedReturn: string) => pinnedReturn)("diff");
    case "full_block":
      return ((pinnedReturn: string) => pinnedReturn)(visual.language ?? "text");
    default: {
      const unreachable: never = visual.kind;
      return ((pinnedReturn: string) => pinnedReturn)(unreachable);
    }
  }
}

export function isMermaidVisual(visual: DescriptionVisual) {
  return ((pinnedReturn: boolean) => pinnedReturn)(
    visual.kind === "mermaid" || fenceLanguageForVisual(visual) === "mermaid",
  );
}

export function stripOuterMarkdownFence(content: string) {
  const trimmed = content.trim();
  if (!trimmed.startsWith("```")) return ((pinnedReturn: string) => pinnedReturn)(trimmed);
  const newline = trimmed.indexOf("\n");
  if (newline < 0) {
    return ((pinnedReturn: string) => pinnedReturn)(trimmed.replace(/^```\w*/, "").trim());
  }
  let body = trimmed.slice(newline + 1);
  if (body.trimEnd().endsWith("```")) {
    body = body.replace(/\n?```\s*$/, "");
  }
  return ((pinnedReturn: string) => pinnedReturn)(body.trim());
}

export function mermaidFenceFor(content: string) {
  const trimmed = content.trim();
  return /^(?:`{3,}|~{3,})/.test(trimmed) ? trimmed : ["```mermaid", trimmed, "```"].join("\n");
}

export function sanitizeDescriptionVisual(visual: DescriptionVisual) {
  if (isMermaidVisual(visual)) {
    const sanitized = sanitizeMermaidDiagram(mermaidFenceFor(visual.content));
    const sanitizedVisual: DescriptionVisual = {
      ...visual,
      language: "mermaid",
      content: extractMermaidDiagramBody(sanitized) ?? sanitized,
    };
    return sanitizedVisual;
  }
  const sanitizedVisual: DescriptionVisual = {
    ...visual,
    content: escapeCodeFence(stripOuterMarkdownFence(visual.content)),
  };
  return sanitizedVisual;
}

export function renderDescriptionVisual(visual: DescriptionVisual) {
  const language = fenceLanguageForVisual(visual);
  const body = escapeCodeFence(stripOuterMarkdownFence(visual.content));
  const rendered: string = ["```" + language, body, "```"].join("\n");
  return rendered;
}

export type DescriptionVisualValidationIssue = {
  readonly index: number;
  readonly code: MermaidValidationCode;
  readonly line: number;
  readonly nodes?: number;
};

export function validateDescriptionVisuals(visuals: readonly DescriptionVisual[]) {
  const issues: DescriptionVisualValidationIssue[] = [];
  visuals.forEach((visual, index) => {
    if (!isMermaidVisual(visual)) return;
    for (const issue of validateSanitizedMermaidFence(mermaidFenceFor(visual.content))) {
      issues.push({
        index,
        code: issue.code,
        line: issue.line,
        ...(issue.nodes === undefined ? {} : { nodes: issue.nodes }),
      });
    }
  });
  return issues;
}

const MERMAID_ISSUE_REMEDY: Record<
  MermaidValidationCode,
  (issue: DescriptionVisualValidationIssue) => string
> = {
  "incomplete-fence": () => "must be one complete ```mermaid fenced block",
  empty: () => "is empty",
  header: () => 'first line must be "flowchart LR" (or flowchart TB / graph LR)',
  backtick: () => "remove backticks from labels",
  html: () => "use plain text instead of HTML",
  directive: () => "remove Mermaid configuration and click directives",
  "label-leading-slash": () => "quote a label that starts with /",
  "label-slash": () => "quote a label that contains /",
  "label-parens": () => "quote a label that contains parentheses",
  "node-limit": (issue) =>
    `has ${issue.nodes} nodes; keep at most ${MAX_MERMAID_NODES} and group steps`,
  "missing-edge": () => "has nodes but no --> edges",
};

export function formatDescriptionVisualValidationError(
  issues: readonly DescriptionVisualValidationIssue[],
) {
  const lines = issues.map(
    (issue) =>
      `- visuals[${issue.index}] mermaid line ${issue.line} ${MERMAID_ISSUE_REMEDY[issue.code](issue)}.`,
  );
  return [
    "visuals validation failed:",
    ...lines,
    "",
    "Repair the reported visuals. Omit visuals only when the inspected diff has no sketchable shape.",
  ].join("\n");
}

export function enforceDescriptionVisualPayload(payload: DescriptionPayload) {
  const raw = payload.visuals;
  if (!raw || raw.length === 0) {
    const { visuals: _removed, ...rest } = payload;
    return ((pinnedReturn: DescriptionPayload) => pinnedReturn)(rest);
  }

  const sanitized = raw
    .map((visual) => sanitizeDescriptionVisual(visual))
    .filter((visual) => visual.content.trim().length > 0);

  if (sanitized.length === 0) {
    const { visuals: _removed, ...rest } = payload;
    return ((pinnedReturn: DescriptionPayload) => pinnedReturn)(rest);
  }

  return ((pinnedReturn: DescriptionPayload) => pinnedReturn)({ ...payload, visuals: sanitized });
}
