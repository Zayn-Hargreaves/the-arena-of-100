"use client";

import React, { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import { useTranslations } from "next-intl";
import { AppShellLayout } from "@/components/ui/app-shell-layout";
import { useToast } from "@/hooks/use-toast";
import { useSocketStore } from "@/stores/socket-store";
import { ApiError } from "@/lib/api-client";
import {
  getAdminHealth,
  getAdminMonitoring,
  resetAdminSystem,
  syncAdminQuestions,
  terminateAdminRoom,
} from "@/lib/api/admin";
import { AdminAccessDenied } from "@/components/admin/admin-access-denied";
import { AdminHeader } from "@/components/admin/admin-header";
import { AdminMetricsGrid } from "@/components/admin/admin-metrics-grid";
import {
  AdminServiceStatus,
  type ServiceStatus,
} from "@/components/admin/admin-service-status";
import { AdminKillSwitch } from "@/components/admin/admin-kill-switch";
import { AdminDangerZone } from "@/components/admin/admin-danger-zone";

const AdminConfirmModals = dynamic(
  () =>
    import("@/components/admin/admin-confirm-modals").then(
      (m) => m.AdminConfirmModals,
    ),
  { ssr: false },
);

export default function AdminPage() {
  const t = useTranslations("admin");
  const tTerminate = useTranslations("admin.terminateRoom");
  const tAccessDenied = useTranslations("admin.accessDenied");
  const { toast } = useToast();
  const accessToken = useSocketStore((state) => state.accessToken);
  const userRole = useSocketStore((state) => state.userRole);

  const [dbStatusState, setDbStatusState] = useState<ServiceStatus>("loading");
  const [redisStatusState, setRedisStatusState] =
    useState<ServiceStatus>("loading");
  const [seeding, setSeeding] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [showResetModal, setShowResetModal] = useState(false);
  const [terminateRoomId, setTerminateRoomId] = useState("");
  const [terminateMessage, setTerminateMessage] = useState("");
  const [terminating, setTerminating] = useState(false);
  const [showTerminateModal, setShowTerminateModal] = useState(false);
  const [metrics, setMetrics] = useState({
    cpuUsage: 0,
    memoryUsageMb: 0,
    totalMemoryMb: 0,
    roomCount: 0,
  });

  useEffect(() => {
    const controller = new AbortController();

    const fetchMonitoring = async () => {
      try {
        const data = await getAdminMonitoring({
          token: accessToken ?? undefined,
          signal: controller.signal,
        });

        if (controller.signal.aborted) return;
        setMetrics({
          cpuUsage: data.cpuUsage ?? 0,
          memoryUsageMb: data.memoryUsageMb ?? 0,
          totalMemoryMb: data.totalMemoryMb ?? 0,
          roomCount: data.roomCount ?? 0,
        });
      } catch {
        // Keep default values if monitoring endpoint is unavailable or aborted.
      }
    };

    const fetchHealth = async () => {
      setDbStatusState("loading");
      setRedisStatusState("loading");

      try {
        const data = await getAdminHealth({
          token: accessToken ?? undefined,
          signal: controller.signal,
          timeoutMs: 10_000,
        });

        if (controller.signal.aborted) return;
        const dbStatus = data.services?.database?.status;
        const redisStatus = data.services?.redis?.status;

        setDbStatusState(
          dbStatus === "connected" || dbStatus === "disconnected"
            ? dbStatus
            : "error",
        );
        setRedisStatusState(
          redisStatus === "connected" || redisStatus === "disconnected"
            ? redisStatus
            : "error",
        );
      } catch {
        if (controller.signal.aborted) return;
        setDbStatusState("error");
        setRedisStatusState("error");
      }
    };

    void Promise.all([fetchMonitoring(), fetchHealth()]);
    return () => controller.abort();
  }, [accessToken]);

  const handleSeedQuestions = async () => {
    setSeeding(true);
    try {
      await syncAdminQuestions(accessToken ?? undefined);

      toast({
        title: "Database Seed Successful",
        description: t("alerts.seedSuccess"),
      });
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "An error occurred during synchronization";
      toast({
        title: "Sync Failed",
        description: message,
        variant: "error",
      });
    } finally {
      setSeeding(false);
    }
  };

  const handleResetSystem = () => {
    setShowResetModal(true);
  };

  const performResetSystem = async () => {
    setShowResetModal(false);
    setResetting(true);
    try {
      await resetAdminSystem(accessToken ?? undefined);

      toast({
        title: "System Reset Successful",
        description: t("alerts.resetSuccess"),
      });
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "An error occurred during reset";
      toast({
        title: "Reset Failed",
        description: message,
        variant: "error",
      });
    } finally {
      setResetting(false);
    }
  };

  const handleTerminateRoomClick = () => {
    if (!terminateRoomId.trim()) {
      toast({
        title: tTerminate("errors.roomIdRequired"),
        variant: "error",
      });
      return;
    }
    setShowTerminateModal(true);
  };

  const performTerminateRoom = async () => {
    const trimmedRoomId = terminateRoomId.trim();
    setShowTerminateModal(false);

    setTerminating(true);
    try {
      const response = await terminateAdminRoom(
        trimmedRoomId,
        terminateMessage.trim() || undefined,
        accessToken ?? undefined,
      );

      if (response.partial) {
        toast({
          title: tTerminate("partialTitle"),
          description: tTerminate("partialDescription", {
            error: response.cleanupError ?? "unknown",
          }),
        });
      } else {
        toast({
          title: tTerminate("success"),
        });
        setTerminateRoomId("");
        setTerminateMessage("");
      }
    } catch (error) {
      const isRateLimited = error instanceof ApiError && error.status === 429;
      toast({
        title: isRateLimited
          ? tTerminate("errors.rateLimited")
          : "Terminate Failed",
        description:
          error instanceof Error
            ? error.message
            : "An error occurred during termination",
        variant: "error",
      });
    } finally {
      setTerminating(false);
    }
  };

  if (userRole !== "ADMIN") {
    return (
      <AdminAccessDenied
        title={tAccessDenied("title")}
        description={tAccessDenied("consoleDescription")}
        returnHomeLabel={tAccessDenied("returnHome")}
      />
    );
  }

  return (
    <AppShellLayout>
      <div className="max-w-5xl mx-auto w-full space-y-8 pt-2 select-none">
        <AdminHeader />

        <AdminMetricsGrid metrics={metrics} />

        <AdminServiceStatus
          dbStatusState={dbStatusState}
          redisStatusState={redisStatusState}
        />

        <AdminKillSwitch
          terminateRoomId={terminateRoomId}
          setTerminateRoomId={setTerminateRoomId}
          terminateMessage={terminateMessage}
          setTerminateMessage={setTerminateMessage}
          terminating={terminating}
          onTerminateClick={handleTerminateRoomClick}
        />

        <AdminDangerZone
          seeding={seeding}
          resetting={resetting}
          onSeedQuestions={handleSeedQuestions}
          onResetSystem={handleResetSystem}
        />

        {showResetModal || showTerminateModal ? (
          <AdminConfirmModals
            showResetModal={showResetModal}
            setShowResetModal={setShowResetModal}
            resetting={resetting}
            onPerformReset={performResetSystem}
            showTerminateModal={showTerminateModal}
            setShowTerminateModal={setShowTerminateModal}
            terminating={terminating}
            terminateRoomId={terminateRoomId}
            terminateMessage={terminateMessage}
            onPerformTerminate={performTerminateRoom}
          />
        ) : null}
      </div>
    </AppShellLayout>
  );
}
