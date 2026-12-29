import { beforeEach, describe, expect, it, vi } from "vitest";

const apiFetchMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api", () => ({
  apiFetch: apiFetchMock,
}));

import {
  ApiError,
  TimeoutError,
  apiGetJson,
  apiSend,
  apiSendJson,
  parseErrorPayload,
} from "./api-client";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// Assert the rejected value is an actual `ApiError` instance
// (not just a plain object that happens to match message/status).
// `toThrow` / `rejects.toEqual(objectContaining(...))` only check
// shape; this helper additionally enforces `instanceof ApiError`
// and `name === "ApiError"`, which is what callers rely on (see
// `apps/web/src/app/[locale]/admin/page.tsx:266`).
function expectApiError(
  promise: Promise<unknown>,
  expected: { message: string; status: number },
): Promise<ApiError> {
  return promise.then(
    (value) => {
      throw new Error(
        `Expected promise to reject with ApiError(${expected.status}, ${expected.message}), but it resolved with ${JSON.stringify(value)}`,
      );
    },
    (err: unknown) => {
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({
        name: "ApiError",
        message: expected.message,
        status: expected.status,
      });
      return err as ApiError;
    },
  );
}

describe("api-client error normalization", () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  it("joins string arrays from payload.message into a safe ApiError message", async () => {
    apiFetchMock.mockResolvedValue(
      jsonResponse(400, { message: ["first issue", "second issue"] }),
    );

    await expectApiError(apiGetJson("/test"), {
      message: "first issue, second issue",
      status: 400,
    });
  });

  it("returns a non-empty string message as-is", async () => {
    apiFetchMock.mockResolvedValue(
      jsonResponse(422, { message: "validation failed" }),
    );

    await expectApiError(apiGetJson("/test"), {
      message: "validation failed",
      status: 422,
    });
  });

  it("falls back when payload.message is an empty string", async () => {
    apiFetchMock.mockResolvedValue(jsonResponse(400, { message: "" }));

    await expectApiError(apiGetJson("/test"), {
      message: "Request failed with status 400",
      status: 400,
    });
  });

  it("falls back when payload.message is an empty array", async () => {
    apiFetchMock.mockResolvedValue(jsonResponse(400, { message: [] }));

    await expectApiError(apiGetJson("/test"), {
      message: "Request failed with status 400",
      status: 400,
    });
  });

  it("falls back when payload.message is a mixed array (non-string items)", async () => {
    apiFetchMock.mockResolvedValue(
      jsonResponse(400, { message: ["ok", 42, true] }),
    );

    await expectApiError(apiGetJson("/test"), {
      message: "Request failed with status 400",
      status: 400,
    });
  });

  it("falls back when payload.message is a number", async () => {
    apiFetchMock.mockResolvedValue(jsonResponse(400, { message: 42 }));

    await expectApiError(apiGetJson("/test"), {
      message: "Request failed with status 400",
      status: 400,
    });
  });

  it("falls back when payload.message is null", async () => {
    apiFetchMock.mockResolvedValue(jsonResponse(400, { message: null }));

    await expectApiError(apiGetJson("/test"), {
      message: "Request failed with status 400",
      status: 400,
    });
  });

  it("falls back when payload is a bare string (no message field)", async () => {
    apiFetchMock.mockResolvedValue(jsonResponse(500, "boom"));

    await expectApiError(apiGetJson("/test"), {
      message: "boom",
      status: 500,
    });
  });

  it("falls back when payload is a bare number", async () => {
    apiFetchMock.mockResolvedValue(jsonResponse(500, 42));

    await expectApiError(apiGetJson("/test"), {
      message: "Request failed with status 500",
      status: 500,
    });
  });

  it("falls back when payload is an empty string", async () => {
    apiFetchMock.mockResolvedValue(jsonResponse(500, ""));

    await expectApiError(apiGetJson("/test"), {
      message: "Request failed with status 500",
      status: 500,
    });
  });

  it("falls back when payload is null", async () => {
    apiFetchMock.mockResolvedValue(jsonResponse(500, null));

    await expectApiError(apiGetJson("/test"), {
      message: "Request failed with status 500",
      status: 500,
    });
  });

  it("falls back when the response body is not JSON", async () => {
    apiFetchMock.mockResolvedValue(
      new Response("<html>502 Bad Gateway</html>", {
        status: 502,
        headers: { "Content-Type": "text/html" },
      }),
    );

    await expectApiError(apiGetJson("/test"), {
      message: "Request failed with status 502",
      status: 502,
    });
  });

  it("falls back when payload.error.message is not a string", async () => {
    apiFetchMock.mockResolvedValue(
      jsonResponse(500, { error: { message: { nested: true } } }),
    );

    await expectApiError(apiGetJson("/test"), {
      message: "Request failed with status 500",
      status: 500,
    });
  });

  it("trims whitespace-only string messages to fallback", async () => {
    apiFetchMock.mockResolvedValue(jsonResponse(400, { message: "   " }));

    await expectApiError(apiGetJson("/test"), {
      message: "Request failed with status 400",
      status: 400,
    });
  });

  it("forwards signal, credentials, and token when options object is passed to apiGetJson", async () => {
    const controller = new AbortController();
    apiFetchMock.mockResolvedValue(
      jsonResponse(200, { success: true, data: { ok: true } }),
    );

    const data = await apiGetJson<{ ok: boolean }>("/test", {
      token: "tok-1",
      signal: controller.signal,
      credentials: "include",
    });

    expect(data).toEqual({ ok: true });
    expect(apiFetchMock).toHaveBeenCalledWith(
      "/test",
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: "Bearer tok-1",
        }),
        signal: controller.signal,
        credentials: "include",
      }),
    );
  });

  it("rethrows AbortError instead of wrapping it as JsonParseError", async () => {
    const abortError = Object.assign(new Error("aborted"), {
      name: "AbortError",
    });
    apiFetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockRejectedValueOnce(abortError),
    } as unknown as Response);

    await expect(apiGetJson("/test")).rejects.toBe(abortError);
  });

  it("extracts nested error and code fallbacks in priority order", () => {
    expect(parseErrorPayload({ error: "  Bad Request  ", code: "E1" })).toBe(
      "Bad Request",
    );
    expect(
      parseErrorPayload({
        error: { message: "Nested message", code: "E_NESTED" },
        code: "E_TOP",
      }),
    ).toBe("Nested message");
    expect(
      parseErrorPayload({
        error: { message: "   ", code: "  E_NESTED  " },
        code: "E_TOP",
      }),
    ).toBe("E_NESTED");
    expect(
      parseErrorPayload({
        error: "   ",
        code: "  E_TOP  ",
      }),
    ).toBe("E_TOP");
    expect(
      parseErrorPayload({
        error: { message: "", code: "   " },
        code: "E_TOP",
      }),
    ).toBe("E_TOP");
  });

  it("preserves HTTP error status when reading the error body times out", async () => {
    vi.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      apiFetchMock.mockImplementationOnce(
        (_input: unknown, init?: RequestInit) => {
          capturedSignal = init?.signal ?? undefined;
          return Promise.resolve({
            ok: false,
            status: 503,
            json: vi.fn().mockImplementation(
              () =>
                new Promise((_resolve, reject) => {
                  capturedSignal?.addEventListener(
                    "abort",
                    () =>
                      reject(
                        Object.assign(new Error("aborted"), {
                          name: "AbortError",
                        }),
                      ),
                    { once: true },
                  );
                }),
            ),
          } as unknown as Response);
        },
      );

      const promise = apiGetJson("/test", { timeoutMs: 100 });
      const assertion = expectApiError(promise, {
        message: "Request failed with status 503",
        status: 503,
      });

      await vi.advanceTimersByTimeAsync(100);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws TimeoutError when reading a successful response body times out", async () => {
    vi.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      apiFetchMock.mockImplementationOnce(
        (_input: unknown, init?: RequestInit) => {
          capturedSignal = init?.signal ?? undefined;
          return Promise.resolve({
            ok: true,
            status: 200,
            json: vi.fn().mockImplementation(
              () =>
                new Promise((_resolve, reject) => {
                  capturedSignal?.addEventListener(
                    "abort",
                    () =>
                      reject(
                        Object.assign(new Error("aborted"), {
                          name: "AbortError",
                        }),
                      ),
                    { once: true },
                  );
                }),
            ),
          } as unknown as Response);
        },
      );

      const promise = apiGetJson("/test", { timeoutMs: 100 });
      const assertion = expect(promise).rejects.toBeInstanceOf(TimeoutError);

      await vi.advanceTimersByTimeAsync(100);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("apiSend", () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  it("resolves on HTTP 200 even when the response body is invalid JSON", async () => {
    apiFetchMock.mockResolvedValue(
      new Response("not-json", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await expect(
      apiSend("/api/v1/admin/system/reset", "POST", {}, "tok-1"),
    ).resolves.toBeUndefined();

    expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/v1/admin/system/reset",
      expect.objectContaining({
        method: "POST",
        body: "{}",
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          Authorization: "Bearer tok-1",
        }),
      }),
    );
  });

  it("throws ApiError with HTTP status when response is not ok", async () => {
    apiFetchMock.mockResolvedValue(
      jsonResponse(500, { message: "reset failed" }),
    );

    await expectApiError(
      apiSend("/api/v1/admin/system/reset", "POST", {}, "tok-1"),
      {
        message: "reset failed",
        status: 500,
      },
    );
  });
});

