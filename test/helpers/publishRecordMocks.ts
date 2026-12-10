import { vi } from "vitest";

export function createPublishRecordReadMock() {
  return {
    claimSummaryCommentCreation: vi.fn(async () => true),
    getProgressCommentOwner: vi.fn(async () => null),
    getReviewCheckRunGithubId: vi.fn(async () => 111),
    getProgressCommentRevision: vi.fn(async () => null),
    getProgressStubPostedAtMs: vi.fn(async () => null),
    getSummaryCommentGithubId: vi.fn(async () => null),
    findCompletedPublishRecordId: vi.fn(async () => null),
  };
}

export function createOwnVerdictCloseMock() {
  let selected: unknown;
  return {
    getOwnVerdictCloseRecord: vi.fn(async () => ({
      selected,
      githubId: 111,
      checkApplied: false,
      statusApplied: false,
    })),
    withOwnVerdictClose: vi.fn(
      async (client: unknown, _params: unknown, apply: (client: unknown) => unknown) =>
        apply(client),
    ),
    claimOwnVerdict: vi.fn(async (_client: unknown, params: { selected: unknown }) => {
      selected = params.selected;
      return { selected, githubId: 111, checkApplied: false, statusApplied: false };
    }),
    recordOwnVerdictSurfaceApplied: vi.fn(async () => undefined),
    recordOwnVerdictSurfaceState: vi.fn(async () => undefined),
    getDelegatedOwnVerdictFinish: vi.fn(async () => null),
    hasOwnVerdictSurfaceAcceptance: vi.fn(async () => false),
    hasUnresolvedDelegatedOwnStatus: vi.fn(async () => false),
  };
}
