// ============================================================
// Health Module - System Health Check
// ============================================================

import { Module } from "@nestjs/common";
import { HealthController } from "./health.controller";
import { CpuSamplerService } from "./services/cpu-sampler.service";
import { EventLoopLagService } from "./services/event-loop-lag.service";
import { RuntimeMetricsService } from "./services/runtime-metrics.service";
import { MetricsAuthGuard } from "./guards/metrics-auth.guard";
import { MatchModule } from "../match/match.module";
import { AuthModule } from "../auth/auth.module";

@Module({
  // B2b: MatchModule exports MatchOwnershipService, which HealthController
  // injects to report ownedMatches on /health/cluster.
  // AuthModule exports AuthService for MetricsAuthGuard on /health/metrics.
  imports: [MatchModule, AuthModule],
  controllers: [HealthController],
  providers: [
    CpuSamplerService,
    EventLoopLagService,
    RuntimeMetricsService,
    MetricsAuthGuard,
  ],
  exports: [CpuSamplerService, EventLoopLagService, RuntimeMetricsService],
})
export class HealthModule {}
