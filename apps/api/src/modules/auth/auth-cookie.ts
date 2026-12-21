import { createHash, randomBytes } from "node:crypto";

const ONE_DAY_SECONDS = 24 * 60 * 60;

export const ACCESS_TOKEN_COOKIE = "arena_access_token";
export const REFRESH_TOKEN_COOKIE = "arena_refresh_token";
export const GUEST_SECRET_COOKIE = "arena_guest_secret";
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

function buildOrderedGuestSecretState(rawEntries: Array<[string, string]>): {
  entries: Array<[string, string]>;
  map: Record<string, string>;
} {
  const entries: Array<[string, string]> = [];
  const map = Object.create(null) as Record<string, string>;
  for (const [k, v] of rawEntries) {
    if (typeof k === "string" && typeof v === "string" && v.length > 0) {
      const key = normalizeGuestCookieKey(k);
      const existingIdx = entries.findIndex(([ek]) => ek === key);
      if (existingIdx !== -1) {
        entries.splice(existingIdx, 1);
      }
      entries.push([key, v]);
      map[key] = v;
    }
  }
  return { entries, map };
}

type GuestSecretState = {
  entries: Array<[string, string]>;
  map: Record<string, string>;
  legacySecret?: string;
};

function createEmptyGuestSecretState(legacySecret?: string): GuestSecretState {
  const base: GuestSecretState = {
    entries: [],
    map: Object.create(null) as Record<string, string>,
  };
  return legacySecret !== undefined ? { ...base, legacySecret } : base;
}

function tryParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function extractTupleGuestSecretEntries(
  parsed: unknown[],
): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const item of parsed) {
    if (
      Array.isArray(item) &&
      item.length === 2 &&
      typeof item[0] === "string" &&
      typeof item[1] === "string"
    ) {
      entries.push([item[0], item[1]]);
    }
  }
  return entries;
}

function extractObjectGuestSecretEntries(
  parsed: Record<string, unknown>,
): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === "string") {
      entries.push([k, v]);
    }
  }
  return entries;
}

export function parseGuestSecretCookie(raw: string | null): GuestSecretState {
  if (!raw) {
    return createEmptyGuestSecretState();
  }

  if (!raw.startsWith("[") && !raw.startsWith("{")) {
    return createEmptyGuestSecretState(raw);
  }

  const parsed = tryParseJson(raw);
  if (raw.startsWith("[")) {
    return Array.isArray(parsed)
      ? buildOrderedGuestSecretState(extractTupleGuestSecretEntries(parsed))
      : createEmptyGuestSecretState();
  }

  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return buildOrderedGuestSecretState(
      extractObjectGuestSecretEntries(parsed as Record<string, unknown>),
    );
  }

  return createEmptyGuestSecretState();
}

export function resolveGuestSecretCookie(
  cookieHeader: string | undefined,
  username: string,
): { secret: string | undefined; isLegacyUnscoped: boolean } {
  const perUserRaw = getCookieValue(
    cookieHeader,
    getGuestSecretCookieName(username),
  );
  if (perUserRaw !== null && perUserRaw.length > 0) {
    const { secret } = decodePerUserGuestSecretValue(perUserRaw);
    if (secret.length > 0) {
      return { secret, isLegacyUnscoped: false };
    }
  }

  const raw = getCookieValue(cookieHeader, GUEST_SECRET_COOKIE);
  const { map, legacySecret } = parseGuestSecretCookie(raw);
  const key = normalizeGuestCookieKey(username);
  if (Object.hasOwn(map, key)) {
    return { secret: map[key], isLegacyUnscoped: false };
  }
  return {
    secret: legacySecret,
    isLegacyUnscoped: legacySecret !== undefined,
  };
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
    if (!rawName || !rawName.startsWith(GUEST_SECRET_COOKIE_PREFIX)) {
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
  username?: string;
  secret: string;
  secure: boolean;
  sameSite: "lax" | "strict" | "none";
  nowMs?: number;
}): string[] {
  if (!params.username) {
    return [
      serializeCookie(GUEST_SECRET_COOKIE, params.secret, {
        httpOnly: true,
        secure: params.secure,
        sameSite: params.sameSite,
        path: "/",
        maxAge: GUEST_SECRET_COOKIE_MAX_AGE_SECONDS,
      }),
    ];
  }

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

export function getGuestSecretForUsername(
  cookieHeader: string | undefined,
  username: string,
): string | undefined {
  return resolveGuestSecretCookie(cookieHeader, username).secret;
}

export function upsertGuestSecretCookieValue(
  cookieHeader: string | undefined,
  username: string,
  secret: string,
): string {
  const raw = getCookieValue(cookieHeader, GUEST_SECRET_COOKIE);
  const { entries: existingEntries } = parseGuestSecretCookie(raw);
  const key = normalizeGuestCookieKey(username);

  // Store explicit tuple order so numeric nicknames (e.g. "100") are not
  // reordered to the front by JS object property enumeration rules.
  const entries = existingEntries.filter(([k]) => k !== key);
  entries.push([key, secret]);

  const trimmed =
    entries.length > MAX_STORED_GUEST_SECRETS
      ? entries.slice(entries.length - MAX_STORED_GUEST_SECRETS)
      : entries;

  return JSON.stringify(trimmed);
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
