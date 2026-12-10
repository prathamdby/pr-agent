import { createHash } from "node:crypto";
import type { PrResource } from "../../agentWork/types.ts";
import type { PullRequestForFileList } from "../../github/listPullRequestFiles.ts";
import {
  escapeCodeFence,
  escapeTableHtml,
  renderInlineCodeLink,
} from "../../github/markdownFormat.ts";
import { redactOutboundSecrets } from "../../security/redact.ts";
import {
  DESCRIPTION_AGENT_BODY_BEGIN,
  DESCRIPTION_AGENT_BODY_END,
  DESCRIPTION_AGENT_HEADER,
  DESCRIPTION_REVIEW_MAP_HEADING,
  type Config,
} from "../../settings/index.ts";
import type { DescriptionPayload, DescriptionVisual } from "./descriptionSchema.ts";

const FLOWCHART_HEADER = /^(flowchart|graph)\s+(LR|RL|TB|BT|TD)\s*$/i;

export function extractMermaidDiagramBody(diagramRaw: string): string {
  const trimmed = diagramRaw.trim();
  if (!trimmed.startsWith("```mermaid")) return trimmed;
  const bodyLines: string[] = [];
  let inBody = false;
  for (const line of trimmed.split("\n")) {
    if (!inBody) {
      if (line.trim().startsWith("```mermaid")) inBody = true;
      continue;
    }
    if (line.trim() === "```") break;
    bodyLines.push(line);
  }
  return bodyLines.join("\n").trim();
}

function quoteLabel(label: string): string {
  return `["${label.replace(/`/g, "").replace(/"/g, "'")}"]`;
}

export function repairMermaidNodeLabels(line: string): string {
  return line.replace(/(\b[A-Za-z][\w-]*)\[([^\]]+)\]/g, (match, nodeId: string, label: string) => {
    const inner = label.trim();
    if (inner.startsWith('"') && inner.endsWith('"')) return match;
    if (inner.startsWith("/") && !inner.endsWith("/")) {
      return `${nodeId}${quoteLabel(inner.replace(/^\//, "").trim())}`;
    }
    if (inner.startsWith("/") && inner.endsWith("/") && inner.length > 2) {
      return `${nodeId}${quoteLabel(inner.slice(1, -1).trim())}`;
    }
    if (/[`/()]/.test(inner)) return `${nodeId}${quoteLabel(inner)}`;
    return match;
  });
}

export function sanitizeMermaidDiagram(diagramRaw: string): string {
  const diagram = diagramRaw.trim();
  if (!diagram.startsWith("```mermaid")) return "";
  const fixed = diagram.endsWith("```") ? diagram : `${diagram}\n\`\`\``;
  return fixed
    .split("\n")
    .map((line, index) => {
      if (index === 0 || line.trim() === "```") return line;
      return repairMermaidNodeLabels(line).replace(
        /\["([^"]*?)"\]/g,
        (_m, label: string) => `["${label.replace(/`/g, "")}"]`,
      );
    })
    .join("\n");
}

export type MermaidValidationIssue = { readonly line: number; readonly message: string };

export function validateSanitizedMermaidFence(sanitizedFence: string): MermaidValidationIssue[] {
  const trimmed = sanitizedFence.trim();
  if (!trimmed.startsWith("```mermaid")) {
    return [{ line: 1, message: "Mermaid visual content must be a ```mermaid fenced block." }];
  }
  const body = extractMermaidDiagramBody(trimmed);
  const issues: MermaidValidationIssue[] = [];
  const lines = body.split("\n").filter((line) => line.trim().length > 0);
  if (lines.length === 0) return [{ line: 1, message: "Diagram is empty." }];
  if (!FLOWCHART_HEADER.test(lines[0]?.trim() ?? "")) {
    issues.push({
      line: 1,
      message: 'First line must be "flowchart LR" (or flowchart TB / graph LR).',
    });
  }
  if (body.includes("```"))
    issues.push({ line: 1, message: "Do not nest code fences inside the diagram." });
  if (body.includes("`"))
    issues.push({ line: 1, message: "Remove backticks from diagram labels." });

  let nodeCount = 0;
  for (let i = 1; i < lines.length; i++) {
    const lineNo = i + 1;
    for (const match of (lines[i] ?? "").matchAll(/(\b[A-Za-z][\w-]*)\[([^\]]+)\]/g)) {
      nodeCount++;
      const label = (match[2] ?? "").trim();
      if (label.startsWith('"') && label.endsWith('"')) continue;
      if (label.startsWith("/") && !label.endsWith("/")) {
        issues.push({
          line: lineNo,
          message:
            'Unquoted label starts with / but is not valid subroutine syntax — use quoted labels, e.g. A["api route"].',
        });
      } else if (label.includes("/")) {
        issues.push({
          line: lineNo,
          message:
            'Slash in unquoted label breaks GitHub — use quoted labels, e.g. A["api/route"].',
        });
      }
      if (/[()]/.test(label)) {
        issues.push({
          line: lineNo,
          message: "Parentheses in unquoted labels are unsafe — use quoted labels.",
        });
      }
    }
  }
  if (nodeCount > 12) {
    issues.push({
      line: 1,
      message: `Too many nodes (${nodeCount}); use at most 12 and group steps for large PRs.`,
    });
  }
  if (nodeCount > 0 && (body.match(/-->/g) ?? []).length === 0) {
    issues.push({ line: 1, message: "Diagram has nodes but no --> edges." });
  }
  return issues;
}

