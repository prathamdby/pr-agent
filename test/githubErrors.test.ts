import { describe, expect, it } from "vitest";
import { AppError } from "../src/errors/appError.ts";
import {
  classifyGithubError,
  githubRequestPath,
  isDuplicateCheckRunCreationError,
  isGithubRateLimitError,
  isSelfPullRequestReviewEventRejection,
  looksLikeGithubError,
} from "../src/github/githubErrors.ts";

describe("isDuplicateCheckRunCreationError", () => {
  it("accepts a structured CheckRun already-exists validation", () => {
    expect(
      isDuplicateCheckRunCreationError({
        status: 422,
        response: {
          data: {
            errors: [{ resource: "CheckRun", code: "already_exists" }],
          },
        },
      }),
    ).toBe(true);
  });

  it("accepts a CheckRun custom duplicate message", () => {
    expect(
      isDuplicateCheckRunCreationError({
        status: 422,
        response: {
          data: {
            errors: [{ resource: "CheckRun", code: "custom", message: "already exists" }],
          },
        },
      }),
    ).toBe(true);
  });

  it("accepts alternate duplicate shapes and rejects unrelated messages", () => {
    expect(
      isDuplicateCheckRunCreationError({
        status: 422,
        errors: [{ resource: "CheckRun", code: "duplicate" }],
      }),
    ).toBe(true);
    expect(
      isDuplicateCheckRunCreationError({
        status: 422,
        data: {
          errors: [{ resource: "CheckRun", code: "custom", message: "DUPLICATE" }],
        },
      }),
    ).toBe(true);
    expect(
      isDuplicateCheckRunCreationError({
        status: 422,
        response: {
          data: {
            errors: [{ resource: "PullRequest", code: "already_exists" }],
          },
        },
      }),
    ).toBe(false);
    expect(
      isDuplicateCheckRunCreationError({
        status: 422,
        response: {
          data: {
            errors: [{ resource: "CheckRun", code: "custom", message: "duplicated" }],
          },
        },
      }),
    ).toBe(false);
  });

  it("rejects bare and unrelated validation failures", () => {
    expect(isDuplicateCheckRunCreationError({ status: 422, message: "already exists" })).toBe(
      false,
    );
    expect(
      isDuplicateCheckRunCreationError({
        status: 422,
        response: {
          data: {
            errors: [{ resource: "CheckRun", code: "invalid", field: "head_sha" }],
          },
        },
      }),
    ).toBe(false);
  });
});

