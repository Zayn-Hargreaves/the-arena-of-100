import { describe, it, expect, afterEach } from "vitest";
import {
  ACCESS_TOKEN_COOKIE,
  REFRESH_TOKEN_COOKIE,
  GUEST_SECRET_COOKIE_PREFIX,
  MAX_STORED_GUEST_SECRETS,
  buildGuestSecretSetCookies,
  getGuestSecretCookieName,
  getGuestSecretForUsername,
  serializeCookie,
  clearCookie,
  getCookieValue,
  shouldUseSecureCookies,
  shouldUseCrossSiteCookies,
  getSameSiteSetting,
  resolveAccessTokenCookieMaxAge,
} from "./auth-cookie";

describe("auth-cookie", () => {
  const originalEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe("constants", () => {
    it("exports access, refresh, and guest secret cookie prefix", () => {
      expect(ACCESS_TOKEN_COOKIE).toBe("arena_access_token");
      expect(REFRESH_TOKEN_COOKIE).toBe("arena_refresh_token");
      expect(GUEST_SECRET_COOKIE_PREFIX).toBe("arena_guest_secret_");
    });
  });

  describe("serializeCookie", () => {
    it("serializes with httpOnly and secure flags when both true", () => {
      const out = serializeCookie("k", "v", {
        maxAge: 3600,
        httpOnly: true,
        secure: true,
        sameSite: "lax",
        path: "/",
      });
      expect(out).toContain("k=v");
      expect(out).toContain("Path=/");
      expect(out).toContain("Max-Age=3600");
      expect(out).toContain("SameSite=lax");
      expect(out).toContain("HttpOnly");
      expect(out).toContain("Secure");
    });

    it("omits HttpOnly and Secure flags when false", () => {
      const out = serializeCookie("k", "v", {
        maxAge: 60,
        httpOnly: false,
        secure: false,
        sameSite: "strict",
        path: "/api",
      });
      expect(out).not.toContain("HttpOnly");
      expect(out).not.toContain("Secure");
      expect(out).toContain("SameSite=strict");
    });

    it("URL-encodes the cookie value", () => {
      const out = serializeCookie("k", "a b=c", {
        maxAge: 1,
        httpOnly: false,
        secure: false,
        sameSite: "lax",
        path: "/",
      });
      expect(out).toContain("k=a%20b%3Dc");
    });

    it("clamps Max-Age to a non-negative integer", () => {
      const out = serializeCookie("k", "v", {
        maxAge: 3.7,
        httpOnly: false,
        secure: false,
        sameSite: "lax",
        path: "/",
      });
      expect(out).toContain("Max-Age=3");
    });
  });

  describe("clearCookie", () => {
    it("returns a serialized cookie with empty value and maxAge 0", () => {
      const out = clearCookie("arena_access_token", true);
      expect(out).toContain("arena_access_token=");
      expect(out).toContain("Max-Age=0");
      expect(out).toContain("HttpOnly");
      expect(out).toContain("Secure");
    });

    it("does not include Secure flag when secure is false", () => {
      const out = clearCookie("arena_access_token", false);
      expect(out).not.toContain("Secure");
    });

    it("omits HttpOnly when options.httpOnly is false", () => {
      const out = clearCookie("csrf_token", true, { httpOnly: false });
      expect(out).toContain("csrf_token=");
      expect(out).toContain("Max-Age=0");
      expect(out).not.toContain("HttpOnly");
      expect(out).toContain("Secure");
    });
  });

  describe("getCookieValue", () => {
    it("returns null when cookie header is undefined", () => {
      expect(getCookieValue(undefined, ACCESS_TOKEN_COOKIE)).toBeNull();
    });

    it("returns null when cookie name is not present", () => {
      expect(getCookieValue("other=1; foo=2", ACCESS_TOKEN_COOKIE)).toBeNull();
    });

    it("returns the decoded value when present", () => {
      const v = getCookieValue(
        `foo=1; ${ACCESS_TOKEN_COOKIE}=abc%20def`,
        ACCESS_TOKEN_COOKIE,
      );
      expect(v).toBe("abc def");
    });

    it("handles a value that contains '=' characters", () => {
      const v = getCookieValue(
        `${ACCESS_TOKEN_COOKIE}=a=b=c`,
        ACCESS_TOKEN_COOKIE,
      );
      expect(v).toBe("a=b=c");
    });

    it("returns null on malformed percent-encoded values", () => {
      // %E0 is not a valid UTF-8 sequence; decodeURIComponent throws URIError.
      const v = getCookieValue(
        `${ACCESS_TOKEN_COOKIE}=%E0%A4%A`,
        ACCESS_TOKEN_COOKIE,
      );
      expect(v).toBeNull();
    });
  });

  describe("shouldUseSecureCookies", () => {
    it("is true when NODE_ENV is 'production' or unset (fail closed)", () => {
      expect(shouldUseSecureCookies("production")).toBe(true);
      expect(shouldUseSecureCookies(undefined)).toBe(true);
      expect(shouldUseSecureCookies("staging")).toBe(true);
    });

    it("is false only for development and test", () => {
      expect(shouldUseSecureCookies("development")).toBe(false);
      expect(shouldUseSecureCookies("test")).toBe(false);
    });
  });

  describe("shouldUseCrossSiteCookies & getSameSiteSetting", () => {
    it("returns 'none' when CROSS_SITE_COOKIES=true", () => {
      process.env.CROSS_SITE_COOKIES = "true";
      expect(shouldUseCrossSiteCookies()).toBe(true);
      expect(getSameSiteSetting()).toBe("none");
    });

    it("returns 'lax' by default", () => {
      delete process.env.CROSS_SITE_COOKIES;
      expect(shouldUseCrossSiteCookies()).toBe(false);
      expect(getSameSiteSetting()).toBe("lax");
    });
  });

  describe("resolveAccessTokenCookieMaxAge", () => {
    it("returns the value when finite and positive", () => {
      expect(resolveAccessTokenCookieMaxAge(123)).toBe(123);
    });

    it("falls back to 24h on non-positive", () => {
      expect(resolveAccessTokenCookieMaxAge(0)).toBe(24 * 60 * 60);
      expect(resolveAccessTokenCookieMaxAge(-1)).toBe(24 * 60 * 60);
    });

    it("falls back to 24h on NaN", () => {
      expect(resolveAccessTokenCookieMaxAge(Number.NaN)).toBe(24 * 60 * 60);
    });
  });

  describe("per-username guest secret cookies", () => {
    function toCookieHeader(setCookies: string[]): string {
      return setCookies
        .filter((c) => !c.includes("Max-Age=0"))
        .map((c) => c.split(";")[0])
        .join("; ");
    }

    it("issues distinct cookie names per username so concurrent logins do not overwrite each other", () => {
      const nameA = getGuestSecretCookieName("GuestA");
      const nameB = getGuestSecretCookieName("GuestB");
      expect(nameA.startsWith(GUEST_SECRET_COOKIE_PREFIX)).toBe(true);
      expect(nameB.startsWith(GUEST_SECRET_COOKIE_PREFIX)).toBe(true);
      expect(nameA).not.toBe(nameB);

      const cookiesA = buildGuestSecretSetCookies({
        existingCookieHeader: undefined,
        username: "GuestA",
        secret: "secret-a",
        secure: false,
        sameSite: "lax",
        nowMs: 1000,
      });
      const cookiesB = buildGuestSecretSetCookies({
        existingCookieHeader: undefined,
        username: "GuestB",
        secret: "secret-b",
        secure: false,
        sameSite: "lax",
        nowMs: 1001,
      });

      const mergedHeader = toCookieHeader([...cookiesA, ...cookiesB]);
      expect(getGuestSecretForUsername(mergedHeader, "GuestA")).toBe(
        "secret-a",
      );
      expect(getGuestSecretForUsername(mergedHeader, "GuestB")).toBe(
        "secret-b",
      );
      expect(getGuestSecretForUsername(mergedHeader, "guesta")).toBeUndefined();
    });

    it("keeps case-variant nicknames isolated", () => {
      const cUpper = buildGuestSecretSetCookies({
        username: "GuestA",
        secret: "secret-upper",
        secure: false,
        sameSite: "lax",
        nowMs: 100,
      });
      const cLower = buildGuestSecretSetCookies({
        username: "guesta",
        secret: "secret-lower",
        secure: false,
        sameSite: "lax",
        nowMs: 200,
      });
      const header = toCookieHeader([...cUpper, ...cLower]);
      expect(getGuestSecretForUsername(header, "GuestA")).toBe("secret-upper");
      expect(getGuestSecretForUsername(header, "guesta")).toBe("secret-lower");
    });

    it("evicts oldest per-username cookies when exceeding MAX_STORED_GUEST_SECRETS", () => {
      let header = "";
      const allCookies: string[] = [];
      for (let i = 0; i < MAX_STORED_GUEST_SECRETS; i++) {
        const res = buildGuestSecretSetCookies({
          existingCookieHeader: header || undefined,
          username: `guest_${i}`,
          secret: `secret_${i}`,
          secure: true,
          sameSite: "none",
          nowMs: 1000 + i,
        });
        allCookies.push(...res);
        header = toCookieHeader(allCookies);
      }

      const overflowRes = buildGuestSecretSetCookies({
        existingCookieHeader: header,
        username: "guest_new",
        secret: "secret_new",
        secure: true,
        sameSite: "none",
        nowMs: 5000,
      });

      const evictedName = getGuestSecretCookieName("guest_0");
      expect(overflowRes).toHaveLength(2);
      expect(overflowRes[1]).toContain(`${evictedName}=;`);
      expect(overflowRes[1]).toContain("Max-Age=0");
      expect(overflowRes[1]).toContain("HttpOnly");
      expect(overflowRes[1]).toContain("Secure");
      expect(overflowRes[1]).toContain("SameSite=none");
    });

    it("returns undefined when no matching per-username cookie is present", () => {
      expect(getGuestSecretForUsername(undefined, "GuestA")).toBeUndefined();
      expect(
        getGuestSecretForUsername("arena_guest_secret=old-value", "GuestA"),
      ).toBeUndefined();
    });
  });
});
