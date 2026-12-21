import { randomBytes } from "node:crypto";

const ONE_DAY_SECONDS = 24 * 60 * 60;

export const ACCESS_TOKEN_COOKIE = "arena_access_token";
export const REFRESH_TOKEN_COOKIE = "arena_refresh_token";
export const GUEST_SECRET_COOKIE = "arena_guest_secret";
export const CSRF_TOKEN_COOKIE = "csrf_token";
export const GUEST_SECRET_COOKIE_MAX_AGE_SECONDS = 30 * ONE_DAY_SECONDS;
export const MAX_STORED_GUEST_SECRETS = 10;

function normalizeGuestCookieKey(username: string): string {
  return username.trim();
}

export function parseGuestSecretCookie(raw: string | null): {
  map: Record<string, string>;
  legacySecret?: string;
} {
  if (!raw) {
    return { map: Object.create(null) as Record<string, string> };
  }

  if (raw.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const map = Object.create(null) as Record<string, string>;
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string" && v.length > 0) {
            map[normalizeGuestCookieKey(k)] = v;
          }
        }
        return { map };
      }
    } catch {
      return { map: Object.create(null) as Record<string, string> };
    }
    return { map: Object.create(null) as Record<string, string> };
  }

  return {
    map: Object.create(null) as Record<string, string>,
    legacySecret: raw,
  };
}

export function getGuestSecretForUsername(
  cookieHeader: string | undefined,
  username: string,
): string | undefined {
  const raw = getCookieValue(cookieHeader, GUEST_SECRET_COOKIE);
  const { map, legacySecret } = parseGuestSecretCookie(raw);
  const key = normalizeGuestCookieKey(username);
  return Object.hasOwn(map, key) ? map[key] : legacySecret;
}

export function upsertGuestSecretCookieValue(
  cookieHeader: string | undefined,
  username: string,
  secret: string,
): string {
  const raw = getCookieValue(cookieHeader, GUEST_SECRET_COOKIE);
  const { map } = parseGuestSecretCookie(raw);
  const key = normalizeGuestCookieKey(username);

  // Move updated identity to the end so eviction drops least-recently-used entries.
  const entries = Object.entries(map).filter(([k]) => k !== key);
  entries.push([key, secret]);

  const trimmed =
    entries.length > MAX_STORED_GUEST_SECRETS
      ? entries.slice(entries.length - MAX_STORED_GUEST_SECRETS)
      : entries;

  return JSON.stringify(Object.fromEntries(trimmed));
}

interface SerializeCookieOptions {
  maxAge: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "lax" | "strict" | "none";
  path: string;
}

export function serializeCookie(
  name: string,
  value: string,
  options: SerializeCookieOptions,
): string {
  const segments = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${options.path}`,
    `Max-Age=${Math.max(0, Math.floor(options.maxAge))}`,
    `SameSite=${options.sameSite}`,
  ];

  if (options.httpOnly) {
    segments.push("HttpOnly");
  }

  if (options.secure) {
    segments.push("Secure");
  }

  return segments.join("; ");
}

export function clearCookie(name: string, secure: boolean): string {
  return serializeCookie(name, "", {
    path: "/",
    maxAge: 0,
    sameSite: getSameSiteSetting(),
    httpOnly: true,
    secure,
  });
}

export function getCookieValue(
  cookieHeader: string | undefined,
  cookieName: string,
): string | null {
  if (!cookieHeader) {
    return null;
  }

  const entries = cookieHeader.split(";");
  for (const entry of entries) {
    const [namePart, ...valueParts] = entry.trim().split("=");
    if (namePart !== cookieName) {
      continue;
    }

    try {
      return decodeURIComponent(valueParts.join("="));
    } catch {
      return null;
    }
  }

  return null;
}

export function shouldUseSecureCookies(nodeEnv: string | undefined): boolean {
  return nodeEnv === "production";
}

export function shouldUseCrossSiteCookies(): boolean {
  return process.env.CROSS_SITE_COOKIES === "true";
}

export function getSameSiteSetting(): "lax" | "none" {
  return shouldUseCrossSiteCookies() ? "none" : "lax";
}

export function resolveAccessTokenCookieMaxAge(ttlSeconds: number): number {
  if (Number.isFinite(ttlSeconds) && ttlSeconds > 0) {
    return ttlSeconds;
  }

  return ONE_DAY_SECONDS;
}

export function generateCsrfToken(): string {
  return randomBytes(32).toString("hex");
}
