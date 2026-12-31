// ============================================================
// Event Loop Lag Service
//
// Wraps Node's perf_hooks.monitorEventLoopDelay — a real histogram of
// how long the event loop's timer fires late, sampled continuously
// in the background (not just at request time). `sample()` reads
// max/mean since the last call and resets the histogram, mirroring
// CpuSamplerService's delta-per-call convention.
//
// Built for the multi-room load-test investigation: CPU% alone can't
// tell you whether a single-threaded Node process is actually
// stalling requests, only that it's busy. This measures the stall
// directly.
// ============================================================

import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";

export interface EventLoopLagSample {
  maxMs: number;
  meanMs: number;
  p99Ms: number;
}

const CACHED_LAG_TTL_MS = 500;

@Injectable()
export class EventLoopLagService implements OnModuleInit, OnModuleDestroy {
  private histogram: IntervalHistogram | null = null;
  private backpressureHistogram: IntervalHistogram | null = null;
  private cachedSnapshot: EventLoopLagSample | null = null;
  private cachedSnapshotAt = 0;

  onModuleInit() {
    this.histogram = monitorEventLoopDelay({ resolution: 10 });
    this.histogram.enable();
    this.backpressureHistogram = monitorEventLoopDelay({ resolution: 10 });
    this.backpressureHistogram.enable();
  }

  onModuleDestroy() {
    this.histogram?.disable();
    this.backpressureHistogram?.disable();
    this.cachedSnapshot = null;
    this.cachedSnapshotAt = 0;
  }

  sample(): EventLoopLagSample | null {
    const result = this.readHistogram(this.histogram);
    if (!result) return null;

    this.histogram?.reset();
    return result;
  }

  /**
   * Cached read of a dedicated rolling event-loop lag histogram for hot-path
   * backpressure checks and Prometheus scrapes. Refreshes and resets the
   * dedicated histogram at most once per CACHED_LAG_TTL_MS so recent lag
   * windows drive shedding decisions without ever touching `/health/monitoring`
   * deltas on `this.histogram`.
   */
  getCachedLagSnapshot(): EventLoopLagSample | null {
    if (!this.backpressureHistogram) return null;

    const now = Date.now();
    if (
      this.cachedSnapshot !== null &&
      now - this.cachedSnapshotAt < CACHED_LAG_TTL_MS
    ) {
      return this.cachedSnapshot;
    }

    const result = this.readHistogram(this.backpressureHistogram);
    if (result) {
      this.backpressureHistogram.reset();
    }
    this.cachedSnapshot = result;
    this.cachedSnapshotAt = result ? now : 0;
    return result;
  }

  private readHistogram(
    histogram: IntervalHistogram | null,
  ): EventLoopLagSample | null {
    if (!histogram) return null;

    // After startup or reset, the histogram has no observations yet —
    // mean is NaN/null and max/p99 are 0, which would look like a real
    // "zero lag" sample. Report null until at least one delay is recorded.
    if (histogram.count === 0) return null;

    const toMs = (ns: number) => ns / 1e6;
    return {
      maxMs: toMs(histogram.max),
      meanMs: toMs(histogram.mean),
      p99Ms: toMs(histogram.percentile(99)),
    };
  }
}
