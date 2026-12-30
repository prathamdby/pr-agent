import { describe, expect, it } from "vitest";
import {
  commentMentionsBot,
  isReviewForceCommand,
  parseAskQuestionResult,
  parseDismissCommand,
  parseSlashCommand,
  stripBotMentions,
  stripMarkdownForCommands,
} from "../src/commands/parseCommand.ts";

describe("parseSlashCommand", () => {
  it("parses first non-empty line command", () => {
    expect(parseSlashCommand("/review please")).toBe("review");
    expect(parseSlashCommand("/review-security")).toBe("review-security");
    expect(parseSlashCommand("/review-quality")).toBe("review-quality");
    expect(parseSlashCommand("/review-tests")).toBe("review-tests");
    expect(parseSlashCommand(" \n/help")).toBe("help");
    expect(parseSlashCommand(" \r\n/ask question\n/review")).toBe("ask");
  });

  it("is case-sensitive for token", () => {
    expect(parseSlashCommand("/Review")).toBe(null);
  });

  it("returns null when no command", () => {
    expect(parseSlashCommand("hello")).toBe(null);
    expect(parseSlashCommand("hello\n/review")).toBe(null);
    expect(parseSlashCommand("")).toBe(null);
  });

  it("ignores commands inside markdown code, comments, and blockquotes", () => {
    expect(parseSlashCommand("```\n/review\n```")).toBe(null);
    expect(parseSlashCommand("~~~text\n/review\n~~~")).toBe(null);
    expect(parseSlashCommand("`/review`")).toBe(null);
    expect(parseSlashCommand("<!-- /review -->")).toBe(null);
    expect(parseSlashCommand("> /review")).toBe(null);
    expect(parseSlashCommand("> /review\n/help")).toBe(null);
    expect(parseSlashCommand("> /review\n\n/help")).toBe("help");
    expect(parseSlashCommand("<!-- comment -->\n/review")).toBe("review");
    expect(parseSlashCommand("```\n/ask hidden\n```\n/describe")).toBe("describe");
    expect(parseSlashCommand("unclosed\n~~~\n/review")).toBe(null);
  });

  it("preserves inline code inside an ask question", () => {
    expect(parseAskQuestionResult("/ask what does `foo` do?")).toEqual({
      kind: "ok",
      question: "what does `foo` do?",
    });
    expect(parseAskQuestionResult("`/ask what?`")).toEqual({ kind: "not_ask" });
    expect(parseAskQuestionResult("```\n/ask hidden\n```")).toEqual({ kind: "not_ask" });
  });

  it("parses explicit dismiss commands", () => {
    expect(parseDismissCommand("/dismiss f_0123456789ABCDEFGHJKMNPQRSTVWXYZ")).toEqual({
      kind: "ok",
      findingId: "f_0123456789ABCDEFGHJKMNPQRSTVWXYZ",
    });
    expect(parseDismissCommand("\n/dismiss finding-123")).toEqual({
      kind: "ok",
      findingId: "finding-123",
    });
    expect(parseDismissCommand("/review")).toEqual({ kind: "not_dismiss" });
    expect(parseDismissCommand("/dismiss")).toEqual({ kind: "missing_finding_id" });
    expect(parseDismissCommand("/dismiss   ")).toEqual({ kind: "missing_finding_id" });
    expect(parseDismissCommand("/dismiss `finding-1`")).toEqual({ kind: "missing_finding_id" });
    expect(parseDismissCommand("> /dismiss finding-1")).toEqual({ kind: "not_dismiss" });
    expect(parseDismissCommand("<!-- /dismiss finding-1 -->")).toEqual({ kind: "not_dismiss" });
    expect(parseDismissCommand("/dismiss bad/id")).toEqual({ kind: "missing_finding_id" });
  });
});

