// ============================================================
// Metrics Auth Guard
//
// Protects `GET /api/v1/health/metrics` with Admin JWT auth by
// default while allowing unauthenticated Prometheus scrapes when
// `METRICS_PUBLIC=true` is explicitly configured.
// ============================================================

import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  Optional,
  UnauthorizedException,
} from "@nestjs/common";
import { Role } from "@prisma/client";
import { AuthService } from "../../auth/auth.service";
import { ACCESS_TOKEN_COOKIE, getCookieValue } from "../../auth/auth-cookie";

@Injectable()
export class MetricsAuthGuard implements CanActivate {
  constructor(@Optional() private readonly authService?: AuthService) {}

  canActivate(context: ExecutionContext): boolean {
    if (process.env.METRICS_PUBLIC?.trim().toLowerCase() === "true") {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const rawAuthHeader = request.headers?.authorization;
    const authHeader =
      typeof rawAuthHeader === "string" ? rawAuthHeader : undefined;
    const bearerMatch = authHeader?.match(/^Bearer\s+(.*)$/i);
    const headerToken = bearerMatch ? bearerMatch[1].trim() : undefined;
    const cookieToken = getCookieValue(
      request.headers?.cookie,
      ACCESS_TOKEN_COOKIE,
    );
    const token = headerToken || cookieToken || undefined;

    if (!token || !this.authService) {
      throw new UnauthorizedException(
        "Missing or invalid authorization header",
      );
    }

    let payload: unknown;
    try {
      payload = this.authService.verifyToken(token);
    } catch {
      throw new UnauthorizedException("Invalid or expired token");
    }

    if (
      !payload ||
      typeof payload !== "object" ||
      !("userId" in payload) ||
      !("username" in payload)
    ) {
      throw new UnauthorizedException("Invalid token payload");
    }

    const role = (payload as { role?: unknown }).role;
    if (role !== Role.ADMIN) {
      throw new ForbiddenException(
        `Authorization failed: User role '${String(role)}' is not authorized. Required roles: ${Role.ADMIN}`,
      );
    }

    request.user = payload;
    return true;
  }
}