describe("classifyGithubError", () => {
  it("recognizes the typed resolution denial without relying on message text", () => {
    const error = new AppError({
      domain: "github",
      kind: "review_thread_resolution_denied",
      message: "Denied",
      context: { mutationAccepted: false, threadNodeId: "PRRT_1" },
    });
    expect(classifyGithubError(error)).toBe("forbidden");
    expect(looksLikeGithubError(error)).toBe(true);
  });
  it("classifies Resource not accessible by integration as forbidden", () => {
    expect(
      classifyGithubError(
        Object.assign(new Error("Resource not accessible by integration"), { status: 403 }),
      ),
    ).toBe("forbidden");
  });

  it("classifies 401 as auth", () => {
    expect(classifyGithubError(Object.assign(new Error("Bad credentials"), { status: 401 }))).toBe(
      "auth",
    );
  });

  it("classifies 404 as not_found", () => {
    expect(classifyGithubError(Object.assign(new Error("Not Found"), { status: 404 }))).toBe(
      "not_found",
    );
  });

  it("classifies 422 validation as validation", () => {
    expect(
      classifyGithubError(Object.assign(new Error("Validation Failed"), { status: 422 })),
    ).toBe("validation");
  });

  it("classifies GitHub rate limit as rate_limit", () => {
    expect(
      classifyGithubError(Object.assign(new Error("API rate limit exceeded"), { status: 403 })),
    ).toBe("rate_limit");
    expect(
      isGithubRateLimitError(Object.assign(new Error("Too many requests"), { status: 429 })),
    ).toBe(true);
  });

  it("distinguishes secondary rate limits from primary rate limits", () => {
    const secondary = Object.assign(new Error("You have exceeded a secondary rate limit"), {
      status: 403,
    });
    expect(classifyGithubError(secondary)).toBe("secondary_rate_limit");
    expect(isGithubRateLimitError(secondary)).toBe(true);
    expect(
      classifyGithubError(Object.assign(new Error("Abuse detection mechanism"), { status: 403 })),
    ).toBe("secondary_rate_limit");
    expect(isGithubRateLimitError(Object.assign(new Error("Not Found"), { status: 404 }))).toBe(
      false,
    );
  });

  it("classifies HTTP 5xx responses as server_error", () => {
    for (const status of [500, 502, 503, 504]) {
      expect(classifyGithubError(Object.assign(new Error("Upstream failure"), { status }))).toBe(
        "server_error",
      );
    }
    expect(classifyGithubError(new Error("502 Bad Gateway"))).toBe("server_error");
  });

  it("classifies timeout and network transport errors as non-unknown", () => {
    expect(
      classifyGithubError(Object.assign(new Error("connect failed"), { code: "ETIMEDOUT" })),
    ).toBe("timeout");
    const abortError = new Error("The operation was aborted");
    abortError.name = "AbortError";
    expect(classifyGithubError(abortError)).toBe("timeout");
    expect(
      classifyGithubError(Object.assign(new Error("read failed"), { code: "ECONNRESET" })),
    ).toBe("network");
    expect(
      classifyGithubError(Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" })),
    ).toBe("network");
    expect(
      classifyGithubError(Object.assign(new Error("lookup failed"), { code: "ENOTFOUND" })),
    ).toBe("network");
    expect(classifyGithubError(new TypeError("fetch failed"))).toBe("network");
  });

  it("returns unknown for unclassified errors", () => {
    expect(classifyGithubError(new Error("something else"))).toBe("unknown");
  });
});

describe("looksLikeGithubError", () => {
  it("does not infer GitHub identity from HTTP status alone", () => {
    expect(looksLikeGithubError({ status: 403, message: "Forbidden" })).toBe(false);
    expect(
      looksLikeGithubError({
        status: 401,
        request: { url: "https://api.anthropic.com/v1/messages" },
      }),
    ).toBe(false);
  });

  it("recognizes structured GitHub request URLs and response headers", () => {
    expect(
      looksLikeGithubError({
        status: 404,
        request: { url: "https://api.github.com/repos/acme/widgets" },
      }),
    ).toBe(true);
    expect(
      looksLikeGithubError({
        status: 403,
        response: { headers: { "x-github-request-id": "request-id" } },
      }),
    ).toBe(true);
  });

  it("uses the typed domain before ambiguous message text", () => {
    expect(
      looksLikeGithubError(
        new AppError({
          domain: "github",
          kind: "review_check_lookup_incomplete",
          message: "Unexpected response",
        }),
      ),
    ).toBe(true);
    expect(
      looksLikeGithubError(
        new AppError({
          domain: "provider",
          kind: "request_failed",
          message: "GitHub API investigation: insufficient credits",
        }),
      ),
    ).toBe(false);
  });
});

describe("isSelfPullRequestReviewEventRejection", () => {
  it("accepts GitHub 422s for approving or requesting changes on an author PR", () => {
    expect(
      isSelfPullRequestReviewEventRejection({
        status: 422,
        message: "Can not approve your own pull request",
      }),
    ).toBe(true);
    expect(
      isSelfPullRequestReviewEventRejection({
        status: 422,
        response: {
          data: { message: "Can not request changes on your own pull request" },
        },
      }),
    ).toBe(true);
  });

  it("rejects other 422s so empty-body and spam validation stay failures", () => {
    expect(
      isSelfPullRequestReviewEventRejection({
        status: 422,
        message: "Validation Failed",
        response: {
          data: {
            message: "Validation Failed",
            errors: [{ resource: "PullRequestReview", code: "missing_field", field: "body" }],
          },
        },
      }),
    ).toBe(false);
    expect(
      isSelfPullRequestReviewEventRejection({
        status: 403,
        message: "Can not approve your own pull request",
      }),
    ).toBe(false);
  });

  it("walks AppError.cause so a boundary-wrapped 422 still matches", () => {
    const wrapped = new AppError({
      domain: "operation_intent",
      kind: "mutation_failed",
      message: "GitHub mutation failed",
      cause: Object.assign(new Error("Can not approve your own pull request"), { status: 422 }),
    });
    expect(isSelfPullRequestReviewEventRejection(wrapped)).toBe(true);
  });
});

describe("githubRequestPath", () => {
  it("takes the pathname from a structured request URL and drops the query", () => {
    expect(
      githubRequestPath({
        status: 403,
        request: {
          url: "https://api.github.com/repos/acme/widgets/check-runs?access_token=secret",
        },
      }),
    ).toBe("/repos/acme/widgets/check-runs");
  });

  it("accepts a relative request.path and ignores free-text blobs", () => {
    expect(githubRequestPath({ request: { path: "/repos/acme/widgets/contents/.env" } })).toBe(
      "/repos/acme/widgets/contents/.env",
    );
    expect(githubRequestPath({ message: "GET /repos/acme/widgets failed" })).toBeUndefined();
    expect(githubRequestPath({ request: { url: "not a url" } })).toBeUndefined();
  });
});