describe("isReviewForceCommand", () => {
  it("matches /review force on the first non-empty line", () => {
    expect(isReviewForceCommand("/review force")).toBe(true);
    expect(isReviewForceCommand("/review  force")).toBe(true);
    expect(isReviewForceCommand("/review\tforce")).toBe(true);
    expect(isReviewForceCommand("/review force and check auth")).toBe(true);
    expect(isReviewForceCommand(" \n/review force")).toBe(true);
    expect(isReviewForceCommand("/review force\nmore context")).toBe(true);
  });

  it("pins whitespace boundaries around the tokens", () => {
    expect(isReviewForceCommand("   /review force")).toBe(false);
    expect(isReviewForceCommand("\t/review force")).toBe(false);
    expect(isReviewForceCommand("/review force ")).toBe(true);
    expect(isReviewForceCommand("/review force\t")).toBe(true);
    expect(isReviewForceCommand("/review force\n")).toBe(true);
  });

  it("rejects non-force and non-review text", () => {
    expect(isReviewForceCommand("/review")).toBe(false);
    expect(isReviewForceCommand("/review please")).toBe(false);
    expect(isReviewForceCommand("/review forse")).toBe(false);
    expect(isReviewForceCommand("/review forcefully")).toBe(false);
    expect(isReviewForceCommand("/review Force")).toBe(false);
    expect(isReviewForceCommand("/reviewer force")).toBe(false);
    expect(isReviewForceCommand("hello\n/review force")).toBe(false);
    expect(isReviewForceCommand("")).toBe(false);
    expect(isReviewForceCommand("> /review force")).toBe(false);
    expect(isReviewForceCommand("```\n/review force\n```")).toBe(false);
    expect(isReviewForceCommand("/review `force`")).toBe(false);
  });
});

describe("markdown-aware bot mentions", () => {
  const botLogin = "pr-agent[bot]";

  it("ignores mentions in code, comments, blockquotes, and email addresses", () => {
    expect(commentMentionsBot("contact foo@pr-agent.com", "pr-agent")).toBe(false);
    expect(commentMentionsBot("mail foo@pr-agent.hello", "pr-agent")).toBe(false);
    expect(commentMentionsBot("`@pr-agent[bot] why?`", botLogin)).toBe(false);
    expect(commentMentionsBot("```\n@pr-agent[bot] why?\n```", botLogin)).toBe(false);
    expect(commentMentionsBot("<!-- @pr-agent[bot] -->", botLogin)).toBe(false);
    expect(commentMentionsBot("> @pr-agent[bot] why?", botLogin)).toBe(false);
    expect(commentMentionsBot("hey @pr-agent[bot] why?", botLogin)).toBe(true);
  });

  it("strips only visible mentions", () => {
    expect(stripBotMentions("`@pr-agent[bot]` why @pr-agent[bot] explain", botLogin)).toBe(
      "`@pr-agent[bot]` why explain",
    );
    expect(stripBotMentions("mail foo@pr-agent.com", "pr-agent")).toBe("mail foo@pr-agent.com");
  });
});

describe("blockquote lazy continuations", () => {
  it("masks lazy continuation lines until a blank line", () => {
    expect(parseSlashCommand("> Example command:\n/cancel")).toBe(null);
    expect(parseSlashCommand("> Example command:\n/cancel\n/help")).toBe(null);
    expect(parseSlashCommand("> Example command:\n\n/cancel")).toBe("cancel");
    expect(parseDismissCommand("> Example:\n/dismiss f_0123456789ABCDEFGHJKMNPQRSTVWXYZ")).toEqual({
      kind: "not_dismiss",
    });
  });

  it("ends blockquote masking at a new block construct", () => {
    expect(stripMarkdownForCommands("> quoted\n- item\n/review")).toContain("- item");
    expect(stripMarkdownForCommands("> quoted\n- item\n/review")).toContain("/review");
    expect(stripMarkdownForCommands("> quoted\n# heading\n/review")).toContain("# heading");
    expect(stripMarkdownForCommands("> quoted\n```\ncode\n```\n/review")).toContain("/review");
  });

  it("masks indented blockquote markers too", () => {
    expect(stripMarkdownForCommands("   > /review\n/cancel").trim()).toBe("");
    expect(parseSlashCommand("   > /review")).toBe(null);
  });
});
