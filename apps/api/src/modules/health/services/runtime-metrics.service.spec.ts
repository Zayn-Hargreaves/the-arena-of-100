import { describe, it, expect, afterEach } from "vitest";
import {
  DEFAULT_GATEWAY_OVERLOAD_LAG_MS,
  RuntimeMetricsService,
  formatPrometheusMetrics,
  nonNegativeIntEnv,
  resolveGatewayOverloadLagMs,
} from "./runtime-metrics.service";

describe("nonNegativeIntEnv & resolveGatewayOverloadLagMs", () => {
  const ORIGINAL_OVERLOAD = process.env.GATEWAY_OVERLOAD_LAG_MS;

  afterEach(() => {
    if (ORIGINAL_OVERLOAD === undefined) {
      delete process.env.GATEWAY_OVERLOAD_LAG_MS;
    } else {
      process.env.GATEWAY_OVERLOAD_LAG_MS = ORIGINAL_OVERLOAD;
    }
  });

  it("parses 0 as 0 (disable threshold) and positive integers", () => {
    expect(nonNegativeIntEnv("0", 250)).toBe(0);
    expect(nonNegativeIntEnv(" 150 ", 250)).toBe(150);
  });

  it("falls back for invalid, negative, or missing inputs", () => {
    expect(nonNegativeIntEnv(undefined, 250)).toBe(250);
    expect(nonNegativeIntEnv("", 250)).toBe(250);
    expect(nonNegativeIntEnv("-10", 250)).toBe(250);
    expect(nonNegativeIntEnv("250ms", 250)).toBe(250);
    expect(nonNegativeIntEnv("12.5", 250)).toBe(250);
  });

  it("resolves GATEWAY_OVERLOAD_LAG_MS with default 250", () => {
    delete process.env.GATEWAY_OVERLOAD_LAG_MS;
    expect(resolveGatewayOverloadLagMs()).toBe(DEFAULT_GATEWAY_OVERLOAD_LAG_MS);

    process.env.GATEWAY_OVERLOAD_LAG_MS = "0";
    expect(resolveGatewayOverloadLagMs()).toBe(0);

    process.env.GATEWAY_OVERLOAD_LAG_MS = "400";
    expect(resolveGatewayOverloadLagMs()).toBe(400);
  });
});

describe("RuntimeMetricsService", () => {
  it("tracks connected sockets idempotently and never goes negative", () => {
    const svc = new RuntimeMetricsService();

    svc.onSocketDisconnected("unknown-socket");
    expect(svc.getSnapshot().connectedSockets).toBe(0);

    svc.onSocketConnected("s1");
    svc.onSocketConnected("s1");
    svc.onSocketConnected("s2");
    expect(svc.getSnapshot().connectedSockets).toBe(2);

    svc.onSocketDisconnected("s1");
    expect(svc.getSnapshot().connectedSockets).toBe(1);
    svc.onSocketDisconnected("s1");
    expect(svc.getSnapshot().connectedSockets).toBe(1);
    svc.onSocketDisconnected("s2");
    expect(svc.getSnapshot().connectedSockets).toBe(0);
  });

  it("tracks handled, rate-limited, shed counters, backpressure, and drain state", () => {
    const svc = new RuntimeMetricsService();
    svc.recordWsEventHandled();
    svc.recordWsEventHandled();
    svc.recordWsEventRateLimited();
    svc.recordWsEventShed();
    svc.recordWsEventShed();
    svc.recordWsEventShed();
    svc.setBackpressureActive(true);
    svc.setDraining(true);

    expect(svc.getSnapshot()).toEqual({
      connectedSockets: 0,
      wsEventsHandled: 2,
      wsEventsRateLimited: 1,
      wsEventsShed: 3,
      backpressureActive: true,
      draining: true,
    });
  });
});

describe("formatPrometheusMetrics", () => {
  it("formats Prometheus 0.0.4 text exposition with HELP, TYPE, and safe numeric values", () => {
    const text = formatPrometheusMetrics({
      rssBytes: 104857600,
      heapUsedBytes: 52428800,
      lagMaxMs: 18.5,
      lagMeanMs: 2.25,
      lagP99Ms: 12.1,
      activeWsConnections: 42,
      wsEventsHandled: 1000,
      wsEventsRateLimited: 7,
      wsEventsShed: 3,
      backpressureActive: true,
      draining: false,
      activeRoomCount: 6,
    });

    expect(text.endsWith("\n")).toBe(true);
    expect(text).toContain("# TYPE arena_process_resident_memory_bytes gauge");
    expect(text).toContain("arena_process_resident_memory_bytes 104857600");
    expect(text).toContain("arena_process_heap_used_bytes 52428800");
    expect(text).toContain("arena_event_loop_lag_max_ms 18.5");
    expect(text).toContain("arena_event_loop_lag_mean_ms 2.25");
    expect(text).toContain("arena_event_loop_lag_p99_ms 12.1");
    expect(text).toContain("arena_ws_connections_active 42");
    expect(text).toContain("# TYPE arena_ws_events_handled_total counter");
    expect(text).toContain("arena_ws_events_handled_total 1000");
    expect(text).toContain("arena_ws_events_rate_limited_total 7");
    expect(text).toContain("arena_ws_events_shed_total 3");
    expect(text).toContain("arena_ws_backpressure_active 1");
    expect(text).toContain("arena_ws_draining 0");
    expect(text).toContain("arena_active_rooms 6");
  });

  it("coerces non-finite numbers to 0 so scrapers never receive NaN or Infinity", () => {
    const text = formatPrometheusMetrics({
      rssBytes: Number.NaN,
      heapUsedBytes: Number.POSITIVE_INFINITY,
      lagMaxMs: 0,
      lagMeanMs: 0,
      lagP99Ms: 0,
      activeWsConnections: 0,
      wsEventsHandled: 0,
      wsEventsRateLimited: 0,
      wsEventsShed: 0,
      backpressureActive: false,
      draining: false,
      activeRoomCount: 0,
    });

    expect(text).not.toContain("NaN");
    expect(text).not.toContain("Infinity");
    expect(text).toContain("arena_process_resident_memory_bytes 0");
    expect(text).toContain("arena_process_heap_used_bytes 0");
  });
});
