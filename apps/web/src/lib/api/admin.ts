import { apiGetJson, apiSendJson, type ApiGetOptions } from "@/lib/api-client";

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

export async function getAdminHealth(
  options?: ApiGetOptions,
): Promise<HealthCheckResponse> {
  return apiGetJson<HealthCheckResponse>("/api/v1/health", {
    credentials: "include",
    ...options,
  });
}

export async function syncAdminQuestions(token?: string): Promise<unknown> {
  return apiSendJson<unknown>(
    "/api/v1/admin/questions/sync",
    "POST",
    {},
    token,
  );
}

export async function resetAdminSystem(token?: string): Promise<unknown> {
  return apiSendJson<unknown>("/api/v1/admin/system/reset", "POST", {}, token);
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
