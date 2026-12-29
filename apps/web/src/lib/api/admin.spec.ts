import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiFetchMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api", () => ({
  apiFetch: apiFetchMock,
}));

import { ApiError, TimeoutError } from "@/lib/api-client";
import { getAdminHealth } from "./admin";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("getAdminHealth", () => {
  beforeEach(() => {
    apiFetchMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns unwrapped diagnostics on 200 OK", async () => {
    apiFetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        success: true,
        message: "Success",
        data: {
          status: "ok",
          services: {
            database: { status: "connected", latency: 4 },
            redis: { status: "connected", latency: 2 },
          },
        },
      }),
    );

    const result = await getAdminHealth({ token: "adm-tok" });

    expect(result).toEqual({
      status: "ok",
      services: {
        database: { status: "connected", latency: 4 },
        redis: { status: "connected", latency: 2 },
      },
    });
    expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/v1/health",
      expect.objectContaining({
        credentials: "include",
        headers: expect.objectContaining({
          Authorization: "Bearer adm-tok",
        }),
      }),
    );
  });

  it("preserves per-dependency diagnostics on HTTP 503", async () => {
    apiFetchMock.mockResolvedValueOnce(
      jsonResponse(503, {
        success: true,
        message: "Success",
        data: {
          status: "unhealthy",
          services: {
            database: { status: "connected", latency: 5 },
            redis: { status: "disconnected" },
          },
        },
      }),
    );

    const result = await getAdminHealth();

    expect(result).toEqual({
      status: "unhealthy",
      services: {
        database: { status: "connected", latency: 5 },
        redis: { status: "disconnected" },
      },
    });
  });

  it("throws ApiError(503) when 503 JSON has no valid health diagnostics", async () => {
    apiFetchMock.mockResolvedValueOnce(
      jsonResponse(503, { message: "Upstream unavailable" }),
    );

    await expect(getAdminHealth()).rejects.toMatchObject({
      name: "ApiError",
      status: 503,
      message: "Upstream unavailable",
    });
  });

  it("throws ApiError(503) when one dependency status is invalid even if the other is valid", async () => {
    apiFetchMock.mockResolvedValueOnce(
      jsonResponse(503, {
        status: "unhealthy",
        services: {
          database: { status: "connected" },
          redis: { status: "failed" },
        },
      }),
    );

    await expect(getAdminHealth()).rejects.toMatchObject({
      name: "ApiError",
      status: 503,
    });
  });

  it("returns 503 diagnostics when only one dependency is present and valid", async () => {
    apiFetchMock.mockResolvedValueOnce(
      jsonResponse(503, {
        status: "unhealthy",
        services: {
          database: { status: "disconnected" },
        },
      }),
    );

    await expect(getAdminHealth()).resolves.toEqual({
      status: "unhealthy",
      services: {
        database: { status: "disconnected" },
      },
    });
  });

  it("throws ApiError(503) when latency or top-level optional health fields have invalid types", async () => {
    apiFetchMock.mockResolvedValueOnce(
      jsonResponse(503, {
        status: "unhealthy",
        services: {
          database: { status: "connected", latency: "5ms" },
          redis: { status: "disconnected" },
        },
      }),
    );

    await expect(getAdminHealth()).rejects.toMatchObject({
      name: "ApiError",
      status: 503,
    });

    apiFetchMock.mockResolvedValueOnce(
      jsonResponse(503, {
        status: "unhealthy",
        uptime: -1,
        services: {
          database: { status: "disconnected" },
        },
      }),
    );

    await expect(getAdminHealth()).rejects.toMatchObject({
      name: "ApiError",
      status: 503,
    });

    apiFetchMock.mockResolvedValueOnce(
      jsonResponse(503, {
        status: "unhealthy",
        timestamp: 12345,
        services: {
          redis: { status: "disconnected" },
        },
      }),
    );

    await expect(getAdminHealth()).rejects.toMatchObject({
      name: "ApiError",
      status: 503,
    });
  });

  it("throws ApiError(503) when 503 body is non-JSON HTML", async () => {
    apiFetchMock.mockResolvedValueOnce(
      new Response("<html>503 Service Unavailable</html>", {
        status: 503,
        headers: { "Content-Type": "text/html" },
      }),
    );

    await expect(getAdminHealth()).rejects.toMatchObject({
      name: "ApiError",
      status: 503,
      message: "Request failed with status 503",
    });
  });

  it("still throws ApiError on other non-2xx statuses even with services payload", async () => {
    apiFetchMock.mockResolvedValueOnce(
      jsonResponse(500, {
        message: "Internal error",
        services: {
          database: { status: "connected" },
          redis: { status: "disconnected" },
        },
      }),
    );

    await expect(getAdminHealth()).rejects.toBeInstanceOf(ApiError);
  });

  it("rethrows network errors", async () => {
    const networkError = new TypeError("Failed to fetch");
    apiFetchMock.mockRejectedValueOnce(networkError);

    await expect(getAdminHealth()).rejects.toBe(networkError);
  });

  it("throws TimeoutError when timeoutMs elapses", async () => {
    vi.useFakeTimers();
    apiFetchMock.mockImplementationOnce(
      (_path: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        }),
    );

    const promise = getAdminHealth({ timeoutMs: 100 });
    const assertion = expect(promise).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(100);
    await assertion;
  });

  it("preserves custom AbortSignal.reason when aborted between headers and body read", async () => {
    const controller = new AbortController();
    const customReason = new Error("caller canceled before body");

    apiFetchMock.mockImplementationOnce(async () => {
      controller.abort(customReason);
      return jsonResponse(200, { status: "ok", services: {} });
    });

    await expect(getAdminHealth({ signal: controller.signal })).rejects.toBe(
      customReason,
    );
  });

  it("preserves custom AbortSignal.reason when aborted during HTTP 200 body parsing", async () => {
    const controller = new AbortController();
    const customReason = new Error("caller canceled during json");

    apiFetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        controller.abort(customReason);
        throw new SyntaxError("Unexpected end of JSON input");
      },
    } as unknown as Response);

    await expect(getAdminHealth({ signal: controller.signal })).rejects.toBe(
      customReason,
    );
  });

  it("rejects with AbortSignal.reason when aborted after HTTP 503 diagnostics json() resolves", async () => {
    const controller = new AbortController();
    const customReason = new Error("caller canceled after 503 json");

    apiFetchMock.mockResolvedValueOnce({
      ok: false,
      status: 503,
      json: async () => {
        controller.abort(customReason);
        return {
          success: true,
          data: {
            status: "unhealthy",
            services: {
              database: { status: "connected" },
              redis: { status: "disconnected" },
            },
          },
        };
      },
    } as unknown as Response);

    await expect(getAdminHealth({ signal: controller.signal })).rejects.toBe(
      customReason,
    );
  });

  it("preserves a plain Error abort reason when HTTP 503 response.json() rejects during abort", async () => {
    const controller = new AbortController();
    const customReason = new Error("plain cancel during 503 body read");

    apiFetchMock.mockResolvedValueOnce({
      ok: false,
      status: 503,
      json: async () => {
        controller.abort(customReason);
        throw new SyntaxError("Unexpected end of JSON input");
      },
    } as unknown as Response);

    await expect(getAdminHealth({ signal: controller.signal })).rejects.toBe(
      customReason,
    );
  });
});