export function fenceLanguageForVisual(visual: DescriptionVisual): string {
  switch (visual.kind) {
    case "pseudocode":
    case "call_tree":
    case "file_tree":
      return "text";
    case "component_tree":
      return visual.language === "ts" ? "ts" : "tsx";
    case "mermaid":
      return "mermaid";
    case "diff":
      return "diff";
    case "full_block":
      return visual.language ?? "text";
    default: {
      const unreachable: never = visual.kind;
      return unreachable;
    }
  }
}

export function isMermaidVisual(visual: DescriptionVisual): boolean {
  return visual.kind === "mermaid" || fenceLanguageForVisual(visual) === "mermaid";
}

export function stripOuterMarkdownFence(content: string): string {
  const trimmed = content.trim();
  if (!trimmed.startsWith("```")) return trimmed;
  const newline = trimmed.indexOf("\n");
  if (newline < 0) return trimmed.replace(/^```\w*/, "").trim();
  let body = trimmed.slice(newline + 1);
  if (body.trimEnd().endsWith("```")) body = body.replace(/\n?```\s*$/, "");
  return body.trim();
}

export function sanitizeDescriptionVisual(visual: DescriptionVisual): DescriptionVisual {
  const stripped = stripOuterMarkdownFence(visual.content);
  if (isMermaidVisual(visual)) {
    const fence = ["```mermaid", stripped, "```"].join("\n");
    return {
      ...visual,
      content: extractMermaidDiagramBody(sanitizeMermaidDiagram(fence) || fence),
      language: "mermaid",
    };
  }
  return { ...visual, content: escapeCodeFence(stripped) };
}

export function renderDescriptionVisual(visual: DescriptionVisual): string {
  return [
    "```" + fenceLanguageForVisual(visual),
    escapeCodeFence(stripOuterMarkdownFence(visual.content)),
    "```",
  ].join("\n");
}

export type DescriptionVisualValidationError = { readonly index: number; readonly message: string };

export function validateDescriptionVisuals(
  visuals: readonly DescriptionVisual[],
): DescriptionVisualValidationError[] {
  const issues: DescriptionVisualValidationError[] = [];
  visuals.forEach((visual, index) => {
    if (!visual.content.trim())
      issues.push({ index, message: `visuals[${index}] content is empty.` });
    if (isMermaidVisual(visual)) {
      const fence = visual.content.trim().startsWith("```mermaid")
        ? visual.content.trim()
        : ["```mermaid", stripOuterMarkdownFence(visual.content), "```"].join("\n");
      for (const issue of validateSanitizedMermaidFence(fence)) {
        issues.push({
          index,
          message: `visuals[${index}] mermaid line ${issue.line}: ${issue.message}`,
        });
      }
    }
  });
  return issues;
}

export function formatDescriptionVisualValidationError(
  issues: readonly DescriptionVisualValidationError[],
): string {
  return [
    "visuals validation failed:",
    ...issues.map((i) => `- ${i.message}`),
    "",
    "Repair the reported visuals. Omit visuals only when the inspected diff has no sketchable shape.",
  ].join("\n");
}

export function enforceDescriptionVisualPayload(payload: DescriptionPayload): DescriptionPayload {
  const raw = payload.visuals;
  if (!raw?.length) {
    const { visuals: _removed, ...rest } = payload;
    return rest;
  }
  const sanitized = raw
    .map(sanitizeDescriptionVisual)
    .filter((vis) => vis.content.trim().length > 0);
  if (sanitized.length === 0) {
    const { visuals: _removed, ...rest } = payload;
    return rest;
  }
  return { ...payload, visuals: sanitized };
}

export function wrapDescriptionAgentBlock(agentBlock: string): string {
  return `${DESCRIPTION_AGENT_BODY_BEGIN}\n${agentBlock.trim()}\n${DESCRIPTION_AGENT_BODY_END}`;
}

export function extractUserAuthoredPrBody(body: string | null | undefined): string {
  const current = body ?? "";
  const beginIndex = current.indexOf(DESCRIPTION_AGENT_BODY_BEGIN);
  if (beginIndex >= 0) {
    const endIndex = current.indexOf(DESCRIPTION_AGENT_BODY_END, beginIndex);
    const before = current.slice(0, beginIndex).trimEnd();
    const after =
      endIndex >= 0 ? current.slice(endIndex + DESCRIPTION_AGENT_BODY_END.length).trimStart() : "";
    return [before, after].filter(Boolean).join("\n\n").trim();
  }
  const headerIndex = current.indexOf(DESCRIPTION_AGENT_HEADER);
  return headerIndex >= 0 ? current.slice(0, headerIndex).trimEnd() : current.trim();
}

export function prBodyHasAgentDescriptionBlock(body: string | null | undefined): boolean {
  const current = body ?? "";
  return (
    current.includes(DESCRIPTION_AGENT_BODY_BEGIN) || current.includes(DESCRIPTION_AGENT_HEADER)
  );
}

export function extractAgentDescriptionBlock(body: string | null | undefined): string | null {
  const current = body ?? "";
  const beginIndex = current.indexOf(DESCRIPTION_AGENT_BODY_BEGIN);
  if (beginIndex >= 0) {
    const contentStart = beginIndex + DESCRIPTION_AGENT_BODY_BEGIN.length;
    const endIndex = current.indexOf(DESCRIPTION_AGENT_BODY_END, contentStart);
    return (
      (endIndex < 0 ? current.slice(contentStart) : current.slice(contentStart, endIndex)).trim() ||
      null
    );
  }
  const headerIndex = current.indexOf(DESCRIPTION_AGENT_HEADER);
  return headerIndex < 0 ? null : current.slice(headerIndex).trim() || null;
}

export function mergeDescriptionIntoPrBody(params: {
  currentBody: string | null | undefined;
  agentBlock: string;
}): string {
  const wrapped = wrapDescriptionAgentBlock(params.agentBlock);
  const userPart = extractUserAuthoredPrBody(params.currentBody);
  return userPart ? `${userPart}\n\n${wrapped}` : wrapped;
}

export function renderDescriptionAgentBlock(payload: DescriptionPayload, ctx: PrResource): string {
  const sections = [
    DESCRIPTION_AGENT_HEADER,
    "",
    "### PR Type",
    "",
    payload.type.join(", "),
    "",
    "### Description",
    "",
    payload.description.trim(),
  ];
  if (payload.visuals?.length) {
    sections.push("", payload.visuals.map(renderDescriptionVisual).join("\n\n"));
  }
  if (payload.prFiles?.length) {
    const lines = [DESCRIPTION_REVIEW_MAP_HEADING, ""];
    payload.prFiles.forEach((file, index) => {
      const digest = createHash("sha256").update(file.filename).digest("hex");
      const href = `https://github.com/${ctx.owner}/${ctx.repo}/pull/${ctx.prNumber}/files#diff-${digest}`;
      lines.push(
        `${index + 1}. ${renderInlineCodeLink(file.filename, href)}: ${escapeTableHtml(file.changesTitle.trim())}`,
      );
    });
    sections.push("", lines.join("\n").trimEnd());
  }
  return redactOutboundSecrets(sections.join("\n").trimEnd());
}

export function prBodyHasDescriptionReviewMap(body: string | null | undefined): boolean {
  const agentBlock = extractAgentDescriptionBlock(body);
  return Boolean(agentBlock?.includes(DESCRIPTION_REVIEW_MAP_HEADING));
}

export type DescriptionPublishPlan = {
  readonly title: string;
  readonly body: string;
  readonly titleUpdated: boolean;
  readonly bodyUpdated: boolean;
};

export function planDescriptionPublish(params: {
  readonly cfg: Pick<Config, "features">;
  readonly pullRequest: Pick<PullRequestForFileList, "title" | "body">;
  readonly resource: PrResource;
  readonly payload: DescriptionPayload;
  readonly operationMarker?: string;
}): DescriptionPublishPlan {
  const { pullRequest, payload, operationMarker } = params;
  const agentBlock = renderDescriptionAgentBlock(payload, params.resource);
  const body = mergeDescriptionIntoPrBody({
    currentBody: pullRequest.body,
    agentBlock: operationMarker == null ? agentBlock : `${agentBlock}\n${operationMarker}`,
  });
  const currentTitle = pullRequest.title;
  const titleRewrite = params.cfg.features.titleRewrite;
  const title = titleRewrite ? payload.title.trim() : currentTitle;
  return {
    title,
    body,
    titleUpdated: titleRewrite && title !== currentTitle,
    bodyUpdated: body !== (pullRequest.body ?? ""),
  };
}
