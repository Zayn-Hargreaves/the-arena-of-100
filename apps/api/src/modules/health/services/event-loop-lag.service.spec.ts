// ============================================================
// EventLoopLagService unit tests
//
// `monitorEventLoopDelay` is a native Node.js API that cannot be
// meaningfully controlled in unit tests.  We test the service's
// behaviour by replacing the private `histogram` property with a
// controlled stub after construction, mirroring the same pattern
// used for other native-backed services in this codebase
// (e.g. CpuSamplerService tests stub `process.cpuUsage`).
//
// Strategy:
//   - onModuleInit: call it, then assert the histogram is
//     non-null and `.enable()` was invoked.
//   - onModuleDestroy: replace histogram with stub that has
//     a `disable` spy; assert it is called.
//   - sample() paths: set `count` and data on the stub to
//     exercise every branch without spinning real timers.
// ============================================================

import { describe, it, expect, vi, afterEach } from "vitest";
import { EventLoopLagService } from "./event-loop-lag.service";
import { monitorEventLoopDelay } from "node:perf_hooks";

vi.mock("node:perf_hooks", () => {
  return {
    monitorEventLoopDelay: vi.fn(),
  };
});

// Minimal IntervalHistogram stub — only the fields/methods
// exercised by EventLoopLagService.
function makeHistogramStub({
  count = 0,
  max = 0,
  mean = 0,
  p99 = 0,
}: {
  count?: number;
  max?: number;
  mean?: number;
  p99?: number;
} = {}) {
  return {
    count,
    max,
    mean,
    enable: vi.fn(),
    disable: vi.fn(),
    reset: vi.fn(),
    percentile: vi.fn().mockReturnValue(p99),
  };
}

