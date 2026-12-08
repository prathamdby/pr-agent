const FLOWCHART_HEADER = /^(flowchart|graph)\s+(LR|RL|TB|BT|TD)\s*$/i;
const MERMAID_FENCE_START = /^```mermaid[ \t]*$/;
const CODE_FENCE_LINE = /^\s*(?:`{3,}|~{3,})/;
export const MAX_MERMAID_NODES = 12;
const UNQUOTED_LABEL_NEEDS_QUOTES = /[`/()]/;

export const MERMAID_VALIDATION_CODES = [
  "incomplete-fence",
  "empty",
  "header",
  "backtick",
  "html",
  "directive",
  "label-leading-slash",
  "label-slash",
  "label-parens",
  "node-limit",
  "missing-edge",
] as const;
export type MermaidValidationCode = (typeof MERMAID_VALIDATION_CODES)[number];

export type MermaidValidationIssue = {
  readonly code: MermaidValidationCode;
  readonly line: number;
  readonly nodes?: number;
};

const INCOMPLETE_FENCE_ISSUE: MermaidValidationIssue = { code: "incomplete-fence", line: 1 };

export function extractMermaidDiagramBody(diagram: string) {
  const [opening, ...lines] = diagram.trim().split(/\r?\n/);
  if (!MERMAID_FENCE_START.test(opening ?? "") || lines.pop()?.trim() !== "```") return null;
  if (lines.some((line) => CODE_FENCE_LINE.test(line))) return null;
  return lines.join("\n").trim();
}

function quoteLabel(label: string) {
  const escaped = label.replace(/`/g, "").replace(/"/g, "'");
  return `["${escaped}"]`;
}

export function repairMermaidNodeLabels(line: string) {
  return line.replace(/(\b[A-Za-z][\w-]*)\[([^\]]+)\]/g, (match, nodeId: string, label: string) => {
    const inner = label.trim();
    if (inner.startsWith('"') && inner.endsWith('"')) {
      return match;
    }
    if (inner.startsWith("/") && !inner.endsWith("/")) {
      const text = inner.replace(/^\//, "").trim();
      return `${nodeId}${quoteLabel(text)}`;
    }
    if (inner.startsWith("/") && inner.endsWith("/") && inner.length > 2) {
      const text = inner.slice(1, -1).trim();
      return `${nodeId}${quoteLabel(text)}`;
    }
    if (UNQUOTED_LABEL_NEEDS_QUOTES.test(inner)) {
      return `${nodeId}${quoteLabel(inner)}`;
    }
    return match;
  });
}

export function sanitizeMermaidDiagram(diagramRaw: string) {
  const diagram = diagramRaw.trim();
  const body = extractMermaidDiagramBody(diagram) ?? extractMermaidDiagramBody(diagram + "\n```");
  if (body === null) return diagram;
  const repaired = body
    .split("\n")
    .map((line) =>
      repairMermaidNodeLabels(line).replace(
        /\["([^"]*?)"\]/g,
        (_match, label: string) => `["${label.replace(/`/g, "")}"]`,
      ),
    )
    .join("\n");
  return ["```mermaid", repaired, "```"].join("\n");
}

function validateMermaidDiagramBody(body: string) {
  const issues: MermaidValidationIssue[] = [];
  const lines = body.split("\n").filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    issues.push({ code: "empty", line: 1 });
    return issues;
  }

  const header = lines[0]?.trim() ?? "";
  if (!FLOWCHART_HEADER.test(header)) {
    issues.push({ code: "header", line: 1 });
  }

  if (body.includes("`")) {
    issues.push({ code: "backtick", line: 1 });
  }
  if (/<(?:[!?]|\/?[A-Za-z])/.test(body)) {
    issues.push({ code: "html", line: 1 });
  }
  if (/%%\s*\{|(?:^|;)\s*click(?:\s|$)/im.test(body)) {
    issues.push({ code: "directive", line: 1 });
  }

  let nodeCount = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const lineNo = i + 1;
    if (lineNo === 1) continue;

    const bracketLabels = line.matchAll(/(\b[A-Za-z][\w-]*)\[([^\]]+)\]/g);
    for (const match of bracketLabels) {
      nodeCount++;
      const label = (match[2] ?? "").trim();
      if (label.startsWith('"') && label.endsWith('"')) continue;
      if (label.startsWith("/") && !label.endsWith("/")) {
        issues.push({ code: "label-leading-slash", line: lineNo });
      } else if (label.includes("/")) {
        issues.push({ code: "label-slash", line: lineNo });
      }
      if (/[()]/.test(label)) {
        issues.push({ code: "label-parens", line: lineNo });
      }
    }
  }

  if (nodeCount > MAX_MERMAID_NODES) {
    issues.push({ code: "node-limit", line: 1, nodes: nodeCount });
  }

  const edgeCount = (body.match(/-->/g) ?? []).length;
  if (edgeCount === 0 && nodeCount > 0) {
    issues.push({ code: "missing-edge", line: 1, nodes: nodeCount });
  }

  return issues;
}

export function validateSanitizedMermaidFence(sanitizedFence: string) {
  const body = extractMermaidDiagramBody(sanitizedFence);
  return body === null ? [INCOMPLETE_FENCE_ISSUE] : validateMermaidDiagramBody(body);
}
