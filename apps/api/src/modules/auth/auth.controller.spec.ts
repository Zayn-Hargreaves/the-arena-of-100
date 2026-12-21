import { AuthController } from "./auth.controller";
import { AuthService, AuthResult } from "./auth.service";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Role } from "@prisma/client";
import { UnauthorizedException } from "@nestjs/common";
import { getGuestSecretCookieName } from "./auth-cookie";

describe("AuthController", () => {
  let controller: AuthController;
  let service: AuthService;

  const mockAuthResult: AuthResult = {
    accessToken: "access-token-123",
    refreshToken: "refresh-token-456",
    guestSecret: "guest-secret-abc",
    user: {
      id: "player-id-789",
      username: "guest_player",
      role: Role.GUEST,
    },
  };

  beforeEach(() => {
    const mockAuthService = {
      guestLogin: vi.fn(),
      adminLogin: vi.fn(),
      refreshAccessToken: vi.fn(),
      logout: vi.fn(),
      getAccessTokenTtlSeconds: vi.fn().mockReturnValue(3600),
      getRefreshTokenTtlSeconds: vi.fn().mockReturnValue(604800),
    };
    service = mockAuthService as unknown as AuthService;
    controller = new AuthController(service);
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it("should be defined", () => {
    expect(controller).toBeDefined();
  });

  describe("guestLogin", () => {
    const guestLoginDto = {
      username: "guest_player",
    };
    const requestWithCookie = {
      headers: { cookie: "arena_guest_secret=guest-secret-abc" },
    } as unknown as { headers: { cookie?: string } };
    const reply = { header: vi.fn() } as unknown as {
      header: (name: string, value: string[]) => void;
    };

    it("should read guestSecret from cookie, omit it from body, and set HttpOnly cookie", async () => {
      vi.mocked(service.guestLogin).mockResolvedValue(mockAuthResult);

      const result = await controller.guestLogin(
        guestLoginDto,
        requestWithCookie as never,
        reply as never,
      );

      expect(service.guestLogin).toHaveBeenCalledWith(
        guestLoginDto.username,
        "guest-secret-abc",
        undefined,
      );
      expect(result).toEqual({
        accessToken: mockAuthResult.accessToken,
        user: mockAuthResult.user,
      });
      expect(result).not.toHaveProperty("guestSecret");
      const expectedCookieName = getGuestSecretCookieName("guest_player");
      expect(reply.header).toHaveBeenCalledWith(
        "Set-Cookie",
        expect.arrayContaining([
          expect.stringContaining("arena_refresh_token="),
          expect.stringMatching(
            new RegExp(
              `${expectedCookieName}=v1%3A\\d+%3Aguest-secret-abc;.*SameSite=lax; HttpOnly`,
            ),
          ),
        ]),
      );
    });

    it("should pass undefined guestSecret when cookie is absent", async () => {
      vi.mocked(service.guestLogin).mockResolvedValue(mockAuthResult);
      const requestWithoutCookie = { headers: {} };

      await controller.guestLogin(
        guestLoginDto,
        requestWithoutCookie as never,
        reply as never,
      );

      expect(service.guestLogin).toHaveBeenCalledWith(
        guestLoginDto.username,
        undefined,
        undefined,
      );
    });

    it("falls back to legacy body guestSecret when cookie is absent and issues HttpOnly cookie", async () => {
      vi.mocked(service.guestLogin).mockResolvedValue(mockAuthResult);
      const requestWithoutCookie = { headers: {} };

      await controller.guestLogin(
        { username: "guest_player", guestSecret: "legacy-local-secret" },
        requestWithoutCookie as never,
        reply as never,
      );

      expect(service.guestLogin).toHaveBeenCalledWith(
        "guest_player",
        "legacy-local-secret",
        undefined,
      );
      const expectedCookieName = getGuestSecretCookieName("guest_player");
      expect(reply.header).toHaveBeenCalledWith(
        "Set-Cookie",
        expect.arrayContaining([
          expect.stringMatching(
            new RegExp(
              `${expectedCookieName}=v1%3A\\d+%3Aguest-secret-abc;.*SameSite=lax; HttpOnly`,
            ),
          ),
        ]),
      );
    });

    it("preserves prior guest secret when logging into a second nickname on the same browser", async () => {
      const existingCookieValue = encodeURIComponent(
        JSON.stringify({ guest_a: "secret-a" }),
      );
      const reqWithA = {
        headers: { cookie: `arena_guest_secret=${existingCookieValue}` },
      };
      vi.mocked(service.guestLogin).mockResolvedValueOnce({
        ...mockAuthResult,
        guestSecret: "secret-b",
        user: { id: "id-b", username: "guest_b", role: Role.GUEST },
      });

      await controller.guestLogin(
        { username: "guest_b" },
        reqWithA as never,
        reply as never,
      );

      expect(service.guestLogin).toHaveBeenCalledWith(
        "guest_b",
        undefined,
        undefined,
      );
      const setCookieCall = vi.mocked(reply.header).mock.calls[0]?.[1] as
        | string[]
        | undefined;
      const expectedCookieNameB = getGuestSecretCookieName("guest_b");
      const guestCookieLine = setCookieCall?.find((c) =>
        c.startsWith(`${expectedCookieNameB}=`),
      );
      expect(guestCookieLine).toBeDefined();
      const rawEncoded = guestCookieLine!
        .split(";")[0]
        .slice(`${expectedCookieNameB}=`.length);
      expect(decodeURIComponent(rawEncoded)).toMatch(/^v1:\d+:secret-b$/);
    });

    it("prefers HttpOnly cookie over legacy body guestSecret when both are present", async () => {
      vi.mocked(service.guestLogin).mockResolvedValue(mockAuthResult);

      await controller.guestLogin(
        { username: "guest_player", guestSecret: "legacy-local-secret" },
        requestWithCookie as never,
        reply as never,
      );

      expect(service.guestLogin).toHaveBeenCalledWith(
        "guest_player",
        "guest-secret-abc",
        undefined,
      );
    });

    it("falls back to legacy body secret when an unscoped legacy cookie fails with UnauthorizedException", async () => {
      vi.mocked(service.guestLogin)
        .mockRejectedValueOnce(new UnauthorizedException("USERNAME_TAKEN"))
        .mockResolvedValueOnce(mockAuthResult);

      await controller.guestLogin(
        { username: "guest_b", guestSecret: "legacy-local-secret" },
        requestWithCookie as never,
        reply as never,
      );

      expect(service.guestLogin).toHaveBeenNthCalledWith(
        1,
        "guest_b",
        "guest-secret-abc",
        undefined,
      );
      expect(service.guestLogin).toHaveBeenNthCalledWith(
        2,
        "guest_b",
        "legacy-local-secret",
        undefined,
      );
    });

    it("falls back to body secret when an explicit per-username cookie fails with UnauthorizedException", async () => {
      const tupleCookie = JSON.stringify([["guest_a", "cookie-secret-a"]]);
      const requestWithTupleCookie = {
        headers: {
          cookie: `arena_guest_secret=${encodeURIComponent(tupleCookie)}`,
        },
      };
      vi.mocked(service.guestLogin)
        .mockRejectedValueOnce(new UnauthorizedException("USERNAME_TAKEN"))
        .mockResolvedValueOnce(mockAuthResult);

      await controller.guestLogin(
        { username: "guest_a", guestSecret: "body-secret" },
        requestWithTupleCookie as never,
        reply as never,
      );

      expect(service.guestLogin).toHaveBeenNthCalledWith(
        1,
        "guest_a",
        "cookie-secret-a",
        undefined,
      );
      expect(service.guestLogin).toHaveBeenNthCalledWith(
        2,
        "guest_a",
        "body-secret",
        undefined,
      );
    });

    it("should handle guest login errors", async () => {
      const error = new Error("Failed to login guest");
      vi.mocked(service.guestLogin).mockRejectedValue(error);

      await expect(
        controller.guestLogin(
          guestLoginDto,
          requestWithCookie as never,
          reply as never,
        ),
      ).rejects.toThrow("Failed to login guest");
      expect(service.guestLogin).toHaveBeenCalledWith(
        guestLoginDto.username,
        "guest-secret-abc",
        undefined,
      );
    });

    it("stores raw guestSecret cookie when guestUsername is omitted", () => {
      (controller as any).writeAuthCookies(
        reply,
        "access-tok",
        "refresh-tok",
        "raw-guest-secret",
      );

      expect(reply.header).toHaveBeenCalledWith(
        "Set-Cookie",
        expect.arrayContaining([
          expect.stringContaining("arena_guest_secret=raw-guest-secret;"),
        ]),
      );
    });
  });

  describe("adminLogin", () => {
    const adminLoginDto = {
      password: "strong-admin-password",
    };
    const reply = { header: vi.fn() } as unknown as {
      header: (name: string, value: string[]) => void;
    };

    it("should login admin user successfully and return body without guestSecret", async () => {
      const adminAuthResult: AuthResult = {
        accessToken: "admin-access-token-123",
        refreshToken: "admin-refresh-token-456",
        guestSecret: "guest-secret-that-must-be-omitted",
        user: {
          id: "admin-id-1",
          username: "admin",
          role: Role.ADMIN,
        },
      };
      vi.mocked(service.adminLogin).mockResolvedValue(adminAuthResult);

      const result = await controller.adminLogin(adminLoginDto, reply as never);

      expect(service.adminLogin).toHaveBeenCalledWith(adminLoginDto.password);
      expect(result).toEqual({
        accessToken: adminAuthResult.accessToken,
        user: adminAuthResult.user,
      });
      expect(result).not.toHaveProperty("guestSecret");
      expect(reply.header).toHaveBeenCalledWith(
        "Set-Cookie",
        expect.arrayContaining([
          expect.stringContaining("arena_access_token="),
          expect.stringContaining("arena_refresh_token="),
        ]),
      );
    });

    it("should handle admin login errors", async () => {
      const error = new UnauthorizedException("Invalid admin credentials");
      vi.mocked(service.adminLogin).mockRejectedValue(error);

      await expect(
        controller.adminLogin(adminLoginDto, reply as never),
      ).rejects.toThrow(UnauthorizedException);
      expect(service.adminLogin).toHaveBeenCalledWith(adminLoginDto.password);
    });
  });

  describe("refresh", () => {
    const request = {
      headers: { cookie: "arena_refresh_token=refresh-token-456" },
    } as unknown as { headers: { cookie: string } };
    const reply = { header: vi.fn() } as unknown as {
      header: (name: string, value: string[]) => void;
    };

    it("should refresh access token successfully", async () => {
      vi.mocked(service.refreshAccessToken).mockResolvedValue({
        ...mockAuthResult,
        guestSecret: "guest-secret-789",
      });

      const result = await controller.refresh(request as never, reply as never);

      expect(service.refreshAccessToken).toHaveBeenCalledWith(
        "refresh-token-456",
      );
      const expectedCookieName = getGuestSecretCookieName("guest_player");
      expect(reply.header).toHaveBeenCalledWith(
        "Set-Cookie",
        expect.arrayContaining([
          expect.stringMatching(
            new RegExp(`${expectedCookieName}=v1%3A\\d+%3Aguest-secret-789`),
          ),
        ]),
      );
      expect(result).toEqual({
        accessToken: mockAuthResult.accessToken,
        user: mockAuthResult.user,
      });
    });

    it("should handle refresh access token errors", async () => {
      const error = new Error("Invalid token");
      vi.mocked(service.refreshAccessToken).mockRejectedValue(error);

      await expect(
        controller.refresh(request as never, reply as never),
      ).rejects.toThrow("Invalid token");
      expect(service.refreshAccessToken).toHaveBeenCalledWith(
        "refresh-token-456",
      );
    });

    it("should throw when refresh token cookie is missing", async () => {
      const noCookieRequest = { headers: {} };
      await expect(
        controller.refresh(noCookieRequest as never, reply as never),
      ).rejects.toBeInstanceOf(UnauthorizedException);
    });
  });

  describe("logout", () => {
    const request = {
      headers: { cookie: "arena_refresh_token=refresh-token-456" },
    } as unknown as { headers: { cookie: string } };
    const reply = { header: vi.fn() } as unknown as {
      header: (name: string, value: string[]) => void;
    };

    it("should logout successfully", async () => {
      vi.mocked(service.logout).mockResolvedValue(undefined);

      const result = await controller.logout(request as never, reply as never);

      expect(service.logout).toHaveBeenCalledWith("refresh-token-456");
      expect(result).toBeUndefined();
      expect(reply.header).toHaveBeenCalledWith(
        "Set-Cookie",
        expect.arrayContaining([
          expect.stringContaining("arena_access_token="),
          expect.stringContaining("arena_refresh_token="),
        ]),
      );
    });

    it("should handle logout errors", async () => {
      const error = new Error("Logout failed");
      vi.mocked(service.logout).mockRejectedValue(error);

      await expect(
        controller.logout(request as never, reply as never),
      ).rejects.toThrow("Logout failed");
      expect(service.logout).toHaveBeenCalledWith("refresh-token-456");
    });

    it("should logout successfully even when refresh token is missing (idempotent)", async () => {
      const noCookieRequest = {
        headers: {},
      } as unknown as { headers: { cookie: string } };

      // Should not call authService.logout when refresh token is missing
      const result = await controller.logout(
        noCookieRequest as never,
        reply as never,
      );

      // Should still clear cookies even when refresh token is missing
      expect(service.logout).not.toHaveBeenCalled();
      expect(result).toBeUndefined();
      expect(reply.header).toHaveBeenCalledWith(
        "Set-Cookie",
        expect.arrayContaining([
          expect.stringContaining("arena_access_token="),
          expect.stringContaining("arena_refresh_token="),
        ]),
      );
    });
  });

  describe("getCsrfToken", () => {
    it("should set CSRF cookie and return token", () => {
      const reply = { header: vi.fn() } as unknown as {
        header: (name: string, value: string) => void;
      };

      const result = controller.getCsrfToken(reply as never);

      expect(result.csrfToken).toEqual(expect.any(String));
      expect(result.csrfToken.length).toBeGreaterThan(0);
      expect(reply.header).toHaveBeenCalledWith(
        "Set-Cookie",
        expect.stringContaining(`csrf_token=${result.csrfToken}`),
      );
    });
  });
});
