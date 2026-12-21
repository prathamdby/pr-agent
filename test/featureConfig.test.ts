import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_FEATURE_ASK,
  DEFAULT_FEATURE_COMMIT_STATUS,
  DEFAULT_FEATURE_DESCRIBE,
  DEFAULT_FEATURE_REVIEW,
  DEFAULT_FEATURE_REVIEW_CADENCE,
  DEFAULT_FEATURE_REVIEW_LABELS,
  DEFAULT_FEATURE_TITLE_REWRITE,
  DEFAULT_FEATURE_TRIAGE,
  DEFAULT_FEATURE_VERIFICATION,
} from "../src/settings/index.ts";
import { loadConfigWithBaseEnv as load } from "./helpers/config.ts";

describe("feature config", () => {
  const saved = { ...process.env };

  afterEach(() => {
    process.env = { ...saved };
    vi.restoreAllMocks();
  });

  it("defaults features to current behavior", async () => {
    const cfg = await load({});
    expect(cfg.features).toEqual({
      review: DEFAULT_FEATURE_REVIEW,
      reviewCadence: DEFAULT_FEATURE_REVIEW_CADENCE,
      describe: DEFAULT_FEATURE_DESCRIBE,
      verification: DEFAULT_FEATURE_VERIFICATION,
      ask: DEFAULT_FEATURE_ASK,
      triage: DEFAULT_FEATURE_TRIAGE,
      reviewLabels: DEFAULT_FEATURE_REVIEW_LABELS,
      commitStatus: DEFAULT_FEATURE_COMMIT_STATUS,
      titleRewrite: DEFAULT_FEATURE_TITLE_REWRITE,
    });
  });

  it("parses explicit modes", async () => {
    const cfg = await load({
      FEATURE_DESCRIBE: "off",
      FEATURE_ASK: "off",
      FEATURE_REVIEW_LABELS: "size+security",
      FEATURE_COMMIT_STATUS: "true",
    });
    expect(cfg.features.describe).toBe("off");
    expect(cfg.features.ask).toBe("off");
    expect(cfg.features.reviewLabels).toBe("size+security");
    expect(cfg.features.commitStatus).toBe(true);
  });

  it("rejects invalid modes", async () => {
    await expect(load({ FEATURE_REVIEW: "off" })).rejects.toThrow(/FEATURE_REVIEW/);
    await expect(load({ FEATURE_TITLE_REWRITE: "yes" })).rejects.toThrow(/FEATURE_TITLE_REWRITE/);
    await expect(load({ FEATURE_REVIEW_CADENCE: "burst" })).rejects.toThrow(/once.*every_push/);
    await expect(
      load({ FEATURE_REVIEW: "manual", FEATURE_REVIEW_CADENCE: "every_push" }),
    ).rejects.toThrow(/FEATURE_REVIEW_CADENCE[\s\S]*FEATURE_REVIEW/);
  });

  it("readStrictBoolean error includes allowed values", async () => {
    await expect(load({ FEATURE_COMMIT_STATUS: "1" })).rejects.toThrow(
      /FEATURE_COMMIT_STATUS.*true.*false/,
    );
    await expect(load({ FEATURE_TITLE_REWRITE: "yes" })).rejects.toThrow(
      /FEATURE_TITLE_REWRITE.*true.*false/,
    );
  });
});
