// ============================================================
// WebSocket Exception Filter
// ============================================================
//
// Companion to HttpExceptionFilter for Socket.io contexts. The
// WsValidationPipe throws WsValidationError (a RoomError) during
// NestJS parameter resolution, BEFORE the @SubscribeMessage
// handler body runs. That means the per-handler
// `try { … } catch (RoomError) { emitError(…) }` blocks never
// see validation failures, and the only registered global filter
// was the HTTP one — which would call `host.switchToHttp()` on a
// WS context and TypeError on `response.status().send()`.
//
// This filter:
//   1. Early-returns on non-WS contexts (so HTTP requests are
//      still handled by HttpExceptionFilter).
//   2. Maps WsValidationError → ServerEvent.ERROR INVALID_PAYLOAD
//      with the Zod-formatted message (same contract the handler
//      try/catch used to enforce; now enforced at the boundary).
//   3. Maps other RoomError instances → their own code (e.g.
//      UNAUTHORIZED leaking out of a synchronous auth check).
//   4. Maps anything else → INTERNAL_ERROR, logging the full
//      stack for operators and emitting a generic message so
//      server details don't leak to the client.
// ============================================================

import { ArgumentsHost, Catch, ExceptionFilter, Logger } from "@nestjs/common";
import { Socket } from "socket.io";
import {
  ClientEvent,
  ServerEvent,
  ErrorCode,
  RoomError,
  ERROR_MESSAGE_KEYS,
  JoinRoomPayloadSchema,
  type ErrorPayload,
} from "@arena/shared";
import { WsValidationError } from "../pipes/ws-validation.pipe";

const VALID_CLIENT_EVENTS = new Set<string>(Object.values(ClientEvent));

function extractErrorMeta(
  host: ArgumentsHost,
): Pick<ErrorPayload, "failedEvent" | "requestId" | "roomCode"> {
  const wsContext = host.switchToWs();
  const rawPattern = wsContext.getPattern?.();
  const failedEvent =
    typeof rawPattern === "string" && VALID_CLIENT_EVENTS.has(rawPattern)
      ? (rawPattern as ClientEvent)
      : undefined;

  if (failedEvent !== ClientEvent.JOIN_ROOM) {
    return failedEvent !== undefined ? { failedEvent } : {};
  }

  const rawData = wsContext.getData?.();
  const record =
    typeof rawData === "object" && rawData !== null
      ? (rawData as Record<string, unknown>)
      : undefined;
  const parsedRequestId = JoinRoomPayloadSchema.shape.requestId.safeParse(
    record?.requestId,
  );
  const parsedRoomCode = JoinRoomPayloadSchema.shape.roomCode.safeParse(
    record?.roomCode,
  );
  const requestId = parsedRequestId.success ? parsedRequestId.data : undefined;
  const roomCode = parsedRoomCode.success ? parsedRoomCode.data : undefined;

  return {
    failedEvent,
    ...(requestId !== undefined ? { requestId } : {}),
    ...(roomCode !== undefined ? { roomCode } : {}),
  };
}

@Catch()
export class WsExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(WsExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    // Defer to HttpExceptionFilter for HTTP / RPC contexts. This
    // filter only owns WebSocket delivery.
    if (host.getType() !== "ws") {
      return;
    }

    const client = host.switchToWs().getClient<Socket>();
    const meta = extractErrorMeta(host);

    if (exception instanceof WsValidationError) {
      // Translate the key client-side; the wire contract is
      // `Errors.INVALID_PAYLOAD` so locale-aware code can render
      // the matching translation. Per-field validation details
      // travel in `details` so forms can render field-level
      // feedback (e.g. "matchId: required").
      client.emit(ServerEvent.ERROR, {
        code: ErrorCode.INVALID_PAYLOAD,
        message: ERROR_MESSAGE_KEYS[ErrorCode.INVALID_PAYLOAD],
        details: exception.message,
        ...meta,
      });
      return;
    }

    if (exception instanceof RoomError) {
      // Emit the stable i18n key (NOT exception.message) so the
      // locale-aware web layer decides what to display. The raw
      // exception message is only meaningful to operators.
      client.emit(ServerEvent.ERROR, {
        code: exception.code,
        message:
          ERROR_MESSAGE_KEYS[exception.code] ??
          ERROR_MESSAGE_KEYS[ErrorCode.INTERNAL_ERROR],
        ...meta,
      });
      return;
    }

    const err =
      exception instanceof Error ? exception : new Error(String(exception));
    this.logger.error(
      `Unhandled WS exception on socket ${client.id}: ${err.message}`,
      err.stack,
    );
    client.emit(ServerEvent.ERROR, {
      code: ErrorCode.INTERNAL_ERROR,
      message: ERROR_MESSAGE_KEYS[ErrorCode.INTERNAL_ERROR],
      ...meta,
    });
  }
}
