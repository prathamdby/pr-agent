import { describe, expect, it } from "vitest";
import {
  prBodyHasDescriptionReviewMap,
  renderDescriptionAgentBlock,
} from "../src/agent/description/descriptionRender.ts";
import { sanitizeMermaidDiagram } from "../src/agent/description/descriptionRender.ts";
import { DESCRIPTION_AGENT_HEADER, DESCRIPTION_REVIEW_MAP_HEADING } from "../src/settings/index.ts";

const RENDER_CTX = { owner: "acme", repo: "widgets", prNumber: 42 };

describe("descriptionRender", () => {
  it("sanitizes mermaid fences", () => {
    const raw = '```mermaid\nflowchart LR\n  A["`x`"] --> B["y"]\n';
    const out = sanitizeMermaidDiagram(raw);
    expect(out.endsWith("```")).toBe(true);
    expect(out).not.toContain("`x`");
  });

  it("renders agent block with header and type", () => {
    const body = renderDescriptionAgentBlock(
      {
        title: "ignored in render",
        type: ["Enhancement"],
        description: "- Main change",
      },
      RENDER_CTX,
    );
    expect(body.startsWith(DESCRIPTION_AGENT_HEADER)).toBe(true);
    expect(body).toContain("### PR Type");
    expect(body).toContain("Enhancement");
    expect(body).not.toContain(DESCRIPTION_REVIEW_MAP_HEADING);
  });

  it("omits review map section when prFiles is empty or absent", () => {
    const body = renderDescriptionAgentBlock(
      {
        title: "t",
        type: ["Enhancement"],
        description: "- Main",
        prFiles: [],
      },
      RENDER_CTX,
    );
    expect(body).not.toContain(DESCRIPTION_REVIEW_MAP_HEADING);
    expect(body).not.toContain("<details>");
  });

  it("renders read-first map as a flat ordered list with escaped path links", () => {
    const body = renderDescriptionAgentBlock(
      {
        title: "t",
        type: ["Enhancement"],
        description: "- Main",
        prFiles: [
          {
            filename: "src/a.ts",
            changesTitle: "Auth boundary risk",
          },
          {
            filename: "src/b.ts",
            changesTitle: "Data path for the new flow",
          },
        ],
      },
      RENDER_CTX,
    );
    expect(body).toContain(DESCRIPTION_REVIEW_MAP_HEADING);
    expect(body).toContain('1. <a href="https://github.com/acme/widgets/pull/42/files#diff-');
    expect(body).toContain("<code>src/a.ts</code></a>: Auth boundary risk");
    expect(body).toContain("<code>src/b.ts</code></a>: Data path for the new flow");
    expect(body).not.toContain("<details>");
    expect(body).not.toContain("<summary>");
    expect(body).not.toContain("File Walkthrough");
  });

  it("escapes HTML-sensitive characters in map path and reason", () => {
    const body = renderDescriptionAgentBlock(
      {
        title: "t",
        type: ["Enhancement"],
        description: "- Main",
        prFiles: [
          {
            filename: "src/<script>.ts",
            changesTitle: 'Break <b>html</b> & "quotes"',
          },
        ],
      },
      RENDER_CTX,
    );
    expect(body).toContain("<code>src/&lt;script&gt;.ts</code>");
    expect(body).toContain('Break &lt;b&gt;html&lt;/b&gt; &amp; "quotes"');
    expect(body).not.toContain("<script>");
    expect(body).not.toContain("<b>html</b>");
  });

  it("renders visuals as fences after description bullets and before review map", () => {
    const mermaid = ["```mermaid", "flowchart LR", '  A["Start"] --> B["End"]', "```"].join("\n");
    const body = renderDescriptionAgentBlock(
      {
        title: "t",
        type: ["Enhancement"],
        description: "- Main change",
        visuals: [
          { kind: "call_tree", content: "```html\n<script>alert(1)</script>\n```" },
          { kind: "mermaid", content: mermaid, language: "mermaid" },
        ],
        prFiles: [{ filename: "src/a.ts", changesTitle: "Auth boundary risk" }],
      },
      RENDER_CTX,
    );
    const descriptionIndex = body.indexOf("- Main change");
    const callTreeIndex = body.indexOf("```text");
    const mermaidIndex = body.indexOf("```mermaid");
    const mapIndex = body.indexOf(DESCRIPTION_REVIEW_MAP_HEADING);
    expect(descriptionIndex).toBeGreaterThan(-1);
    expect(callTreeIndex).toBeGreaterThan(descriptionIndex);
    expect(mermaidIndex).toBeGreaterThan(callTreeIndex);
    expect(mapIndex).toBeGreaterThan(mermaidIndex);
    expect(body).not.toContain("### Changes Diagram");
    expect(body).not.toContain("```html");
    expect(body).toContain("<script>alert(1)</script>");
    expect(body).toContain("```mermaid\nflowchart LR");
  });

  it("ignores legacy label and changesSummary in map render", () => {
    const body = renderDescriptionAgentBlock(
      {
        title: "t",
        type: ["Enhancement"],
        description: "- Main",
        prFiles: [
          {
            filename: "src/agentWork/intake/planner.ts",
            changesTitle: "Intake mapping is the core change",
            changesSummary: "- `planner.ts`: pure function",
            label: "enhancement",
          },
        ],
      },
      RENDER_CTX,
    );
    expect(body).toContain(DESCRIPTION_REVIEW_MAP_HEADING);
    expect(body).toContain("Intake mapping is the core change");
    expect(body).not.toContain("pure function");
    expect(body).not.toContain("Enhancement (1 file");
  });
});

describe("prBodyHasDescriptionReviewMap", () => {
  it("is true only when the agent block includes the review map heading", () => {
    expect(prBodyHasDescriptionReviewMap(null)).toBe(false);
    expect(prBodyHasDescriptionReviewMap(`${DESCRIPTION_AGENT_HEADER}\n\n### PR Type`)).toBe(false);
    expect(
      prBodyHasDescriptionReviewMap(
        `<!-- PR_AGENT_DESCRIPTION_BEGIN -->\n${DESCRIPTION_AGENT_HEADER}\n\n${DESCRIPTION_REVIEW_MAP_HEADING}\n\n1. path\n<!-- PR_AGENT_DESCRIPTION_END -->`,
      ),
    ).toBe(true);
  });
});
