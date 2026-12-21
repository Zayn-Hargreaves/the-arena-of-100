import { describe, it, expect, afterEach } from "vitest";
import {
  ACCESS_TOKEN_COOKIE,
  REFRESH_TOKEN_COOKIE,
  GUEST_SECRET_COOKIE,
  MAX_STORED_GUEST_SECRETS,
  getGuestSecretForUsername,
  resolveGuestSecretCookie,
  upsertGuestSecretCookieValue,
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
    it("exports access, refresh, and guest secret cookie names", () => {
      expect(ACCESS_TOKEN_COOKIE).toBe("arena_access_token");
      expect(REFRESH_TOKEN_COOKIE).toBe("arena_refresh_token");
      expect(GUEST_SECRET_COOKIE).toBe("arena_guest_secret");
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
    it("is true when NODE_ENV is 'production'", () => {
      expect(shouldUseSecureCookies("production")).toBe(true);
    });

    it("is false for non-production values", () => {
      expect(shouldUseSecureCookies("development")).toBe(false);
      expect(shouldUseSecureCookies(undefined)).toBe(false);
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

  describe("multi-guest secret cookie helpers", () => {
    it("preserves multiple nicknames in one HttpOnly cookie value and resolves each independently", () => {
      const afterA = upsertGuestSecretCookieValue(
        undefined,
        "GuestA",
        "secret-a",
      );
      const headerAfterA = `${GUEST_SECRET_COOKIE}=${encodeURIComponent(afterA)}`;
      const afterB = upsertGuestSecretCookieValue(
        headerAfterA,
        "GuestB",
        "secret-b",
      );
      const headerAfterB = `${GUEST_SECRET_COOKIE}=${encodeURIComponent(afterB)}`;

      expect(getGuestSecretForUsername(headerAfterB, "GuestA")).toBe(
        "secret-a",
      );
      expect(getGuestSecretForUsername(headerAfterB, "guesta")).toBeUndefined();
      expect(getGuestSecretForUsername(headerAfterB, "GuestB")).toBe(
        "secret-b",
      );
      expect(
        getGuestSecretForUsername(headerAfterB, "UnknownGuest"),
      ).toBeUndefined();
    });

    it("stores case-variant nicknames independently to match DB uniqueness", () => {
      const afterUpper = upsertGuestSecretCookieValue(
        undefined,
        "GuestA",
        "secret-upper",
      );
      const headerUpper = `${GUEST_SECRET_COOKIE}=${encodeURIComponent(afterUpper)}`;
      const afterLower = upsertGuestSecretCookieValue(
        headerUpper,
        "guesta",
        "secret-lower",
      );
      const headerBoth = `${GUEST_SECRET_COOKIE}=${encodeURIComponent(afterLower)}`;

      expect(getGuestSecretForUsername(headerBoth, "GuestA")).toBe(
        "secret-upper",
      );
      expect(getGuestSecretForUsername(headerBoth, "guesta")).toBe(
        "secret-lower",
      );
    });

    it("falls back to legacy plain-string guest cookie values", () => {
      const legacyHeader = `${GUEST_SECRET_COOKIE}=legacy-secret-123`;
      expect(getGuestSecretForUsername(legacyHeader, "GuestA")).toBe(
        "legacy-secret-123",
      );
    });

    it("caps stored entries at MAX_STORED_GUEST_SECRETS using LRU eviction", () => {
      let header: string | undefined;
      for (let i = 0; i < MAX_STORED_GUEST_SECRETS + 2; i++) {
        const value = upsertGuestSecretCookieValue(
          header,
          `guest_${i}`,
          `secret_${i}`,
        );
        header = `${GUEST_SECRET_COOKIE}=${encodeURIComponent(value)}`;
      }

      expect(getGuestSecretForUsername(header, "guest_0")).toBeUndefined();
      expect(getGuestSecretForUsername(header, "guest_1")).toBeUndefined();
      expect(getGuestSecretForUsername(header, "guest_2")).toBe("secret_2");
      expect(
        getGuestSecretForUsername(
          header,
          `guest_${MAX_STORED_GUEST_SECRETS + 1}`,
        ),
      ).toBe(`secret_${MAX_STORED_GUEST_SECRETS + 1}`);
    });

    it("ignores inherited prototype properties and safely stores __proto__ and constructor keys", () => {
      const emptyHeader = `${GUEST_SECRET_COOKIE}=${encodeURIComponent(JSON.stringify({ GuestA: "secret-a" }))}`;
      expect(
        getGuestSecretForUsername(emptyHeader, "constructor"),
      ).toBeUndefined();
      expect(
        getGuestSecretForUsername(emptyHeader, "toString"),
      ).toBeUndefined();

      const afterProto = upsertGuestSecretCookieValue(
        undefined,
        "__proto__",
        "proto-secret",
      );
      const headerProto = `${GUEST_SECRET_COOKIE}=${encodeURIComponent(afterProto)}`;
      const afterCtor = upsertGuestSecretCookieValue(
        headerProto,
        "constructor",
        "ctor-secret",
      );
      const headerBoth = `${GUEST_SECRET_COOKIE}=${encodeURIComponent(afterCtor)}`;

      expect(getGuestSecretForUsername(headerBoth, "__proto__")).toBe(
        "proto-secret",
      );
      expect(getGuestSecretForUsername(headerBoth, "constructor")).toBe(
        "ctor-secret",
      );
    });

    it("preserves explicit LRU order for numeric nicknames like '100'", () => {
      let header: string | undefined;
      for (let i = 0; i < MAX_STORED_GUEST_SECRETS - 1; i++) {
        const value = upsertGuestSecretCookieValue(
          header,
          `guest_${i}`,
          `secret_${i}`,
        );
        header = `${GUEST_SECRET_COOKIE}=${encodeURIComponent(value)}`;
      }

      const afterNumeric = upsertGuestSecretCookieValue(
        header,
        "100",
        "secret_100",
      );
      header = `${GUEST_SECRET_COOKIE}=${encodeURIComponent(afterNumeric)}`;

      const afterNew = upsertGuestSecretCookieValue(
        header,
        "guest_new",
        "secret_new",
      );
      header = `${GUEST_SECRET_COOKIE}=${encodeURIComponent(afterNew)}`;

      expect(getGuestSecretForUsername(header, "guest_0")).toBeUndefined();
      expect(getGuestSecretForUsername(header, "100")).toBe("secret_100");
      expect(getGuestSecretForUsername(header, "guest_new")).toBe("secret_new");
    });

    it("deduplicates tuple entries and returns empty state for malformed JSON cookies", () => {
      const dupTuple = JSON.stringify([
        ["GuestA", "old-secret"],
        ["GuestA", "new-secret"],
      ]);
      expect(
        getGuestSecretForUsername(
          `${GUEST_SECRET_COOKIE}=${encodeURIComponent(dupTuple)}`,
          "GuestA",
        ),
      ).toBe("new-secret");

      expect(
        getGuestSecretForUsername(
          `${GUEST_SECRET_COOKIE}=${encodeURIComponent("[not-json")}`,
          "GuestA",
        ),
      ).toBeUndefined();

      expect(
        getGuestSecretForUsername(
          `${GUEST_SECRET_COOKIE}=${encodeURIComponent("{not-json")}`,
          "GuestA",
        ),
      ).toBeUndefined();
    });

    it("distinguishes unscoped single-string legacy cookies from explicit per-username entries", () => {
      const legacyHeader = `${GUEST_SECRET_COOKIE}=legacy-guest-a-secret`;
      expect(resolveGuestSecretCookie(legacyHeader, "GuestB")).toEqual({
        secret: "legacy-guest-a-secret",
        isLegacyUnscoped: true,
      });

      const mapHeader = `${GUEST_SECRET_COOKIE}=${encodeURIComponent(JSON.stringify([["GuestA", "cookie-a-secret"]]))}`;
      expect(resolveGuestSecretCookie(mapHeader, "GuestA")).toEqual({
        secret: "cookie-a-secret",
        isLegacyUnscoped: false,
      });
      expect(resolveGuestSecretCookie(mapHeader, "GuestB")).toEqual({
        secret: undefined,
        isLegacyUnscoped: false,
      });
    });
  });
});
