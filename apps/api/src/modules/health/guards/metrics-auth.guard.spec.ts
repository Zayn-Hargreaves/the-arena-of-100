import {
  ExecutionContext,
  ForbiddenException,
  UnauthorizedException,
} from "@nestjs/common";
import { Role } from "@prisma/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MetricsAuthGuard } from "./metrics-auth.guard";
import { AuthService } from "../../auth/auth.service";
import { ACCESS_TOKEN_COOKIE } from "../../auth/auth-cookie";

function makeContext(request: Record<string, unknown>): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => request,
    }),
  } as unknown as ExecutionContext;
}

describe("MetricsAuthGuard", () => {
  const ORIGINAL_METRICS_PUBLIC = process.env.METRICS_PUBLIC;

  afterEach(() => {
    if (ORIGINAL_METRICS_PUBLIC === undefined) {
      delete process.env.METRICS_PUBLIC;
    } else {
      process.env.METRICS_PUBLIC = ORIGINAL_METRICS_PUBLIC;
    }
  });

  it("allows unauthenticated requests when METRICS_PUBLIC=true", () => {
    process.env.METRICS_PUBLIC = " true ";
    const guard = new MetricsAuthGuard();
    expect(guard.canActivate(makeContext({ headers: {} }))).toBe(true);
  });

  it("throws UnauthorizedException when token or authService is missing", () => {
    delete process.env.METRICS_PUBLIC;
    const guardNoService = new MetricsAuthGuard();
    expect(() =>
      guardNoService.canActivate(
        makeContext({ headers: { authorization: "Bearer tok" } }),
      ),
    ).toThrow(UnauthorizedException);

    const authService = { verifyToken: vi.fn() } as unknown as AuthService;
    const guard = new MetricsAuthGuard(authService);
    expect(() => guard.canActivate(makeContext({ headers: {} }))).toThrow(
      UnauthorizedException,
    );
  });

  it("throws UnauthorizedException when verifyToken throws", () => {
    delete process.env.METRICS_PUBLIC;
    const authService = {
      verifyToken: vi.fn(() => {
        throw new Error("expired");
      }),
    } as unknown as AuthService;
    const guard = new MetricsAuthGuard(authService);

    expect(() =>
      guard.canActivate(
        makeContext({ headers: { authorization: "Bearer bad" } }),
      ),
    ).toThrow("Invalid or expired token");
  });

  it("throws UnauthorizedException when verified payload is invalid", () => {
    delete process.env.METRICS_PUBLIC;
    const verifyToken = vi
      .fn()
      .mockReturnValueOnce(null)
      .mockReturnValueOnce("not-an-object")
      .mockReturnValueOnce({ userId: "u1" });
    const guard = new MetricsAuthGuard({
      verifyToken,
    } as unknown as AuthService);

    for (let i = 0; i < 3; i++) {
      expect(() =>
        guard.canActivate(
          makeContext({ headers: { authorization: "Bearer tok" } }),
        ),
      ).toThrow("Invalid token payload");
    }
  });

  it("throws ForbiddenException for non-admin payload", () => {
    delete process.env.METRICS_PUBLIC;
    const guard = new MetricsAuthGuard({
      verifyToken: vi.fn().mockReturnValue({
        userId: "u1",
        username: "player",
        role: Role.GUEST,
      }),
    } as unknown as AuthService);

    expect(() =>
      guard.canActivate(
        makeContext({ headers: { authorization: "Bearer user-tok" } }),
      ),
    ).toThrow(ForbiddenException);
  });

  it("accepts admin Bearer token or cookie token and attaches request.user", () => {
    delete process.env.METRICS_PUBLIC;
    const payload = { userId: "a1", username: "admin", role: Role.ADMIN };
    const verifyToken = vi.fn().mockReturnValue(payload);
    const guard = new MetricsAuthGuard({
      verifyToken,
    } as unknown as AuthService);

    const headerReq: Record<string, unknown> = {
      headers: { authorization: "Bearer admin-header" },
    };
    expect(guard.canActivate(makeContext(headerReq))).toBe(true);
    expect(headerReq.user).toEqual(payload);
    expect(verifyToken).toHaveBeenCalledWith("admin-header");

    const cookieReq: Record<string, unknown> = {
      headers: { cookie: `${ACCESS_TOKEN_COOKIE}=admin-cookie` },
    };
    expect(guard.canActivate(makeContext(cookieReq))).toBe(true);
    expect(cookieReq.user).toEqual(payload);
    expect(verifyToken).toHaveBeenCalledWith("admin-cookie");

    const emptyBearerReq: Record<string, unknown> = {
      headers: {
        authorization: "Bearer ",
        cookie: `${ACCESS_TOKEN_COOKIE}=admin-fallback-cookie`,
      },
    };
    expect(guard.canActivate(makeContext(emptyBearerReq))).toBe(true);
    expect(verifyToken).toHaveBeenCalledWith("admin-fallback-cookie");

    const lowerBearerReq: Record<string, unknown> = {
      headers: { authorization: "bearer   admin-lower-header" },
    };
    expect(guard.canActivate(makeContext(lowerBearerReq))).toBe(true);
    expect(verifyToken).toHaveBeenCalledWith("admin-lower-header");

    const nonStringAuthReq: Record<string, unknown> = {
      headers: {
        authorization: ["Bearer ignored"],
        cookie: `${ACCESS_TOKEN_COOKIE}=admin-nonstring-cookie`,
      },
    };
    expect(guard.canActivate(makeContext(nonStringAuthReq))).toBe(true);
    expect(verifyToken).toHaveBeenCalledWith("admin-nonstring-cookie");
  });
});
