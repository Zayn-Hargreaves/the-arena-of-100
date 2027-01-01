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
import { Logger, UseFilters } from "@nestjs/common";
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
    origin: resolveCorsOrigins(process.env.CORS_ORIGIN),
    credentials: true,
  },
  namespace: "/game",
  maxHttpBufferSize: 1e5,
  pingInterval: 25_000,
  pingTimeout: 20_000,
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
  implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect
{
  @WebSocketServer()
  private readonly _server!: Server;

  private readonly logger = new Logger(GameGateway.name);
  private readonly rateLimitBuckets = new WeakMap<
    Socket,
    Map<string, { count: number; resetAt: number }>
  >();

  constructor(
    private readonly authHandler: AuthHandler,
    private readonly roomHandler: RoomHandler,
    private readonly matchHandler: MatchHandler,
    private readonly matchmakingHandler: MatchmakingHandler,
    private readonly authService: AuthService,
    private readonly presenceService: PresenceService,
    private readonly gameLoopService: GameLoopService,
    private readonly clusterService: ClusterService,
    private readonly matchmakingWorkerService: MatchmakingWorkerService,
  ) {}

  afterInit(server: Server) {
    this.presenceService.setServer(server);
    this.gameLoopService.setServer(server);
    this.clusterService.setServer(server);
    this.matchmakingWorkerService.setServer(server);
    this.roomHandler.bindAutoLeftRoomsHook(server);

    server.use((socket: Socket, next: (err?: Error) => void) => {
      let token = socket.handshake.auth?.token;

      if (!token) {
        const authHeader = socket.handshake.headers?.authorization;
        if (authHeader) {
          token = authHeader.startsWith("Bearer ")
            ? authHeader.replace("Bearer ", "").trim()
            : authHeader.trim();
        }
      }

      if (token) {
        try {
          const decoded = this.authService.verifyToken(token);
          socket.data.userId = decoded.userId;
          socket.data.username = decoded.username;
          this.logger.debug(
            `Handshake authentication successful for user: ${decoded.username}`,
          );
        } catch (error) {
          this.logger.warn(
            `Handshake authentication failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }

      next();
    });
  }

  handleConnection(@ConnectedSocket() client: Socket) {
    this.logger.debug(`Client connected: ${client.id}`);
  }

  async handleDisconnect(@ConnectedSocket() client: Socket) {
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
    return this.matchmakingHandler.handleJoinMatchmaking(client, payload);
  }

  @SubscribeMessage(ClientEvent.LEAVE_MATCHMAKING)
  handleLeaveMatchmaking(@ConnectedSocket() client: Socket) {
    return this.matchmakingHandler.handleLeaveMatchmaking(client);
  }

  @SubscribeMessage(ClientEvent.AUTHENTICATE)
  handleAuthenticate(
    @ConnectedSocket() client: Socket,
    @MessageBody(AuthenticatePayloadPipe) payload: AuthenticatePayload,
  ) {
    return this.authHandler.handleAuthenticate(client, payload);
  }

  @SubscribeMessage(ClientEvent.CREATE_ROOM)
  handleCreateRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody(CreateRoomPayloadPipe) payload: CreateRoomPayload,
  ) {
    return this.roomHandler.handleCreateRoom(client, payload);
  }

  @SubscribeMessage(ClientEvent.JOIN_ROOM)
  handleJoinRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody(JoinRoomPayloadPipe) payload: JoinRoomPayload,
  ) {
    return this.roomHandler.handleJoinRoom(client, payload);
  }

  @SubscribeMessage(ClientEvent.LEAVE_ROOM)
  handleLeaveRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody(LeaveRoomPayloadPipe) payload: LeaveRoomPayload,
  ) {
    return this.roomHandler.handleLeaveRoom(client, this._server, payload);
  }

  @SubscribeMessage(ClientEvent.START_MATCH)
  handleStartMatch(
    @ConnectedSocket() client: Socket,
    @MessageBody(StartMatchPayloadPipe) payload: { roomId: string },
  ) {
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
        { submissionId: payload.submissionId },
      )
    ) {
      return;
    }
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
        { commandId: payload.commandId },
      )
    ) {
      return;
    }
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
        { commandId: payload.commandId },
      )
    ) {
      return;
    }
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
        payload.commandId ? { commandId: payload.commandId } : {},
      )
    ) {
      return;
    }
    return this.matchHandler.handleVoteBanTopic(client, this._server, payload);
  }

  @SubscribeMessage(ClientEvent.REQUEST_SNAPSHOT)
  handleRequestSnapshot(
    @ConnectedSocket() client: Socket,
    @MessageBody(RequestSnapshotPayloadPipe) payload: RequestSnapshotPayload,
  ) {
    if (
      !this.allowEvent(
        client,
        ClientEvent.REQUEST_SNAPSHOT,
        MATCH_EVENT_RATE_LIMIT_MAX,
        EVENT_RATE_LIMIT_WINDOW_MS,
      )
    ) {
      return;
    }
    return this.matchHandler.handleRequestSnapshot(client, payload);
  }

  @SubscribeMessage(ClientEvent.PING)
  handlePing(@ConnectedSocket() client: Socket) {
    client.emit(ServerEvent.PONG, { timestamp: Date.now() });
  }

  @SubscribeMessage(ClientEvent.HEARTBEAT)
  async handleHeartbeat(
    @ConnectedSocket() client: Socket,
    @MessageBody(HeartbeatPayloadPipe) payload: HeartbeatPayload,
  ) {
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
