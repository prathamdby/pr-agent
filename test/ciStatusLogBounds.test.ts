import { afterEach, describe, expect, it, vi } from "vitest";
import { downloadActionsJobLogs } from "../src/github/ciStatus.ts";

const MAX_BYTES = 2 * 1024 * 1024;

function encoded(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("downloadActionsJobLogs bounds", () => {
  it("caps downloaded bytes from a streaming body at 2 MiB", async () => {
    let pulls = 0;
    let canceled = false;
    const chunk = encoded("x".repeat(256 * 1024));
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > 20) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
      cancel() {
        canceled = true;
      },
    });
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) => new Response(body, { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await downloadActionsJobLogs("ghs_token", "o", "r", 9);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(new TextEncoder().encode(result.text).byteLength).toBe(MAX_BYTES);
    }
    expect(canceled || pulls <= 10).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("https://api.github.com/repos/o/r/actions/jobs/9/logs");
    expect(init).toMatchObject({ redirect: "manual" });
    expect(init?.headers).toMatchObject({ Authorization: "Bearer ghs_token" });
  });

  it("follows an allowlisted HTTPS redirect without forwarding Authorization", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: {
            location: "https://pipelines.actions.githubusercontent.com/blob/123?token=abc",
          },
        }),
      )
      .mockResolvedValueOnce(new Response("hello log", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(downloadActionsJobLogs("ghs_token", "o", "r", 9)).resolves.toEqual({
      ok: true,
      text: "hello log",
    });
    const secondInit = fetchMock.mock.calls[1]?.[1];
    expect(secondInit?.headers).not.toHaveProperty("Authorization");
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ redirect: "manual" });
  });

  it.each([
    "http://pipelines.actions.githubusercontent.com/blob/123",
    "https://evil.example.com/blob/123",
    "https://github.com.evil.example.com/blob/123",
    "https://user:pass@pipelines.actions.githubusercontent.com/blob/123",
  ])("rejects an untrusted redirect target %s and never fetches it", async (location) => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 302, headers: { location } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(downloadActionsJobLogs("ghs_token", "o", "r", 9)).rejects.toThrow(
      /redirect target/i,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("accepts an allowlisted Azure blob redirect", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: {
            location: "https://productionresultssa1.blob.core.windows.net/logs/job?sv=1",
          },
        }),
      )
      .mockResolvedValueOnce(new Response("azure log", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(downloadActionsJobLogs("ghs_token", "o", "r", 9)).resolves.toEqual({
      ok: true,
      text: "azure log",
    });
    expect(fetchMock.mock.calls[1]?.[1]?.headers).not.toHaveProperty("Authorization");
  });

  it("aborts a hanging log stream at the wall-clock timeout", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const pending = downloadActionsJobLogs("ghs_token", "o", "r", 9).catch(
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(15_000);
    const error = await pending;
    expect(error).toMatchObject({ name: "TimeoutError" });
    expect(String(error instanceof Error ? error.message : error)).toMatch(/timed out/i);
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  });

  it("maps 403 permission denial to actions_permission and 404 to empty", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response("Resource not accessible by integration", { status: 403 }),
      )
      .mockResolvedValueOnce(new Response("Not Found", { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(downloadActionsJobLogs("ghs_token", "o", "r", 9)).resolves.toEqual({
      ok: false,
      reason: "actions_permission",
    });
    await expect(downloadActionsJobLogs("ghs_token", "o", "r", 9)).resolves.toEqual({
      ok: false,
      reason: "empty",
    });
  });
});