describe("apiSendJson timeout handling", () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  it("preserves HTTP error status when reading error body times out", async () => {
    vi.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      apiFetchMock.mockImplementationOnce(
        (_input: unknown, init?: RequestInit) => {
          capturedSignal = init?.signal ?? undefined;
          return Promise.resolve({
            ok: false,
            status: 401,
            json: vi.fn().mockImplementation(
              () =>
                new Promise((_resolve, reject) => {
                  capturedSignal?.addEventListener(
                    "abort",
                    () =>
                      reject(
                        Object.assign(new Error("aborted"), {
                          name: "AbortError",
                        }),
                      ),
                    { once: true },
                  );
                }),
            ),
          } as unknown as Response);
        },
      );

      const promise = apiSendJson(
        "/api/v1/auth/refresh",
        "POST",
        {},
        { timeoutMs: 100 },
      );
      const assertion = expectApiError(promise, {
        message: "Request failed with status 401",
        status: 401,
      });

      await vi.advanceTimersByTimeAsync(100);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("throws TimeoutError when reading a successful response body times out", async () => {
    vi.useFakeTimers();
    try {
      let capturedSignal: AbortSignal | undefined;
      apiFetchMock.mockImplementationOnce(
        (_input: unknown, init?: RequestInit) => {
          capturedSignal = init?.signal ?? undefined;
          return Promise.resolve({
            ok: true,
            status: 200,
            json: vi.fn().mockImplementation(
              () =>
                new Promise((_resolve, reject) => {
                  capturedSignal?.addEventListener(
                    "abort",
                    () =>
                      reject(
                        Object.assign(new Error("aborted"), {
                          name: "AbortError",
                        }),
                      ),
                    { once: true },
                  );
                }),
            ),
          } as unknown as Response);
        },
      );

      const promise = apiSendJson(
        "/api/v1/auth/refresh",
        "POST",
        {},
        { timeoutMs: 100 },
      );
      const assertion = expect(promise).rejects.toBeInstanceOf(TimeoutError);

      await vi.advanceTimersByTimeAsync(100);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves caller AbortSignal reason when aborted before or during apiSendJson", async () => {
    const preAbortReason = new DOMException("Caller stopped", "AbortError");
    const preAborted = new AbortController();
    preAborted.abort(preAbortReason);
    apiFetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ ok: true }),
    } as unknown as Response);

    await expect(
      apiSendJson(
        "/api/v1/test",
        "POST",
        {},
        {
          signal: preAborted.signal,
          timeoutMs: 1000,
        },
      ),
    ).rejects.toBe(preAbortReason);

    const liveReason = new Error("Custom cancel reason");
    const controller = new AbortController();
    apiFetchMock.mockImplementationOnce(async () => {
      controller.abort(liveReason);
      return {
        ok: true,
        status: 200,
        json: vi.fn().mockResolvedValue({ ok: true }),
      } as unknown as Response;
    });

    await expect(
      apiSendJson(
        "/api/v1/test",
        "POST",
        {},
        {
          signal: controller.signal,
          timeoutMs: 1000,
        },
      ),
    ).rejects.toBe(liveReason);
  });

  it("preserves custom abort reason when aborted while response.json() is pending for GET and SEND", async () => {
    const getReason = new Error("GET body cancel");
    const getController = new AbortController();
    apiFetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: vi.fn().mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            getController.signal.addEventListener(
              "abort",
              () => reject(getController.signal.reason),
              { once: true },
            );
            queueMicrotask(() => getController.abort(getReason));
          }),
      ),
    } as unknown as Response);

    await expect(
      apiGetJson("/api/v1/test", {
        signal: getController.signal,
        timeoutMs: 1000,
      }),
    ).rejects.toBe(getReason);

    const sendReason = new Error("SEND body cancel");
    const sendController = new AbortController();
    apiFetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: vi.fn().mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            sendController.signal.addEventListener(
              "abort",
              () => reject(sendController.signal.reason),
              { once: true },
            );
            queueMicrotask(() => sendController.abort(sendReason));
          }),
      ),
    } as unknown as Response);

    await expect(
      apiSendJson(
        "/api/v1/test",
        "POST",
        {},
        {
          signal: sendController.signal,
          timeoutMs: 1000,
        },
      ),
    ).rejects.toBe(sendReason);
  });
});
