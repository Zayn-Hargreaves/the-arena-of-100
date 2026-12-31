// ============================================================
// Runtime Metrics Service
//
// Zero-dependency in-process runtime metrics collector for the
// WebSocket gateway and Prometheus `/health/metrics` endpoint.
// ============================================================

import { Injectable } from "@nestjs/common";

export const DEFAULT_GATEWAY_OVERLOAD_LAG_MS = 250;
export const PROMETHEUS_CONTENT_TYPE =
  "text/plain; version=0.0.4; charset=utf-8";

/**
 * Strict non-negative integer env parser. Unlike `positiveIntEnv`, `"0"` is
 * valid and returned as `0` so operators can disable thresholds such as
 * `GATEWAY_OVERLOAD_LAG_MS=0`.
 */
export function nonNegativeIntEnv(
  raw: string | undefined,
  fallback: number,
): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^[0-9]+$/.test(trimmed)) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

export function resolveGatewayOverloadLagMs(): number {
  return nonNegativeIntEnv(
    process.env.GATEWAY_OVERLOAD_LAG_MS,
    DEFAULT_GATEWAY_OVERLOAD_LAG_MS,
  );
}

export interface RuntimeMetricsSnapshot {
  connectedSockets: number;
  wsEventsHandled: number;
  wsEventsRateLimited: number;
  wsEventsShed: number;
  backpressureActive: boolean;
  draining: boolean;
}

export interface PrometheusMetricsInput {
  rssBytes: number;
  heapUsedBytes: number;
  lagMaxMs: number;
  lagMeanMs: number;
  lagP99Ms: number;
  activeWsConnections: number;
  wsEventsHandled: number;
  wsEventsRateLimited: number;
  wsEventsShed: number;
  backpressureActive: boolean;
  draining: boolean;
  activeRoomCount: number;
}

function safeMetricNumber(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

interface MetricDefinition {
  name: string;
  help: string;
  type: "gauge" | "counter";
  value: number;
}

/**
 * Format runtime and process telemetry into Prometheus text exposition format
 * (version 0.0.4).
 */
export function formatPrometheusMetrics(input: PrometheusMetricsInput): string {
  const metrics: MetricDefinition[] = [
    {
      name: "arena_process_resident_memory_bytes",
      help: "Resident set size memory in bytes.",
      type: "gauge",
      value: input.rssBytes,
    },
    {
      name: "arena_process_heap_used_bytes",
      help: "V8 heap used memory in bytes.",
      type: "gauge",
      value: input.heapUsedBytes,
    },
    {
      name: "arena_event_loop_lag_max_ms",
      help: "Maximum observed event loop lag in milliseconds.",
      type: "gauge",
      value: input.lagMaxMs,
    },
    {
      name: "arena_event_loop_lag_mean_ms",
      help: "Mean observed event loop lag in milliseconds.",
      type: "gauge",
      value: input.lagMeanMs,
    },
    {
      name: "arena_event_loop_lag_p99_ms",
      help: "99th percentile event loop lag in milliseconds.",
      type: "gauge",
      value: input.lagP99Ms,
    },
    {
      name: "arena_ws_connections_active",
      help: "Current active WebSocket connections on this instance.",
      type: "gauge",
      value: input.activeWsConnections,
    },
    {
      name: "arena_ws_events_handled_total",
      help: "Total WebSocket events handled by the gateway.",
      type: "counter",
      value: input.wsEventsHandled,
    },
    {
      name: "arena_ws_events_rate_limited_total",
      help: "Total WebSocket events rejected by per-socket rate limiting.",
      type: "counter",
      value: input.wsEventsRateLimited,
    },
    {
      name: "arena_ws_events_shed_total",
      help: "Total WebSocket events shed due to event-loop lag backpressure.",
      type: "counter",
      value: input.wsEventsShed,
    },
    {
      name: "arena_ws_backpressure_active",
      help: "Whether gateway event-loop lag backpressure shedding is active (1 or 0).",
      type: "gauge",
      value: input.backpressureActive ? 1 : 0,
    },
    {
      name: "arena_ws_draining",
      help: "Whether gateway graceful drain is active (1 or 0).",
      type: "gauge",
      value: input.draining ? 1 : 0,
    },
    {
      name: "arena_active_rooms",
      help: "Current number of active rooms (WAITING, COUNTDOWN, STARTING, or IN_GAME).",
      type: "gauge",
      value: input.activeRoomCount,
    },
  ];

  const lines: string[] = [];
  for (const metric of metrics) {
    lines.push(
      `# HELP ${metric.name} ${metric.help}`,
      `# TYPE ${metric.name} ${metric.type}`,
      `${metric.name} ${safeMetricNumber(metric.value)}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

@Injectable()
export class RuntimeMetricsService {
  private readonly connectedSocketIds = new Set<string>();
  private wsEventsHandled = 0;
  private wsEventsRateLimited = 0;
  private wsEventsShed = 0;
  private backpressureActive = false;
  private draining = false;

  onSocketConnected(socketId: string): void {
    if (socketId) {
      this.connectedSocketIds.add(socketId);
    }
  }

  onSocketDisconnected(socketId: string): void {
    if (socketId) {
      this.connectedSocketIds.delete(socketId);
    }
  }

  recordWsEventHandled(): void {
    this.wsEventsHandled += 1;
  }

  recordWsEventRateLimited(): void {
    this.wsEventsRateLimited += 1;
  }

  recordWsEventShed(): void {
    this.wsEventsShed += 1;
  }

  setBackpressureActive(active: boolean): void {
    this.backpressureActive = active;
  }

  setDraining(draining: boolean): void {
    this.draining = draining;
  }

  getSnapshot(): RuntimeMetricsSnapshot {
    return {
      connectedSockets: this.connectedSocketIds.size,
      wsEventsHandled: this.wsEventsHandled,
      wsEventsRateLimited: this.wsEventsRateLimited,
      wsEventsShed: this.wsEventsShed,
      backpressureActive: this.backpressureActive,
      draining: this.draining,
    };
  }
}
