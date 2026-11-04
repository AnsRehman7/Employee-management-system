import { afterEach, describe, expect, it, vi } from "vitest";
import { api, formatApiError, setAuthTokenProvider } from "./api";

const response = ({ body = {}, headers = {}, status = 200 }) => ({
  headers: { get: (name) => headers[name.toLowerCase()] || null },
  json: async () => body,
  ok: status >= 200 && status < 300,
  status,
});

describe("API client", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setAuthTokenProvider(async () => null);
  });

  it("refreshes an expired Firebase token once", async () => {
    const tokenProvider = vi.fn(async ({ forceRefresh }) => (forceRefresh ? "fresh-token" : "old-token"));
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response({ body: { error: { message: "Expired" } }, status: 401 }))
      .mockResolvedValueOnce(response({ body: { data: { task: { id: "task-1" } } } }));
    setAuthTokenProvider(tokenProvider);
    vi.stubGlobal("fetch", fetchMock);

    await expect(api.getTask("task-1")).resolves.toEqual({ task: { id: "task-1" } });
    expect(tokenProvider).toHaveBeenLastCalledWith({ forceRefresh: true });
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe("Bearer fresh-token");
  });

  it("preserves validation details and request IDs", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({
          body: { error: { details: { title: ["Title is required."] }, message: "Validation failed." } },
          headers: { "x-request-id": "request-123" },
          status: 400,
        }),
      ),
    );

    await expect(api.createTask({})).rejects.toMatchObject({
      details: { title: ["Title is required."] },
      message: "Validation failed.",
      requestId: "request-123",
      status: 400,
    });
  });

  it("adds a log reference to server errors, but not to the person's own mistakes", () => {
    const serverError = Object.assign(new Error("Internal server error."), {
      requestId: "6c325b2a-c904-4b2c-bce2-1196ce5e07b5",
      status: 500,
    });
    expect(formatApiError(serverError)).toBe("Internal server error. (Reference: 6c325b2a)");

    const conflict = Object.assign(new Error("A record with this email already exists."), {
      requestId: "abc",
      status: 409,
    });
    expect(formatApiError(conflict)).toBe("A record with this email already exists.");
  });
});
