import { describe, expect, it, vi, beforeEach } from "vitest";
import * as evlog from "../src/evlog.ts";
import { publishReviewForTest } from "./helpers/reviewPublishTestHelpers.ts";
import { testPublishState } from "./helpers/reviewPublishTestHelpers.ts";
import {
  createPublishReviewTestHarness,
  publishReviewTestBaseParams,
  publishReviewTestPayload,
  type PublishReviewTestHarness,
} from "./helpers/publishReviewTestSetup.ts";
import {
  availableInstallationCapabilities,
  createReviewCapabilityPolicy,
} from "../src/github/installationCapabilities.ts";

vi.mock("../src/agentWork/workItemStateRepository.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/agentWork/workItemStateRepository.ts")>()),
  getWorkItemCore: vi.fn(async () => ({ type: "review", status: "completed" })),
}));

vi.mock("../src/agentWork/publishRecordRepository.ts", async (importOriginal) => {
  const { createPublishRecordReadMock, createOwnVerdictCloseMock } = await import(
    "./helpers/publishReviewTestSetup.ts"
  );
  return {
    ...(await importOriginal<typeof import("../src/agentWork/publishRecordRepository.ts")>()),
    ...createPublishRecordReadMock(),
    ...createOwnVerdictCloseMock(),
  };
});

const payload = publishReviewTestPayload;
let harness: PublishReviewTestHarness;
let baseParams: ReturnType<typeof publishReviewTestBaseParams>;

