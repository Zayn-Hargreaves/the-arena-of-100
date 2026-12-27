import { apiFetch } from "@/lib/api";
import {
  ApiError,
  JsonParseError,
  TimeoutError,
  apiGetJson,
  apiSend,
  apiSendJson,
  buildRequestSignal,
  createHeaders,
  isAbortError,
  parseError,
  parseErrorPayload,
  unwrapApiData,
  type ApiGetOptions,
} from "@/lib/api-client";

export type ServiceHealthStatus = "connected" | "disconnected";

export interface ServiceHealth {
  status: ServiceHealthStatus;
  latency?: number;
}

export interface MonitoringResponse {
  cpuUsage?: number | null;
  memoryUsageMb?: number;
  totalMemoryMb?: number;
  roomCount?: number;
}

export interface HealthCheckResponse {
  status?: string;
  timestamp?: string;
  uptime?: number;
  services?: {
    database?: ServiceHealth;
    redis?: ServiceHealth;
  };
}

export interface TerminateRoomResponse {
  success: boolean;
  partial?: boolean;
  cleanupError?: string;
  roomId: string;
  matchId: string | null;
  message: string;
  terminatedAt?: number;
  reason?: string;
}

export async function getAdminMonitoring(
  options?: ApiGetOptions,
): Promise<MonitoringResponse> {
  return apiGetJson<MonitoringResponse>("/api/v1/health/monitoring", {
    credentials: "include",
    ...options,
  });
}

function isServiceHealthStatus(value: unknown): value is ServiceHealthStatus {
  return value === "connected" || value === "disconnected";
}

function isHealthCheckResponse(raw: unknown): raw is HealthCheckResponse {
  if (!raw || typeof raw !== "object") return false;
  const services = (raw as { services?: unknown }).services;
  if (!services || typeof services !== "object") return false;
  const dbStatus = (services as { database?: { status?: unknown } }).database
    ?.status;
  const redisStatus = (services as { redis?: { status?: unknown } }).redis
    ?.status;
  return isServiceHealthStatus(dbStatus) || isServiceHealthStatus(redisStatus);
}

/**
 * Fetches `/api/v1/health` and preserves structured per-dependency diagnostics
 * on HTTP 503 (degraded readiness). Any other non-2xx status, non-diagnostic
 * 503 body (e.g. proxy HTML), timeout, abort, or network failure still rejects.
 */
export async function getAdminHealth(
  options?: ApiGetOptions,
): Promise<HealthCheckResponse> {
  const request =
    options?.timeoutMs !== undefined
      ? buildRequestSignal(options.signal, options.timeoutMs)
      : null;
  const effectiveSignal = request ? request.signal : options?.signal;

  try {
    const response = await apiFetch("/api/v1/health", {
      headers: createHeaders(options?.token),
      credentials: options?.credentials ?? "include",
      ...(effectiveSignal ? { signal: effectiveSignal } : {}),
    });

    if (response.status === 503) {
      let raw: unknown;
      try {
        raw = await response.json();
      } catch (error) {
        if (isAbortError(error)) {
          throw error;
        }
        throw new ApiError(
          `Request failed with status ${response.status}`,
          response.status,
        );
      }

      const unwrapped = unwrapApiData(raw);
      if (isHealthCheckResponse(unwrapped)) {
        return unwrapped;
      }

      throw new ApiError(
        parseErrorPayload(raw) ??
          `Request failed with status ${response.status}`,
        response.status,
      );
    }

    if (!response.ok) {
      let message = `Request failed with status ${response.status}`;
      try {
        message = await parseError(response);
      } catch {
        // Preserve HTTP status if error body reading is aborted or fails.
      }
      throw new ApiError(message, response.status);
    }

    if (request?.wasTimeout()) {
      throw new TimeoutError();
    }
    if (request?.signal.aborted) {
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    }

    try {
      const raw = (await response.json()) as unknown;
      return unwrapApiData(raw) as HealthCheckResponse;
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }
      throw new JsonParseError(
        error instanceof Error ? error.message : "Failed to parse response",
      );
    }
  } catch (error) {
    if (error instanceof ApiError && error.status > 0) {
      throw error;
    }
    if (request?.wasTimeout()) {
      throw new TimeoutError();
    }
    throw error;
  } finally {
    request?.cancel();
  }
}

export async function syncAdminQuestions(token?: string): Promise<void> {
  return apiSend("/api/v1/admin/questions/sync", "POST", {}, token);
}

export async function resetAdminSystem(token?: string): Promise<void> {
  return apiSend("/api/v1/admin/system/reset", "POST", {}, token);
}

export async function terminateAdminRoom(
  roomId: string,
  message?: string,
  token?: string,
): Promise<TerminateRoomResponse> {
  return apiSendJson<TerminateRoomResponse>(
    `/api/v1/admin/rooms/${encodeURIComponent(roomId)}/terminate`,
    "POST",
    { message },
    token,
  );
}
