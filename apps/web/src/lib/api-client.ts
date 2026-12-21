import { apiFetch } from "@/lib/api";

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * Distinct subclass so callers can `instanceof`-check JSON parse
 * failures separately from genuine HTTP errors. Status is 0 to
 * make the failure mode obvious in logs and match handlers.
 */
export class JsonParseError extends ApiError {
  constructor(message: string) {
    super(message, 0);
    this.name = "JsonParseError";
  }
}

function createHeaders(token?: string) {
  return {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

function asNonEmptyString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  return raw.trim() || undefined;
}

function parseArrayMessages(raw: unknown[]): string | undefined {
  if (raw.length === 0) return undefined;
  const parts: string[] = [];
  for (const item of raw) {
    const text = asNonEmptyString(item);
    if (!text) return undefined;
    parts.push(text);
  }
  return parts.join(", ") || undefined;
}

function parseMessageValue(raw: unknown): string | undefined {
  if (Array.isArray(raw)) {
    return parseArrayMessages(raw);
  }
  return asNonEmptyString(raw);
}

function parseNestedError(error: unknown): string | undefined {
  const direct = asNonEmptyString(error);
  if (direct) return direct;
  if (!error || typeof error !== "object") return undefined;

  const nested = error as { message?: unknown; code?: unknown };
  return parseMessageValue(nested.message) ?? asNonEmptyString(nested.code);
}

export function parseErrorPayload(payload: unknown): string | undefined {
  const direct = asNonEmptyString(payload);
  if (direct) return direct;
  if (!payload || typeof payload !== "object") return undefined;

  const obj = payload as {
    message?: unknown;
    error?: unknown;
    code?: unknown;
  };

  return (
    parseMessageValue(obj.message) ??
    parseNestedError(obj.error) ??
    asNonEmptyString(obj.code)
  );
}

export interface ApiGetOptions {
  token?: string;
  signal?: AbortSignal;
  credentials?: RequestCredentials;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

async function parseError(response: Response) {
  const fallback = `Request failed with status ${response.status}`;

  try {
    const payload: unknown = await response.json();
    return parseErrorPayload(payload) ?? fallback;
  } catch (error) {
    if (isAbortError(error)) {
      throw error;
    }
    return fallback;
  }
}

export function unwrapApiData(raw: unknown): unknown {
  if (
    raw &&
    typeof raw === "object" &&
    "success" in raw &&
    (raw as { success?: unknown }).success === true &&
    "data" in raw
  ) {
    return (raw as { data: unknown }).data;
  }
  return raw;
}

/**
 * Parses the body and throws a JsonParseError (status 0) if the
 * body is unparseable. Otherwise returns the typed body. We use
 * 0 — not the response status — because a successful HTTP
 * response that fails to parse is not a 2xx success.
 */
async function parseJsonOrThrow<T>(response: Response): Promise<T> {
  try {
    const raw = (await response.json()) as unknown;
    return unwrapApiData(raw) as T;
  } catch (e) {
    if (isAbortError(e)) {
      throw e;
    }
    throw new JsonParseError(
      e instanceof Error ? e.message : "Failed to parse response",
    );
  }
}

export async function apiGetJson<T>(
  path: string,
  tokenOrOptions?: string | ApiGetOptions,
): Promise<T> {
  const options =
    typeof tokenOrOptions === "string" || tokenOrOptions === undefined
      ? { token: tokenOrOptions }
      : tokenOrOptions;

  const response = await apiFetch(path, {
    headers: createHeaders(options.token),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.credentials ? { credentials: options.credentials } : {}),
  });

  if (!response.ok) {
    throw new ApiError(await parseError(response), response.status);
  }

  return parseJsonOrThrow<T>(response);
}

export async function apiSendJson<T>(
  path: string,
  method: "POST" | "PATCH" | "PUT" | "DELETE",
  body: unknown,
  token?: string,
): Promise<T> {
  const response = await apiFetch(path, {
    method,
    headers: createHeaders(token),
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    throw new ApiError(await parseError(response), response.status);
  }

  return parseJsonOrThrow<T>(response);
}
