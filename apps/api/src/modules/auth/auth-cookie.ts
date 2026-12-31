import { createHash, randomBytes } from "node:crypto";

const ONE_DAY_SECONDS = 24 * 60 * 60;

export const ACCESS_TOKEN_COOKIE = "arena_access_token";
export const REFRESH_TOKEN_COOKIE = "arena_refresh_token";
export const GUEST_SECRET_COOKIE_PREFIX = "arena_guest_secret_";
export const CSRF_TOKEN_COOKIE = "csrf_token";
export const GUEST_SECRET_COOKIE_MAX_AGE_SECONDS = 30 * ONE_DAY_SECONDS;
export const MAX_STORED_GUEST_SECRETS = 10;

const PER_USER_GUEST_SECRET_PATTERN = /^v1:(\d+):([\s\S]+)$/;

function normalizeGuestCookieKey(username: string): string {
  return username.trim();
}

export function getGuestSecretCookieName(username: string): string {
  const key = normalizeGuestCookieKey(username);
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 24);
  return `${GUEST_SECRET_COOKIE_PREFIX}${hash}`;
}

function encodePerUserGuestSecretValue(
  secret: string,
  timestampMs: number,
): string {
  return `v1:${Math.max(0, Math.floor(timestampMs))}:${secret}`;
}

function decodePerUserGuestSecretValue(raw: string): {
  secret: string;
  timestampMs: number;
} {
  const match = PER_USER_GUEST_SECRET_PATTERN.exec(raw);
  if (match) {
    return {
      timestampMs: Number(match[1]),
      secret: match[2],
    };
  }
  return {
    timestampMs: 0,
    secret: raw,
  };
}

export function getGuestSecretForUsername(
  cookieHeader: string | undefined,
  username: string,
): string | undefined {
  const perUserRaw = getCookieValue(
    cookieHeader,
    getGuestSecretCookieName(username),
  );
  if (perUserRaw === null || perUserRaw.length === 0) {
    return undefined;
  }

  const { secret } = decodePerUserGuestSecretValue(perUserRaw);
  return secret.length > 0 ? secret : undefined;
}

function listPerUserGuestSecretCookies(
  cookieHeader: string | undefined,
): Array<{ name: string; timestampMs: number; order: number }> {
  if (!cookieHeader) {
    return [];
  }

  const seen = new Map<
    string,
    { name: string; timestampMs: number; order: number }
  >();
  const entries = cookieHeader.split(";");
  for (let i = 0; i < entries.length; i++) {
    const [rawName, ...valueParts] = entries[i].trim().split("=");
    if (!rawName?.startsWith(GUEST_SECRET_COOKIE_PREFIX)) {
      continue;
    }

    let decoded = "";
    try {
      decoded = decodeURIComponent(valueParts.join("="));
    } catch {
      continue;
    }
    if (!decoded) {
      continue;
    }

    const { timestampMs } = decodePerUserGuestSecretValue(decoded);
    seen.set(rawName, { name: rawName, timestampMs, order: i });
  }
  return [...seen.values()];
}

export function buildGuestSecretSetCookies(params: {
  existingCookieHeader?: string;
  username: string;
  secret: string;
  secure: boolean;
  sameSite: "lax" | "strict" | "none";
  nowMs?: number;
}): string[] {
  const targetName = getGuestSecretCookieName(params.username);
  const encodedValue = encodePerUserGuestSecretValue(
    params.secret,
    params.nowMs ?? Date.now(),
  );
  const cookies = [
    serializeCookie(targetName, encodedValue, {
      httpOnly: true,
      secure: params.secure,
      sameSite: params.sameSite,
      path: "/",
      maxAge: GUEST_SECRET_COOKIE_MAX_AGE_SECONDS,
    }),
  ];

  const existingOthers = listPerUserGuestSecretCookies(
    params.existingCookieHeader,
  ).filter((c) => c.name !== targetName);

  const overflow = existingOthers.length - (MAX_STORED_GUEST_SECRETS - 1);
  if (overflow > 0) {
    existingOthers.sort(
      (a, b) => a.timestampMs - b.timestampMs || a.order - b.order,
    );
    for (let i = 0; i < overflow; i++) {
      cookies.push(
        serializeCookie(existingOthers[i].name, "", {
          httpOnly: true,
          secure: params.secure,
          sameSite: params.sameSite,
          path: "/",
          maxAge: 0,
        }),
      );
    }
  }

  return cookies;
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

export function clearCookie(
  name: string,
  secure: boolean,
  options?: { httpOnly?: boolean },
): string {
  return serializeCookie(name, "", {
    path: "/",
    maxAge: 0,
    sameSite: getSameSiteSetting(),
    httpOnly: options?.httpOnly ?? true,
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
  return nodeEnv !== "development" && nodeEnv !== "test";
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