describe("EventLoopLagService", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("onModuleInit", () => {
    it("creates dedicated monitoring and backpressure histograms and enables both", () => {
      const monitoringHistogram = makeHistogramStub();
      const backpressureHistogram = makeHistogramStub();
      vi.mocked(monitorEventLoopDelay)
        .mockReturnValueOnce(monitoringHistogram as any)
        .mockReturnValueOnce(backpressureHistogram as any);

      const svc = new EventLoopLagService();

      // histograms must be null before init
      expect((svc as any).histogram).toBeNull();
      expect((svc as any).backpressureHistogram).toBeNull();

      svc.onModuleInit();

      expect((svc as any).histogram).toBe(monitoringHistogram);
      expect((svc as any).backpressureHistogram).toBe(backpressureHistogram);
      expect(monitorEventLoopDelay).toHaveBeenCalledTimes(2);
      expect(monitorEventLoopDelay).toHaveBeenNthCalledWith(1, {
        resolution: 10,
      });
      expect(monitorEventLoopDelay).toHaveBeenNthCalledWith(2, {
        resolution: 10,
      });
      expect(monitoringHistogram.enable).toHaveBeenCalledTimes(1);
      expect(backpressureHistogram.enable).toHaveBeenCalledTimes(1);

      // Clean up so Node stops both background samplers.
      svc.onModuleDestroy();
      expect(monitoringHistogram.disable).toHaveBeenCalledTimes(1);
      expect(backpressureHistogram.disable).toHaveBeenCalledTimes(1);
    });
  });

  describe("onModuleDestroy", () => {
    it("disables the histogram when one has been started", () => {
      const stub = makeHistogramStub();
      const svc = new EventLoopLagService();
      (svc as any).histogram = stub;

      svc.onModuleDestroy();

      expect(stub.disable).toHaveBeenCalledTimes(1);
    });

    it("is a no-op when onModuleInit was never called (histogram is null)", () => {
      const svc = new EventLoopLagService();
      // histogram is already null — must not throw
      expect(() => svc.onModuleDestroy()).not.toThrow();
    });
  });

  describe("sample()", () => {
    it("returns null before onModuleInit (histogram is null)", () => {
      const svc = new EventLoopLagService();
      expect(svc.sample()).toBeNull();
    });

    it("returns null when histogram has no observations yet (count === 0)", () => {
      const svc = new EventLoopLagService();
      (svc as any).histogram = makeHistogramStub({ count: 0 });

      expect(svc.sample()).toBeNull();
    });

    it("returns maxMs/meanMs/p99Ms and calls reset() when count > 0", () => {
      const svc = new EventLoopLagService();
      const stub = makeHistogramStub({
        count: 5,
        max: 10_000_000, // 10 ms in nanoseconds
        mean: 2_500_000, // 2.5 ms
        p99: 9_000_000, // 9 ms
      });
      (svc as any).histogram = stub;

      const result = svc.sample();

      expect(result).not.toBeNull();
      expect(result!.maxMs).toBeCloseTo(10);
      expect(result!.meanMs).toBeCloseTo(2.5);
      expect(result!.p99Ms).toBeCloseTo(9);
      // reset() must be called so the next sample is a fresh delta
      expect(stub.reset).toHaveBeenCalledTimes(1);
    });

    it("converts nanosecond values to milliseconds correctly (toMs = ns / 1e6)", () => {
      const svc = new EventLoopLagService();
      // 1_000_000 ns == 1 ms
      const stub = makeHistogramStub({
        count: 1,
        max: 1_000_000,
        mean: 1_000_000,
        p99: 1_000_000,
      });
      (svc as any).histogram = stub;

      const result = svc.sample()!;
      expect(result.maxMs).toBe(1);
      expect(result.meanMs).toBe(1);
      expect(result.p99Ms).toBe(1);
    });

    it("returns null on the second call after reset clears the histogram (count back to 0)", () => {
      const svc = new EventLoopLagService();
      // First call: count > 0 → returns a sample and calls reset()
      const stub = makeHistogramStub({
        count: 3,
        max: 5_000_000,
        mean: 1_000_000,
        p99: 4_500_000,
      });
      (svc as any).histogram = stub;

      const first = svc.sample();
      expect(first).not.toBeNull();
      expect(stub.reset).toHaveBeenCalledTimes(1);

      // Simulate the histogram being reset: count drops back to 0
      stub.count = 0;

      const second = svc.sample();
      expect(second).toBeNull();
    });
  });

  describe("getCachedLagSnapshot()", () => {
    it("returns null before onModuleInit or when backpressureHistogram has count === 0", () => {
      const svc = new EventLoopLagService();
      expect(svc.getCachedLagSnapshot()).toBeNull();

      (svc as any).backpressureHistogram = makeHistogramStub({ count: 0 });
      expect(svc.getCachedLagSnapshot()).toBeNull();
    });

    it("reads and resets only the dedicated backpressure histogram so sample() keeps full /health/monitoring deltas", () => {
      const svc = new EventLoopLagService();
      const monitoringStub = makeHistogramStub({
        count: 8,
        max: 25_000_000,
        mean: 4_000_000,
        p99: 20_000_000,
      });
      const backpressureStub = makeHistogramStub({
        count: 5,
        max: 300_000_000,
        mean: 60_000_000,
        p99: 280_000_000,
      });
      (svc as any).histogram = monitoringStub;
      (svc as any).backpressureHistogram = backpressureStub;

      const cached = svc.getCachedLagSnapshot();
      expect(cached).toEqual({ maxMs: 300, meanMs: 60, p99Ms: 280 });
      expect(backpressureStub.reset).toHaveBeenCalledTimes(1);
      expect(monitoringStub.reset).not.toHaveBeenCalled();

      // Admin monitoring sample() still gets the untouched monitoring histogram and resets only it.
      const sampled = svc.sample();
      expect(sampled).toEqual({ maxMs: 25, meanMs: 4, p99Ms: 20 });
      expect(monitoringStub.reset).toHaveBeenCalledTimes(1);
      expect(backpressureStub.reset).toHaveBeenCalledTimes(1);
    });

    it("serves cached snapshot within TTL and refreshes/resets the backpressure window once TTL elapses", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

      const svc = new EventLoopLagService();
      const backpressureStub = makeHistogramStub({
        count: 10,
        max: 12_000_000,
        mean: 2_000_000,
        p99: 10_000_000,
      });
      (svc as any).backpressureHistogram = backpressureStub;

      const first = svc.getCachedLagSnapshot();
      expect(first).toEqual({ maxMs: 12, meanMs: 2, p99Ms: 10 });
      expect(backpressureStub.percentile).toHaveBeenCalledTimes(1);
      expect(backpressureStub.reset).toHaveBeenCalledTimes(1);

      // Mutate stub inside TTL window -> cached value returned, no extra percentile calc or reset.
      backpressureStub.percentile.mockReturnValue(300_000_000);
      vi.advanceTimersByTime(250);
      const withinTtl = svc.getCachedLagSnapshot();
      expect(withinTtl).toEqual({ maxMs: 12, meanMs: 2, p99Ms: 10 });
      expect(backpressureStub.percentile).toHaveBeenCalledTimes(1);
      expect(backpressureStub.reset).toHaveBeenCalledTimes(1);

      // Advance past 500ms TTL -> refreshed from dedicated histogram and reset for the next window.
      vi.advanceTimersByTime(300);
      const refreshed = svc.getCachedLagSnapshot();
      expect(refreshed).toEqual({ maxMs: 12, meanMs: 2, p99Ms: 300 });
      expect(backpressureStub.percentile).toHaveBeenCalledTimes(2);
      expect(backpressureStub.reset).toHaveBeenCalledTimes(2);
    });

    it("keeps sample() independent from cached backpressure snapshots", () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

      const svc = new EventLoopLagService();
      const monitoringStub = makeHistogramStub({
        count: 4,
        max: 300_000_000,
        mean: 50_000_000,
        p99: 280_000_000,
      });
      const backpressureStub = makeHistogramStub({ count: 0 });
      (svc as any).histogram = monitoringStub;
      (svc as any).backpressureHistogram = backpressureStub;

      expect(svc.sample()).toEqual({ maxMs: 300, meanMs: 50, p99Ms: 280 });
      expect(svc.getCachedLagSnapshot()).toBeNull();
    });
  });
});
