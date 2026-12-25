import { apiSendJson } from "@/lib/api-client";
import type { AuthResponse } from "@/stores/socket-store.types";

function assertValidAuthResponse(data: AuthResponse): AuthResponse {
  if (!data?.user) {
    throw new Error("Invalid authentication response");
  }
  return data;
}

export async function loginAsGuest(
  username: string,
  avatar?: string,
  guestSecret?: string,
): Promise<AuthResponse> {
  const data = await apiSendJson<AuthResponse>("/api/v1/auth/guest", "POST", {
    username,
    avatar,
    guestSecret,
  });
  return assertValidAuthResponse(data);
}

export async function loginAsAdmin(password: string): Promise<AuthResponse> {
  const data = await apiSendJson<AuthResponse>(
    "/api/v1/auth/admin-login",
    "POST",
    { password },
  );
  if (!data?.user || !data.accessToken) {
    throw new Error("Invalid authentication response");
  }
  return data;
}

export async function refreshAuthToken(): Promise<AuthResponse> {
  const data = await apiSendJson<AuthResponse>(
    "/api/v1/auth/refresh",
    "POST",
    {},
    { timeoutMs: 10_000 },
  );
  return assertValidAuthResponse(data);
}
