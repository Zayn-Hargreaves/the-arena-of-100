import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  OnGatewayInit,
  ConnectedSocket,
  MessageBody,
} from "@nestjs/websockets";
import { Logger, OnModuleDestroy, Optional, UseFilters } from "@nestjs/common";
import { Server, Socket } from "socket.io";
import {
  // Types
  ClientEvent,
  ServerEvent,
  ErrorCode,
  ERROR_MESSAGE_KEYS,
  type AuthenticatePayload,
  type CardPickPayload,
  type CardPlayPayload,
  type CreateRoomPayload,
  type HeartbeatPayload,
  type JoinRoomPayload,
  type LeaveRoomPayload,
  type RequestSnapshotPayload,
  type SubmitAnswerPayload,
  type VoteBanTopicPayload,
  type JoinMatchmakingPayload,
  // Zod schemas (used by per-event validation pipes below)
  AuthenticatePayloadSchema,
  CardPickPayloadSchema,
  CardPlayPayloadSchema,
  CreateRoomPayloadSchema,
  HeartbeatPayloadSchema,
  JoinRoomPayloadSchema,
  LeaveRoomPayloadSchema,
  RequestSnapshotPayloadSchema,
  StartMatchPayloadSchema,
  SubmitAnswerPayloadSchema,
  VoteBanTopicPayloadSchema,
  JoinMatchmakingPayloadSchema,
} from "@arena/shared";
import {
  AuthHandler,
  RoomHandler,
  MatchHandler,
  MatchmakingHandler,
} from "./handlers";
import { AuthService } from "../modules/auth/auth.service";
import { PresenceService } from "../modules/match/presence.service";
import { GameLoopService } from "../modules/match/game-loop.service";
import { ClusterService } from "../modules/cluster/cluster.service";
import { MatchmakingWorkerService } from "../modules/matchmaking/matchmaking-worker.service";
import { EventLoopLagService } from "../modules/health/services/event-loop-lag.service";
import {
  RuntimeMetricsService,
  resolveGatewayOverloadLagMs,
} from "../modules/health/services/runtime-metrics.service";
import { WsValidationPipe } from "../common/pipes/ws-validation.pipe";
import { WsExceptionFilter } from "../common/filters/ws-exception.filter";
import { resolveCorsOrigins } from "../common/cors";

// Per-event validation pipe instances. Each one is a thin wrapper around
// the corresponding Zod schema. Cached at module level so a single
// instance is shared across all incoming events (the pipe is stateless).
//
// Why this matters (C2): previously the gateway passed the raw payload
// straight to the handler with no runtime validation. A client could
// send { answer: { inject: true } } and corrupt downstream Prisma
// string-column writes, or send { matchId: 123 } (a number) and use it
// as a Redis key. Now any malformed payload is rejected with
// ErrorCode.INVALID_PAYLOAD before any handler code runs.
const AuthenticatePayloadPipe = new WsValidationPipe<AuthenticatePayload>(
  AuthenticatePayloadSchema,
);
const CreateRoomPayloadPipe = new WsValidationPipe<CreateRoomPayload>(
  CreateRoomPayloadSchema,
);
const JoinRoomPayloadPipe = new WsValidationPipe<JoinRoomPayload>(
  JoinRoomPayloadSchema,
);
const LeaveRoomPayloadPipe = new WsValidationPipe<LeaveRoomPayload>(
  LeaveRoomPayloadSchema,
);
const StartMatchPayloadPipe = new WsValidationPipe<{ roomId: string }>(
  StartMatchPayloadSchema,
);
const SubmitAnswerPayloadPipe = new WsValidationPipe<SubmitAnswerPayload>(
  SubmitAnswerPayloadSchema,
);
const CardPickPayloadPipe = new WsValidationPipe<CardPickPayload>(
  CardPickPayloadSchema,
);
const CardPlayPayloadPipe = new WsValidationPipe<CardPlayPayload>(
  CardPlayPayloadSchema,
);
const RequestSnapshotPayloadPipe = new WsValidationPipe<RequestSnapshotPayload>(
  RequestSnapshotPayloadSchema,
);
const VoteBanTopicPayloadPipe = new WsValidationPipe<VoteBanTopicPayload>(
  VoteBanTopicPayloadSchema,
);
const JoinMatchmakingPayloadPipe = new WsValidationPipe<JoinMatchmakingPayload>(
  JoinMatchmakingPayloadSchema,
);
const HeartbeatPayloadPipe = new WsValidationPipe<HeartbeatPayload>(
  HeartbeatPayloadSchema,
);

