"use client";

import React from "react";
import dynamic from "next/dynamic";
import { useTranslations } from "next-intl";
import { AppShellLayout } from "@/components/ui/app-shell-layout";
import { DashboardSectionTitle } from "@/components/ui/dashboard-section-title";
import { MessageCard } from "@/components/ui/message-card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useDailyLeaderboard,
  useDailyToday,
  useSubmitDaily,
} from "@/hooks/use-daily-challenge";
import { useSocketStore } from "@/stores/socket-store";
import { ApiError } from "@/lib/api-client";
import type {
  DailyAnswerInput,
  DailySubmitResponse,
  DailyTodayResponse,
  PublicDailyQuestion,
} from "@arena/shared";
import { DailyLeaderboard } from "@/components/daily/daily-leaderboard";
import { DailyShareButton } from "@/components/daily/daily-share-button";
import { DailyStreakRewardsWidget } from "@/components/daily/daily-streak-rewards-widget";
import { DailyHeaderHero } from "@/components/daily/daily-header-hero";
import { DailyIntroCard } from "@/components/daily/daily-intro-card";
import { DailyQuizRunner } from "@/components/daily/daily-quiz-runner";

const DailyResultPanel = dynamic(
  () =>
    import("@/components/daily/daily-result-panel").then(
      (m) => m.DailyResultPanel,
    ),
  { ssr: false },
);

const DailyNicknameGate = dynamic(
  () =>
    import("@/components/daily/daily-nickname-gate").then(
      (m) => m.DailyNicknameGate,
    ),
  { ssr: false },
);

const CardVariantUnlockModal = dynamic(
  () =>
    import("@/components/daily/card-variant-unlock-modal").then(
      (m) => m.CardVariantUnlockModal,
    ),
  { ssr: false },
);

type NicknameIntent = "play" | "submit" | null;

function freshAnswers(count: number): DailyAnswerInput[] {
  return Array.from({ length: count }, () => ({
    answer: "",
    responseTimeMs: 0,
  }));
}

function computeElapsedMs(startedAt: number | null): number {
  return startedAt ? Date.now() - startedAt : 0;
}

function LoadingSkeleton() {
  return (
    <div className="space-y-3">
      <Skeleton height="14px" width="60%" />
      <Skeleton height="64px" />
      <div className="grid grid-cols-2 gap-2">
        <Skeleton height="44px" />
        <Skeleton height="44px" />
        <Skeleton height="44px" />
        <Skeleton height="44px" />
      </div>
    </div>
  );
}

function statusFromError(error: unknown): {
  status: number;
  message: string;
} {
  if (error instanceof ApiError) {
    return { status: error.status, message: error.message };
  }
  return { status: 0, message: "Unknown error" };
}

function useDailyQuizAnswers(data: DailyTodayResponse | undefined) {
  const [questionIndex, setQuestionIndex] = React.useState(0);
  const [answers, setAnswers] = React.useState<DailyAnswerInput[]>([]);
  const startedAtRef = React.useRef<number | null>(null);

  const questionCount = data?.questions.length ?? 0;
  const currentQuestion: PublicDailyQuestion | undefined =
    data?.questions[questionIndex];

  React.useEffect(() => {
    if (!data?.dateKey) return;
    setQuestionIndex(0);
    setAnswers(freshAnswers(data.questions.length));
  }, [data?.dateKey, data?.questions.length]);

  const syncQuestionTimer = React.useCallback((visible: boolean) => {
    startedAtRef.current = visible ? Date.now() : null;
  }, []);

  const allAnswered =
    questionCount > 0 &&
    answers.length === questionCount &&
    answers.every((a) => a.answer.length > 0);

  const handleSelect = (option: string) => {
    if (!data) return;
    const elapsed = computeElapsedMs(startedAtRef.current);
    setAnswers((prev) => {
      const next = prev.slice();
      next[questionIndex] = { answer: option, responseTimeMs: elapsed };
      return next;
    });
  };

  const handleNext = () => {
    setQuestionIndex((i) => Math.min(questionCount - 1, i + 1));
  };

  const handleBack = () => {
    setQuestionIndex((i) => Math.max(0, i - 1));
  };

  return {
    questionIndex,
    questionCount,
    currentQuestion,
    answers,
    allAnswered,
    syncQuestionTimer,
    handleSelect,
    handleNext,
    handleBack,
  };
}