describe("publishReview labels", () => {
  beforeEach(() => {
    harness = createPublishReviewTestHarness();
    baseParams = publishReviewTestBaseParams(harness);
    vi.clearAllMocks();
  });

  it.each(["denied", "unknown"] as const)(
    "skips eager label reads and category, size, and security synchronization when labels are %s",
    async (access) => {
      const observation = availableInstallationCapabilities({
        appId: 1,
        installationId: 42,
        owner: "o",
        repo: "r",
      });
      Object.assign(harness.surface, {
        capabilities: createReviewCapabilityPolicy({
          ...observation,
          availability: { ...observation.availability, labelsRead: access, labelsWrite: access },
        }),
      });
      await publishReviewForTest({
        ...baseParams,
        publishState: testPublishState(),
        cfg: {
          ...baseParams.cfg,
          features: { ...baseParams.cfg.features, reviewLabels: "size+security" as const },
        },
        payload: {
          ...payload,
          findings: payload.findings.map((finding) => ({
            ...finding,
            category: "security" as const,
          })),
        },
      });
      expect(harness.getLabels).not.toHaveBeenCalled();
      expect(harness.setLabels).not.toHaveBeenCalled();
      expect(harness.upsertProgressComment).toHaveBeenCalled();
    },
  );

  it("skips label sync when reviewLabels mode is off and no category label exists", async () => {
    harness.getLabels.mockResolvedValueOnce(["bug"]);

    await publishReviewForTest({
      ...baseParams,
      publishState: testPublishState(),
      cfg: {
        ...baseParams.cfg,
        features: { ...baseParams.cfg.features, reviewLabels: "off" as const },
      },
    });

    expect(harness.setLabels).not.toHaveBeenCalled();
  });

  it("skips setLabels when exact size label already exists", async () => {
    harness.getLabels.mockResolvedValueOnce(["size:S", "bug"]);

    await publishReviewForTest({
      ...baseParams,
      publishState: testPublishState(),
      cfg: {
        ...baseParams.cfg,
        features: { ...baseParams.cfg.features, reviewLabels: "size" as const },
      },
    });

    expect(harness.setLabels).not.toHaveBeenCalled();
  });

  it("calls setLabels when size matches but security label is stale", async () => {
    harness.getLabels.mockResolvedValueOnce(["size:S", "Possible security concern"]);

    await publishReviewForTest({
      ...baseParams,
      publishState: testPublishState(),
      cfg: {
        ...baseParams.cfg,
        features: { ...baseParams.cfg.features, reviewLabels: "size+security" as const },
      },
      payload: { ...payload, size: "S" },
    });

    expect(harness.setLabels).toHaveBeenCalledWith(["size:S"]);
  });

  it("calls setLabels when size label value changes", async () => {
    harness.getLabels.mockResolvedValueOnce(["size:S", "bug"]);

    await publishReviewForTest({
      ...baseParams,
      publishState: testPublishState(),
      cfg: {
        ...baseParams.cfg,
        features: { ...baseParams.cfg.features, reviewLabels: "size" as const },
      },
      payload: { ...payload, size: "L" },
    });

    expect(harness.setLabels).toHaveBeenCalledWith(["bug", "size:L"]);
  });

  it("syncs the size label for a recognized legacy mode", async () => {
    harness.getLabels.mockResolvedValueOnce(["size:M", "bug"]);

    await publishReviewForTest({
      ...baseParams,
      mode: "review-quality",
      publishState: testPublishState(),
      cfg: {
        ...baseParams.cfg,
        features: { ...baseParams.cfg.features, reviewLabels: "size" as const },
      },
      payload: { ...payload, size: "L" },
    });

    expect(harness.setLabels).toHaveBeenCalledWith(["bug", "size:L"]);
  });

  it("preserves every unmanaged label on replace-all sync", async () => {
    const pageOneExtras = Array.from({ length: 30 }, (_, i) => `extra-${i + 1}`);
    const pageTwoExtras = ["must-preserve-page-two", "also-preserve-page-two"];
    harness.getLabels.mockResolvedValueOnce(["size:XS", ...pageOneExtras, ...pageTwoExtras]);

    await publishReviewForTest({
      ...baseParams,
      publishState: testPublishState(),
      cfg: {
        ...baseParams.cfg,
        features: { ...baseParams.cfg.features, reviewLabels: "size" as const },
      },
      payload: { ...payload, size: "S" },
    });

    expect(harness.setLabels).toHaveBeenCalledWith(
      expect.arrayContaining([...pageOneExtras, ...pageTwoExtras, "size:S"]),
    );
    const nextLabels = harness.setLabels.mock.calls[0]?.[0] ?? [];
    expect(nextLabels).toHaveLength(pageOneExtras.length + pageTwoExtras.length + 1);
    expect(nextLabels).not.toContain("size:XS");
  });

  it("does not fail publish when label sync throws", async () => {
    harness.setLabels.mockRejectedValueOnce(new Error("labels forbidden"));

    await expect(
      publishReviewForTest({
        ...baseParams,
        publishState: testPublishState(),
        cfg: {
          ...baseParams.cfg,
          features: { ...baseParams.cfg.features, reviewLabels: "size" as const },
        },
      }),
    ).resolves.toBeUndefined();

    expect(harness.upsertProgressComment).toHaveBeenCalled();
  });

  it.each([
    {
      name: "string",
      rejection: "labels exploded",
      message: "listPullRequestLabels returned non-array: labels exploded",
    },
    {
      name: "Error",
      rejection: new Error("labels forbidden"),
      message: "labels forbidden",
    },
  ])(
    "does not fail publish when label listing rejects with $name",
    async ({ rejection, message }) => {
      const warnSpy = vi.spyOn(evlog, "logWarn").mockImplementation(() => {});
      harness.getLabels.mockRejectedValueOnce(rejection);

      await expect(
        publishReviewForTest({
          ...baseParams,
          publishState: testPublishState(),
          cfg: {
            ...baseParams.cfg,
            features: { ...baseParams.cfg.features, reviewLabels: "size" as const },
          },
        }),
      ).resolves.toBeUndefined();

      expect(harness.upsertProgressComment).toHaveBeenCalled();
      expect(harness.setLabels).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith("review_labels_fetch_failed", {
        mode: "review",
        owner: "o",
        repo: "r",
        pr: 1,
        message,
      });
      warnSpy.mockRestore();
    },
  );
});