const EVENT_RATE_LIMIT_WINDOW_MS = 1_000;
const MATCH_EVENT_RATE_LIMIT_MAX = 10;

@WebSocketGateway({
  cors: {
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      if (!origin) {
        callback(null, true);
        return;
      }
      const allowed = resolveCorsOrigins(process.env.CORS_ORIGIN).some(
        (entry) =>
          typeof entry === "string" ? entry === origin : entry.test(origin),
      );
      callback(null, allowed);
    },
    credentials: true,
  },
  namespace: "/game",
  maxHttpBufferSize: 1e5,
  pingInterval: 25_000,
  pingTimeout: 20_000,
  perMessageDeflate: false,
  httpCompression: false,
})
// WsExceptionFilter must be scoped to this gateway (not registered
// globally via APP_FILTER) — two global catch-alls would have the
// Ws filter win every dispatch, drop HTTP requests on the floor,
// and never let the HTTP filter respond. Per-gateway @UseFilters
// keeps the two exception channels independent: HTTP requests
// always go through HttpExceptionFilter, WS requests through
// WsExceptionFilter, no cross-talk.
@UseFilters(WsExceptionFilter)
export class GameGateway
  implements
    OnGatewayInit,
    OnGatewayConnection,
    OnGatewayDisconnect,
    OnModuleDestroy
{
  @WebSocketServer()
  private readonly _server!: Server;

  private readonly logger = new Logger(GameGateway.name);
  private draining = false;
  private readonly rateLimitBuckets = new WeakMap<
    Socket,
    Map<string, { count: number; resetAt: number }>
  >();

  constructor(
    private readonly authHandler: AuthHandler,
    private readonly roomHandler: RoomHandler,
    private readonly matchHandler: MatchHandler,
    private readonly matchmakingHandler: MatchmakingHandler,
    _authService: AuthService,
    private readonly presenceService: PresenceService,
    private readonly gameLoopService: GameLoopService,
    private readonly clusterService: ClusterService,
    private readonly matchmakingWorkerService: MatchmakingWorkerService,
    @Optional() private readonly eventLoopLagService?: EventLoopLagService,
    @Optional() private readonly runtimeMetrics?: RuntimeMetricsService,
  ) {}

  isDraining(): boolean {
    return this.draining;
  }

  /**
   * Enter graceful drain mode: reject new socket connections, room joins/creates,
   * match starts, and matchmaking joins, then close only sockets attached to
   * this instance at the transport layer (without emitting a namespace
   * DISCONNECT packet) so clients auto-reconnect to healthy nodes and other
   * replicas are never disconnected via the Redis adapter.
   * Idempotent across explicit `gracefulShutdown` and Nest `onModuleDestroy()`.
   */
  beginDrain(): void {
    if (this.draining) return;
    this.draining = true;
    this.runtimeMetrics?.setDraining(true);
    this.logger.log(
      "GameGateway entering drain mode; rejecting new connections and closing local sockets",
    );
    // Because @WebSocketGateway specifies namespace: "/game", Nest injects a
    // Socket.IO Namespace whose `.sockets` property is already Map<SocketId, Socket>.
    const localSockets = (
      this._server as unknown as { sockets?: unknown } | undefined
    )?.sockets;
    if (localSockets instanceof Map) {
      // Snapshot values before closing because closing removes entries from the map.
      for (const socket of Array.from(localSockets.values()) as Array<{
        client?: { close?: () => void };
        conn?: { close?: () => void };
      }>) {
        try {
          if (typeof socket.client?.close === "function") {
            socket.client.close();
          } else if (typeof socket.conn?.close === "function") {
            socket.conn.close();
          }
        } catch (err) {
          this.logger.warn(
            `beginDrain: failed to close local socket: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
    }
  }

  onModuleDestroy(): void {
    this.beginDrain();
  }

  afterInit(server: Server) {
    this.presenceService.setServer(server);
    this.gameLoopService.setServer(server);
    this.clusterService.setServer(server);
    this.matchmakingWorkerService.setServer(server);
    this.roomHandler.bindAutoLeftRoomsHook(server);

    server.use((_socket: Socket, next: (err?: Error) => void) => {
      if (this.draining) {
        const err = new Error("SERVER_SHUTTING_DOWN") as Error & {
          data?: Record<string, unknown>;
        };
        err.data = { code: "SERVICE_UNAVAILABLE" };
        next(err);
        return;
      }

      // Authentication is handled exclusively via ClientEvent.AUTHENTICATE
      // (AuthHandler), which joins `player:${userId}`, tracks connection
      // ownership/eviction, and runs reconnection sync.
      next();
    });
  }

  handleConnection(@ConnectedSocket() client: Socket) {
    if (this.draining) {
      client.emit(ServerEvent.ERROR, {
        code: "SERVICE_UNAVAILABLE",
        message: "SERVER_SHUTTING_DOWN",
      });
      if (typeof client.disconnect === "function") {
        client.disconnect(false);
      }
      return;
    }
    this.runtimeMetrics?.onSocketConnected(client.id);
    this.logger.debug(`Client connected: ${client.id}`);
  }

  async handleDisconnect(@ConnectedSocket() client: Socket) {
    this.runtimeMetrics?.onSocketDisconnected(client.id);
    // L2 fix: handleDisconnect is async (queries active rooms, notifies
    // match). Awaiting here means any error from the handler propagates
    // through Nest's lifecycle instead of being swallowed as an
    // unhandled rejection. The handler itself has internal try/catch
    // around the room/match lookup, so a rejection here would only come
    // from a programming bug — and we want those to surface, not hide.
    await this.authHandler.handleDisconnect(client);
    await this.matchmakingHandler.handleDisconnect(client);
  }

  @SubscribeMessage(ClientEvent.JOIN_MATCHMAKING)
  handleJoinMatchmaking(
    @ConnectedSocket() client: Socket,
    @MessageBody(JoinMatchmakingPayloadPipe) payload: JoinMatchmakingPayload,
  ) {
    if (this.rejectIfDraining(client, ClientEvent.JOIN_MATCHMAKING)) return;
    if (this.shouldShedLoad(client, ClientEvent.JOIN_MATCHMAKING)) return;
    this.runtimeMetrics?.recordWsEventHandled();
    return this.matchmakingHandler.handleJoinMatchmaking(client, payload);
  }

  @SubscribeMessage(ClientEvent.LEAVE_MATCHMAKING)
  handleLeaveMatchmaking(@ConnectedSocket() client: Socket) {
    this.runtimeMetrics?.recordWsEventHandled();
    return this.matchmakingHandler.handleLeaveMatchmaking(client);
  }

  @SubscribeMessage(ClientEvent.AUTHENTICATE)
  handleAuthenticate(
    @ConnectedSocket() client: Socket,
    @MessageBody(AuthenticatePayloadPipe) payload: AuthenticatePayload,
  ) {
    this.runtimeMetrics?.recordWsEventHandled();
    return this.authHandler.handleAuthenticate(client, payload);
  }

  @SubscribeMessage(ClientEvent.CREATE_ROOM)
  handleCreateRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody(CreateRoomPayloadPipe) payload: CreateRoomPayload,
  ) {
    if (this.rejectIfDraining(client, ClientEvent.CREATE_ROOM)) return;
    if (this.shouldShedLoad(client, ClientEvent.CREATE_ROOM)) return;
    this.runtimeMetrics?.recordWsEventHandled();
    return this.roomHandler.handleCreateRoom(client, payload);
  }

  @SubscribeMessage(ClientEvent.JOIN_ROOM)
  handleJoinRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody(JoinRoomPayloadPipe) payload: JoinRoomPayload,
  ) {
    const extra: Record<string, unknown> = {
      roomCode: payload.roomCode,
      ...(payload.requestId !== undefined
        ? { requestId: payload.requestId }
        : {}),
    };
    if (this.rejectIfDraining(client, ClientEvent.JOIN_ROOM, extra)) return;
    if (this.shouldShedLoad(client, ClientEvent.JOIN_ROOM, extra)) return;
    this.runtimeMetrics?.recordWsEventHandled();
    return this.roomHandler.handleJoinRoom(client, payload);
  }

  @SubscribeMessage(ClientEvent.LEAVE_ROOM)
  handleLeaveRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody(LeaveRoomPayloadPipe) payload: LeaveRoomPayload,
  ) {
    this.runtimeMetrics?.recordWsEventHandled();
    return this.roomHandler.handleLeaveRoom(client, this._server, payload);
  }

  @SubscribeMessage(ClientEvent.START_MATCH)
  handleStartMatch(
    @ConnectedSocket() client: Socket,
    @MessageBody(StartMatchPayloadPipe) payload: { roomId: string },
  ) {
    if (this.rejectIfDraining(client, ClientEvent.START_MATCH)) return;
    this.runtimeMetrics?.recordWsEventHandled();
    return this.matchHandler.handleStartMatch(client, this._server, payload);
  }

  @SubscribeMessage(ClientEvent.SUBMIT_ANSWER)
  handleSubmitAnswer(
    @ConnectedSocket() client: Socket,
    @MessageBody(SubmitAnswerPayloadPipe) payload: SubmitAnswerPayload,
  ) {
    if (
      !this.allowEvent(
        client,
        ClientEvent.SUBMIT_ANSWER,
        MATCH_EVENT_RATE_LIMIT_MAX,
        EVENT_RATE_LIMIT_WINDOW_MS,
        { matchId: payload.matchId, submissionId: payload.submissionId },
      )
    ) {
      return;
    }
    this.runtimeMetrics?.recordWsEventHandled();
    return this.matchHandler.handleSubmitAnswer(client, payload);
  }

  @SubscribeMessage(ClientEvent.CARD_PICK)
  handleCardPick(
    @ConnectedSocket() client: Socket,
    @MessageBody(CardPickPayloadPipe) payload: CardPickPayload,
  ) {
    if (
      !this.allowEvent(
        client,
        ClientEvent.CARD_PICK,
        MATCH_EVENT_RATE_LIMIT_MAX,
        EVENT_RATE_LIMIT_WINDOW_MS,
        { matchId: payload.matchId, commandId: payload.commandId },
      )
    ) {
      return;
    }
    this.runtimeMetrics?.recordWsEventHandled();
    return this.matchHandler.handleCardPick(client, this._server, payload);
  }

  @SubscribeMessage(ClientEvent.CARD_PLAY)
  handleCardPlay(
    @ConnectedSocket() client: Socket,
    @MessageBody(CardPlayPayloadPipe) payload: CardPlayPayload,
  ) {
    if (
      !this.allowEvent(
        client,
        ClientEvent.CARD_PLAY,
        MATCH_EVENT_RATE_LIMIT_MAX,
        EVENT_RATE_LIMIT_WINDOW_MS,
        { matchId: payload.matchId, commandId: payload.commandId },
      )
    ) {
      return;
    }
    this.runtimeMetrics?.recordWsEventHandled();
    return this.matchHandler.handleCardPlay(client, this._server, payload);
  }

  @SubscribeMessage(ClientEvent.VOTE_BAN_TOPIC)
  handleVoteBanTopic(
    @ConnectedSocket() client: Socket,
    @MessageBody(VoteBanTopicPayloadPipe) payload: VoteBanTopicPayload,
  ) {
    if (
      !this.allowEvent(
        client,
        ClientEvent.VOTE_BAN_TOPIC,
        MATCH_EVENT_RATE_LIMIT_MAX,
        EVENT_RATE_LIMIT_WINDOW_MS,
        {
          matchId: payload.matchId,
          ...(payload.commandId ? { commandId: payload.commandId } : {}),
        },
      )
    ) {
      return;
    }
    this.runtimeMetrics?.recordWsEventHandled();
    return this.matchHandler.handleVoteBanTopic(client, this._server, payload);
  }

  @SubscribeMessage(ClientEvent.REQUEST_SNAPSHOT)
  handleRequestSnapshot(
    @ConnectedSocket() client: Socket,
    @MessageBody(RequestSnapshotPayloadPipe) payload: RequestSnapshotPayload,
  ) {
    const extra = { matchId: payload.matchId };
    if (this.shouldShedLoad(client, ClientEvent.REQUEST_SNAPSHOT, extra)) {
      return;
    }
    if (
      !this.allowEvent(
        client,
        ClientEvent.REQUEST_SNAPSHOT,
        MATCH_EVENT_RATE_LIMIT_MAX,
        EVENT_RATE_LIMIT_WINDOW_MS,
        extra,
      )
    ) {
      return;
    }
    this.runtimeMetrics?.recordWsEventHandled();
    return this.matchHandler.handleRequestSnapshot(client, payload);
  }

  @SubscribeMessage(ClientEvent.PING)
  handlePing(@ConnectedSocket() client: Socket) {
    this.runtimeMetrics?.recordWsEventHandled();
    client.emit(ServerEvent.PONG, { timestamp: Date.now() });
  }

  @SubscribeMessage(ClientEvent.HEARTBEAT)
  async handleHeartbeat(
    @ConnectedSocket() client: Socket,
    @MessageBody(HeartbeatPayloadPipe) payload: HeartbeatPayload,
  ) {
    this.runtimeMetrics?.recordWsEventHandled();
    const userId = client.data.userId as string | undefined;
    if (!userId || !payload.roomId) return;

    try {
      // Verify the user actually belongs to this room before touching presence.
      // We use the socket's own `rooms` set (kept in sync by Socket.IO on
      // join/leave) instead of querying the DB via getUserActiveRooms, which
      // would overwhelm DB/CPU at scale when heartbeats fire every few seconds
      // per player. The handler that joined the room already gated membership
      // server-side, so this client.rooms.has() check is authoritative for
      // the lifetime of the socket.
      if (!client.rooms.has(`room:${payload.roomId}`)) return;

      await this.presenceService.updatePresence(payload.roomId, userId);
    } catch (error) {
      this.logger.warn(
        `Heartbeat presence update failed for user ${userId} in room ${payload.roomId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  private rejectIfDraining(
    client: Socket,
    event: ClientEvent,
    extra: Record<string, unknown> = {},
  ): boolean {
    if (!this.draining) return false;
    client.emit(ServerEvent.ERROR, {
      code: "SERVICE_UNAVAILABLE",
      message: "SERVER_SHUTTING_DOWN",
      failedEvent: event,
      ...extra,
    });
    return true;
  }

  private shouldShedLoad(
    client: Socket,
    event: ClientEvent,
    extra: Record<string, unknown> = {},
  ): boolean {
    const overloadThresholdMs = resolveGatewayOverloadLagMs();
    if (overloadThresholdMs <= 0 || !this.eventLoopLagService) {
      this.runtimeMetrics?.setBackpressureActive(false);
      return false;
    }

    const lag = this.eventLoopLagService.getCachedLagSnapshot();
    const isOverloaded = lag !== null && lag.p99Ms > overloadThresholdMs;
    this.runtimeMetrics?.setBackpressureActive(isOverloaded);

    if (!isOverloaded) {
      return false;
    }

    this.runtimeMetrics?.recordWsEventShed();
    client.emit(ServerEvent.ERROR, {
      code: ErrorCode.RATE_LIMITED,
      message: ERROR_MESSAGE_KEYS[ErrorCode.RATE_LIMITED],
      failedEvent: event,
      ...extra,
    });
    return true;
  }

  private allowEvent(
    client: Socket,
    event: ClientEvent,
    maxPerWindow: number,
    windowMs: number,
    extra: Record<string, unknown> = {},
  ): boolean {
    const now = Date.now();
    let buckets = this.rateLimitBuckets.get(client);
    if (!buckets) {
      buckets = new Map();
      this.rateLimitBuckets.set(client, buckets);
    }
    const existing = buckets.get(event);
    if (!existing || now >= existing.resetAt) {
      buckets.set(event, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (existing.count >= maxPerWindow) {
      this.runtimeMetrics?.recordWsEventRateLimited();
      client.emit(ServerEvent.ERROR, {
        code: ErrorCode.RATE_LIMITED,
        message: ERROR_MESSAGE_KEYS[ErrorCode.RATE_LIMITED],
        failedEvent: event,
        ...extra,
      });
      return false;
    }
    existing.count += 1;
    return true;
  }
}