function useDailySubmission(
  data: DailyTodayResponse | undefined,
  answers: DailyAnswerInput[],
  submitMutationAsync: ReturnType<typeof useSubmitDaily>["mutateAsync"],
) {
  const [result, setResult] = React.useState<DailySubmitResponse | null>(null);
  const [submitting, setSubmitting] = React.useState(false);
  const [submitError, setSubmitError] = React.useState<{
    status: number;
    message: string;
  } | null>(null);
  const [nicknameGateOpen, setNicknameGateOpen] = React.useState(false);
  const [nicknameIntent, setNicknameIntent] =
    React.useState<NicknameIntent>(null);
  const [unlockedAt, setUnlockedAt] =
    React.useState<DailySubmitResponse | null>(null);

  React.useEffect(() => {
    if (!data?.dateKey) return;
    setResult(null);
    setSubmitError(null);
  }, [data?.dateKey]);

  const doSubmit = async () => {
    if (!data) return;
    const token = useSocketStore.getState().accessToken;
    if (!token) {
      setNicknameIntent("submit");
      setNicknameGateOpen(true);
      return;
    }
    setSubmitting(true);
    setSubmitError(null);
    try {
      const response = await submitMutationAsync({
        token,
        body: { sessionToken: data.sessionToken, answers },
      });
      setResult(response);
      if (response.unlockedVariant) {
        setUnlockedAt(response);
      }
    } catch (e) {
      setSubmitError(statusFromError(e));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitRequest = () => {
    void doSubmit();
  };

  const openPlayGate = () => {
    setNicknameIntent("play");
    setNicknameGateOpen(true);
  };

  const handleNicknameAuthenticated = async () => {
    const intent = nicknameIntent;
    setNicknameIntent(null);
    if (intent === "submit") {
      await doSubmit();
    }
  };

  return {
    result,
    submitting,
    submitError,
    nicknameGateOpen,
    setNicknameGateOpen,
    unlockedAt,
    clearUnlockedAt: () => setUnlockedAt(null),
    handleSubmitRequest,
    openPlayGate,
    handleNicknameAuthenticated,
  };
}

interface DailyQuizStageProps {
  data: DailyTodayResponse | undefined;
  showAlreadyDone: boolean;
  accessToken: string | null;
  result: DailySubmitResponse | null;
  questionIndex: number;
  questionCount: number;
  currentQuestion: PublicDailyQuestion | undefined;
  answers: DailyAnswerInput[];
  allAnswered: boolean;
  submitting: boolean;
  submitError: { status: number; message: string } | null;
  onStart: () => void;
  onSelectAnswer: (option: string) => void;
  onBack: () => void;
  onNext: () => void;
  onSubmit: () => void;
}

function DailyQuizStage({
  data,
  showAlreadyDone,
  accessToken,
  result,
  questionIndex,
  questionCount,
  currentQuestion,
  answers,
  allAnswered,
  submitting,
  submitError,
  onStart,
  onSelectAnswer,
  onBack,
  onNext,
  onSubmit,
}: Readonly<DailyQuizStageProps>) {
  const t = useTranslations("daily");

  if (!data) return null;
  if (data.questions.length === 0) {
    return <MessageCard message={t("error.noQuestions")} />;
  }
  if (showAlreadyDone) {
    return <MessageCard message={t("alreadyDone")} />;
  }
  if (!accessToken) {
    return <DailyIntroCard onStart={onStart} />;
  }
  if (result) {
    return null;
  }

  return (
    <DailyQuizRunner
      questionIndex={questionIndex}
      questionCount={questionCount}
      currentQuestion={currentQuestion}
      answers={answers}
      allAnswered={allAnswered}
      submitting={submitting}
      submitError={submitError}
      onSelectAnswer={onSelectAnswer}
      onBack={onBack}
      onNext={onNext}
      onSubmit={onSubmit}
    />
  );
}

function DailyResultSection({
  result,
}: Readonly<{
  result: DailySubmitResponse | null;
}>) {
  const t = useTranslations("daily");

  if (!result) return null;

  const speedBonusLabel =
    result.elapsedMs == null
      ? t("speedBonus.none")
      : t("speedBonus.awarded", {
          seconds: (result.elapsedMs / 1000).toFixed(1),
        });

  return (
    <>
      <DailyResultPanel result={result} speedBonusLabel={speedBonusLabel} />
      <DailyShareButton
        result={result}
        shareLabel={t("share.result")}
        copyLabel={t("share.copy")}
        copiedLabel={t("share.copied")}
        errorLabel={t("share.error")}
        shareTextTitle={t("share.textTitle")}
        shareTextScoreLabel={t("result.score")}
        shareTextStreakLabel={t("result.streak")}
      />
    </>
  );
}

function DailySidebar({
  currentStreak,
  leaderboard,
}: Readonly<{
  currentStreak: number;
  leaderboard: ReturnType<typeof useDailyLeaderboard>;
}>) {
  const t = useTranslations("daily");

  return (
    <div className="lg:col-span-5 xl:col-span-4 space-y-6">
      <DailyStreakRewardsWidget currentStreak={currentStreak} />
      <section className="space-y-3">
        <DashboardSectionTitle title={t("leaderboard.title")} glyph="trophy" />
        {leaderboard.isLoading ? <LoadingSkeleton /> : null}
        {leaderboard.error ? (
          <MessageCard message={t("leaderboard.error")} />
        ) : null}
        {leaderboard.data ? (
          <DailyLeaderboard items={leaderboard.data.items} />
        ) : null}
      </section>
    </div>
  );
}

export default function DailyPage() {
  const t = useTranslations("daily");
  const accessToken = useSocketStore((state) => state.accessToken);

  const today = useDailyToday();
  const data: DailyTodayResponse | undefined = today.data;

  const leaderboard = useDailyLeaderboard({
    dateKey: data?.dateKey,
    limit: 10,
  });
  const submitMutation = useSubmitDaily();

  const quiz = useDailyQuizAnswers(data);
  const submission = useDailySubmission(
    data,
    quiz.answers,
    submitMutation.mutateAsync,
  );

  const alreadySubmitted = data?.alreadyAttempted ?? false;
  const showAlreadyDone = alreadySubmitted && !submission.result;
  const quizVisible =
    Boolean(quiz.currentQuestion) && !showAlreadyDone && Boolean(accessToken);

  const { questionIndex, syncQuestionTimer } = quiz;
  React.useEffect(() => {
    syncQuestionTimer(quizVisible);
  }, [questionIndex, quizVisible, syncQuestionTimer]);

  const handleStart = () => {
    if (accessToken) return;
    submission.openPlayGate();
  };

  return (
    <AppShellLayout>
      <div className="max-w-6xl mx-auto w-full space-y-6 pt-2 pb-12 select-none relative z-10">
        <DailyHeaderHero data={data} result={submission.result} />

        {/* 2-Column Responsive Layout */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Main Column (Quiz / Results) */}
          <div className="lg:col-span-7 xl:col-span-8 space-y-6">
            {today.isLoading ? <LoadingSkeleton /> : null}

            {today.error ? (
              <MessageCard
                message={t("error.loadFailed")}
                actionLabel={t("error.retry")}
                onAction={() => today.refetch()}
                tone="error"
              />
            ) : null}

            <DailyQuizStage
              data={data}
              showAlreadyDone={showAlreadyDone}
              accessToken={accessToken}
              result={submission.result}
              questionIndex={quiz.questionIndex}
              questionCount={quiz.questionCount}
              currentQuestion={quiz.currentQuestion}
              answers={quiz.answers}
              allAnswered={quiz.allAnswered}
              submitting={submission.submitting}
              submitError={submission.submitError}
              onStart={handleStart}
              onSelectAnswer={quiz.handleSelect}
              onBack={quiz.handleBack}
              onNext={quiz.handleNext}
              onSubmit={submission.handleSubmitRequest}
            />

            <DailyResultSection result={submission.result} />
          </div>

          <DailySidebar
            currentStreak={
              submission.result
                ? submission.result.streakAfter
                : (data?.currentStreak ?? 0)
            }
            leaderboard={leaderboard}
          />
        </div>

        {submission.nicknameGateOpen ? (
          <DailyNicknameGate
            open={submission.nicknameGateOpen}
            onOpenChange={submission.setNicknameGateOpen}
            onAuthenticated={submission.handleNicknameAuthenticated}
            title={t("gate.title")}
            description={t("gate.description")}
            ctaLabel={t("gate.cta")}
            cancelLabel={t("gate.cancel")}
          />
        ) : null}

        {submission.unlockedAt?.unlockedVariant ? (
          <CardVariantUnlockModal
            result={submission.unlockedAt}
            onClose={submission.clearUnlockedAt}
            title={t("cardVariant.unlockedTitle")}
            subtitle={t("cardVariant.unlockedSubtitle")}
            shareLabel={t("share.result")}
            copyLabel={t("share.copy")}
            copiedLabel={t("share.copied")}
            closeLabel={t("cardVariant.close")}
            unlockHeadlineTemplate={t("cardVariant.headline")}
            shareHeadline={t("cardVariant.shareHeadline")}
            shareScoreLine={(score, correct, total) =>
              t("share.textScore", { score, correct, total })
            }
            shareStreakLine={(streak) => t("share.textStreak", { streak })}
          />
        ) : null}
      </div>
    </AppShellLayout>
  );
}
