"use client";

import React, { useState, useEffect, useMemo, use } from "react";
import { useTranslations } from "next-intl";
import { AppShellLayout } from "@/components/ui/app-shell-layout";
import {
  EliminatedOverlay,
  SpectatorBanner,
  LiveGameStateRibbon,
  QuestionCard,
  AnswerPanel,
  MatchFinishedOverlay,
  LeaveMatchModal,
  TopicVotingOverlay,
  CardHand,
  CardOfferOverlay,
  CardTargetPicker,
  CardAnimation,
  CardGlyph,
  GameActiveBuffs,
  GameSidebarPanel,
} from "@/components/game";

import { useShallow } from "zustand/react/shallow";
import { useSocketStore } from "@/stores/socket-store";
import { hasSecondChancePermission } from "@/stores/socket-store.helpers";
import { useRouter } from "@/i18n/routing";
import { useGameRoundState } from "@/hooks/use-game-round-state";
import { useGamePageLifecycle } from "@/hooks/use-game-page-lifecycle";
import { INITIAL_CARD_STATE } from "@/stores/socket-store.types";
// "remaining / total" denominator in the header. GAME_CONFIG.MAX_PLAYERS
// is only the fallback when room capacity is not available.
import {
  GAME_CONFIG,
  ANSWER_CODES,
  type AnswerCode,
  type CardEffectEvent,
  type CardId,
} from "@arena/shared";
import type { CardState } from "@/stores/socket-store.types";

interface TimedEffectLike {
  cardId?: CardId;
  offerSeqNo?: number;
  sourceSeqNo?: number;
  expiresAtServer?: number | null;
  remainingMs?: number | null;
  effect?: {
    kind: string;
    durationMs?: number;
    delayMs?: number;
  };
}

function getSourceSeqNo(
  effect: TimedEffectLike | null | undefined,
): string | number | null {
  if (!effect) return null;
  if (effect.sourceSeqNo !== undefined) {
    return effect.sourceSeqNo;
  }
  if (effect.cardId !== undefined || effect.offerSeqNo !== undefined) {
    return `${effect.cardId}-${effect.offerSeqNo}`;
  }
  return effect.effect?.kind ?? "active";
}

function useTimedEffectFlag(
  effect: TimedEffectLike | null | undefined,
  fallbackDuration: number | undefined,
  currentRoundNo: number,
): boolean {
  const [active, setActive] = useState(false);
  const sourceSeqNo = getSourceSeqNo(effect);
  const expiresAtServer = effect?.expiresAtServer;
  const remainingMs = effect?.remainingMs;
  const hasEffect = Boolean(effect);

  useEffect(() => {
    if (hasEffect) {
      const fallback = remainingMs ?? fallbackDuration ?? 0;
      const remaining =
        expiresAtServer != null
          ? Math.max(0, expiresAtServer - Date.now())
          : fallback;
      if (remaining <= 0) {
        setActive(false);
        return undefined;
      }
      setActive(true);
      const timer = setTimeout(() => setActive(false), remaining);
      return () => clearTimeout(timer);
    } else {
      setActive(false);
      return undefined;
    }
  }, [
    currentRoundNo,
    sourceSeqNo,
    hasEffect,
    expiresAtServer,
    remainingMs,
    fallbackDuration,
  ]);

  return active;
}

function isTargetedByEffect(effect: CardEffectEvent, userId: string): boolean {
  return (
    Boolean(effect.targetPlayerIds?.includes(userId)) ||
    (effect.playedByPlayerId === userId && effect.targetPlayerIds?.length === 0)
  );
}

function getTimerDeltaSeconds(effect: CardEffectEvent): number {
  if (effect.effect.kind === "TIMER_MODIFY") {
    return Math.round((effect.effect.deltaMs ?? 0) / 1000);
  }
  if (effect.effect.kind === "QUESTION_REPLAY") {
    const extraMs = (effect.effect as { extraMs?: number }).extraMs ?? 0;
    return Math.round(extraMs / 1000);
  }
  return 0;
}

function getMyRoundEffects(
  roundEffects: CardEffectEvent[] | undefined,
  isObserving: boolean,
  userId: string | null,
): CardEffectEvent[] {
  if (isObserving || !userId || !roundEffects || roundEffects.length === 0) {
    return [];
  }
  return roundEffects.filter((eff) => isTargetedByEffect(eff, userId));
}

function isTimerDeltaEffect(effect: CardEffectEvent): boolean {
  return (
    effect.effect.kind === "TIMER_MODIFY" ||
    effect.effect.kind === "QUESTION_REPLAY"
  );
}

function getTimeDelta(
  myRoundEffects: CardEffectEvent[],
  activeEffect: CardEffectEvent | null,
  currentRoundNo: number,
  isTargetOfActiveEffect: boolean,
): { deltaSeconds: number; key: number } | null {
  const isSameRoundActive =
    isTargetOfActiveEffect &&
    activeEffect !== null &&
    isTimerDeltaEffect(activeEffect) &&
    (activeEffect.targetRoundNo ?? activeEffect.roundNo) === currentRoundNo;

  let latestEffect: CardEffectEvent | null = isSameRoundActive
    ? activeEffect
    : null;

  if (!latestEffect) {
    for (let i = myRoundEffects.length - 1; i >= 0; i -= 1) {
      const eff = myRoundEffects[i];
      if (
        eff &&
        isTimerDeltaEffect(eff) &&
        (eff.targetRoundNo ?? eff.roundNo) === currentRoundNo
      ) {
        latestEffect = eff;
        break;
      }
    }
  }

  if (!latestEffect) return null;
  const deltaSeconds = getTimerDeltaSeconds(latestEffect);
  if (deltaSeconds === 0) return null;

  return {
    deltaSeconds,
    key: latestEffect.serverTimestamp,
  };
}

function getTimeOffsetSeconds(
  roundEndTime: number | null | undefined,
  myRoundEffects: CardEffectEvent[],
): number {
  if (roundEndTime) return 0;
  const timerEff = myRoundEffects.find(isTimerDeltaEffect);
  return timerEff ? getTimerDeltaSeconds(timerEff) : 0;
}

function findRoundOrActiveEffect(
  myRoundEffects: CardEffectEvent[],
  activeEffect: CardEffectEvent | null,
  kind: CardEffectEvent["effect"]["kind"],
  currentRoundNo: number,
  matchesActive: boolean,
): CardEffectEvent | null {
  const fromRound = myRoundEffects.find((e) => e.effect.kind === kind);
  if (fromRound) return fromRound;
  if (
    matchesActive &&
    activeEffect?.effect.kind === kind &&
    (activeEffect.targetRoundNo ?? activeEffect.roundNo) === currentRoundNo
  ) {
    return activeEffect;
  }
  return null;
}

function findSelfPlayedEffect(
  myRoundEffects: CardEffectEvent[],
  activeEffect: CardEffectEvent | null,
  kind: CardEffectEvent["effect"]["kind"],
  userId: string | null,
  currentRoundNo: number,
): CardEffectEvent | null {
  if (!userId) return null;
  const fromRound = myRoundEffects.find(
    (e) => e.playedByPlayerId === userId && e.effect.kind === kind,
  );
  if (fromRound) return fromRound;
  if (
    activeEffect?.playedByPlayerId === userId &&
    activeEffect.effect.kind === kind &&
    (activeEffect.targetRoundNo ?? activeEffect.roundNo) === currentRoundNo
  ) {
    return activeEffect;
  }
  return null;
}

function getDisabledOptionCodes(
  disabledOptionEff: CardEffectEvent | null,
): AnswerCode[] {
  if (
    disabledOptionEff?.effect.kind !== "OPTION_DISABLE" ||
    !disabledOptionEff.effect.indexes
  ) {
    return [];
  }
  return disabledOptionEff.effect.indexes
    .map((idx: number) => ANSWER_CODES[idx])
    .filter((code: AnswerCode | undefined): code is AnswerCode =>
      Boolean(code),
    );
}

function getEffectDurationMs(
  effect: CardEffectEvent | null,
): number | undefined {
  if (!effect) return undefined;
  const inner = effect.effect as { durationMs?: number; delayMs?: number };
  return inner.durationMs ?? inner.delayMs;
}

function useRoundEffectFlag(
  myRoundEffects: CardEffectEvent[],
  kind: CardEffectEvent["effect"]["kind"],
  currentRoundNo: number,
): boolean {
  const effect = myRoundEffects.find((e) => e.effect.kind === kind) ?? null;
  return useTimedEffectFlag(
    effect,
    getEffectDurationMs(effect),
    currentRoundNo,
  );
}

function useGameCardEffects({
  cardState,
  userId,
  isObserving,
  currentRoundNo,
  roundEndTime,
}: {
  cardState: Readonly<CardState>;
  userId: string | null;
  isObserving: boolean;
  currentRoundNo: number;
  roundEndTime: number | null | undefined;
}) {
  const myRoundEffects = getMyRoundEffects(
    cardState.activeRoundEffects,
    isObserving,
    userId,
  );
  const activeEffect = cardState.lastResolvedEffect;
  const isTargetOfActiveEffect = Boolean(
    !isObserving &&
    activeEffect &&
    userId &&
    isTargetedByEffect(activeEffect, userId),
  );

  const timeOffsetSeconds = getTimeOffsetSeconds(roundEndTime, myRoundEffects);
  const timeDelta = getTimeDelta(
    myRoundEffects,
    activeEffect,
    currentRoundNo,
    isTargetOfActiveEffect,
  );

  const isOptionLocked = useRoundEffectFlag(
    myRoundEffects,
    "OPTION_LOCK",
    currentRoundNo,
  );
  const isFoggy = useRoundEffectFlag(
    myRoundEffects,
    "VISUAL_OVERLAY",
    currentRoundNo,
  );
  const isDelayRender = useRoundEffectFlag(
    myRoundEffects,
    "DELAY_RENDER",
    currentRoundNo,
  );
  const isSemanticFlipped = useRoundEffectFlag(
    myRoundEffects,
    "SEMANTIC_FLIP",
    currentRoundNo,
  );

  const fakeEff = findRoundOrActiveEffect(
    myRoundEffects,
    activeEffect,
    "OPTION_FAKE",
    currentRoundNo,
    isTargetOfActiveEffect,
  );
  const activeFake = useTimedEffectFlag(
    fakeEff,
    getEffectDurationMs(fakeEff),
    currentRoundNo,
  );

  const hintEff = findRoundOrActiveEffect(
    myRoundEffects,
    activeEffect,
    "HINT_REVEAL",
    currentRoundNo,
    isTargetOfActiveEffect,
  );
  const hintPartial =
    hintEff?.effect.kind === "HINT_REVEAL" ? hintEff.effect.partial : null;

  const disabledOptionEff = findRoundOrActiveEffect(
    myRoundEffects,
    activeEffect,
    "OPTION_DISABLE",
    currentRoundNo,
    Boolean(userId && activeEffect?.playedByPlayerId === userId),
  );
  const disabledOptionCodes = getDisabledOptionCodes(disabledOptionEff);

  const fakeFlaggedIndexes =
    activeFake && fakeEff?.effect.kind === "OPTION_FAKE"
      ? (fakeEff.effect.indexes ?? [])
      : [];

  const burningEff = findRoundOrActiveEffect(
    myRoundEffects,
    activeEffect,
    "HAND_DESTROY",
    currentRoundNo,
    isTargetOfActiveEffect,
  );
  const burningCardId =
    burningEff?.effect.kind === "HAND_DESTROY"
      ? ((burningEff.effect.destroyedCardIds?.[0] as CardId) ?? null)
      : null;

  const hasShield = Boolean(
    findSelfPlayedEffect(
      myRoundEffects,
      activeEffect,
      "SHIELD",
      userId,
      currentRoundNo,
    ),
  );

  const scoreMultiplierEff = findSelfPlayedEffect(
    myRoundEffects,
    activeEffect,
    "SCORE_MULT",
    userId,
    currentRoundNo,
  );
  const scoreMultiplier =
    scoreMultiplierEff?.effect.kind === "SCORE_MULT"
      ? scoreMultiplierEff.effect.factor
      : null;

  return {
    timeDelta,
    timeOffsetSeconds,
    isOptionLocked,
    isFoggy,
    isDelayRender,
    isSemanticFlipped,
    hintPartial,
    disabledOptionCodes,
    fakeFlaggedIndexes,
    burningCardId,
    hasShield,
    scoreMultiplier,
  };
}

interface GameOverlaysProps {
  isEliminated: boolean;
  isSpectatingAfterElimination: boolean;
  eliminationReason: ReturnType<
    typeof useSocketStore.getState
  >["eliminationReason"];
  onSpectate: () => void;
  onOpenLeaveModal: () => void;
  showTopicVoting: boolean;
  currentOffer: CardState["currentOffer"];
  showCardOffer: boolean;
  onPickOfferedCard: (cardId: CardId, offerSeqNo: number) => void;
  onDismissCardOffer: () => void;
  pickingTarget: { cardId: CardId; offerSeqNo: number } | null;
  players: NonNullable<
    ReturnType<typeof useSocketStore.getState>["match"]
  >["players"];
  userId: string | null;
  onPlayTargetCard: (
    cardId: CardId,
    offerSeqNo: number,
    targetPlayerId?: string,
  ) => void;
  onCancelTargetPick: () => void;
  lastResolvedEffect: CardState["lastResolvedEffect"];
  onClearResolvedCardEffect: () => void;
  isMatchFinished: boolean;
  showLeaveModal: boolean;
  onLeaveModalOpenChange: (open: boolean) => void;
  onConfirmLeave: () => void;
}

function GameOverlays({
  isEliminated,
  isSpectatingAfterElimination,
  eliminationReason,
  onSpectate,
  onOpenLeaveModal,
  showTopicVoting,
  currentOffer,
  showCardOffer,
  onPickOfferedCard,
  onDismissCardOffer,
  pickingTarget,
  players,
  userId,
  onPlayTargetCard,
  onCancelTargetPick,
  lastResolvedEffect,
  onClearResolvedCardEffect,
  isMatchFinished,
  showLeaveModal,
  onLeaveModalOpenChange,
  onConfirmLeave,
}: Readonly<GameOverlaysProps>) {
  return (
    <>
      {isEliminated && !isSpectatingAfterElimination && (
        <EliminatedOverlay
          reason={eliminationReason}
          onSpectate={onSpectate}
          onLeave={onOpenLeaveModal}
        />
      )}

      {showTopicVoting && <TopicVotingOverlay />}

      {showCardOffer && currentOffer && (
        <CardOfferOverlay
          roundNo={currentOffer.roundNo}
          offeredCardIds={currentOffer.offeredCardIds}
          offerSeqNo={currentOffer.offerSeqNo}
          expiresAt={currentOffer.expiresAt}
          onPickCard={onPickOfferedCard}
          onDismiss={onDismissCardOffer}
        />
      )}

      {pickingTarget && (
        <CardTargetPicker
          cardId={pickingTarget.cardId}
          offerSeqNo={pickingTarget.offerSeqNo}
          targets={players
            .filter((p) => p.id !== userId && p.status === "ACTIVE")
            .map((p) => ({ playerId: p.id, name: p.name }))}
          onPick={(targetPlayerId) =>
            onPlayTargetCard(
              pickingTarget.cardId,
              pickingTarget.offerSeqNo,
              targetPlayerId,
            )
          }
          onCancel={onCancelTargetPick}
        />
      )}

      {lastResolvedEffect && (
        <CardAnimation
          event={lastResolvedEffect}
          userId={userId}
          players={players}
          onComplete={onClearResolvedCardEffect}
        />
      )}

      {isMatchFinished && <MatchFinishedOverlay />}

      <LeaveMatchModal
        open={showLeaveModal}
        onOpenChange={onLeaveModalOpenChange}
        onConfirm={onConfirmLeave}
      />
    </>
  );
}

const EMPTY_PLAYERS: NonNullable<
  ReturnType<typeof useSocketStore.getState>["match"]
>["players"] = [];

interface GamePageProps {
  params: Promise<{ matchId: string; locale?: string }>;
}

export default function GamePage({ params }: Readonly<GamePageProps>) {
  const resolvedParams = use(params);
  const { matchId } = resolvedParams;
  const router = useRouter();
  const t = useTranslations("Game");
  const {
    match,
    submitAnswer,
    userId,
    lastAnswerResult,
    pendingAnswer,
    remainingCount,
    leaveRoom,
    isEliminated,
    eliminationReason,
    roomTerminated,
    roomTerminationMessage,
    terminatedRoomId,
    terminatedMatchId,
    room,
    roomJoinMode,
    roomMaxPlayers,
    roomPlayers,
    requestSnapshot,
    isTopicVotingActive,
    cardState = INITIAL_CARD_STATE,
    pickCard,
    playCard,
    dismissCardOffer,
    clearResolvedCardEffect,
  } = useSocketStore(
    useShallow((state) => ({
      match: state.match,
      submitAnswer: state.submitAnswer,
      userId: state.userId,
      lastAnswerResult: state.lastAnswerResult,
      pendingAnswer: state.pendingAnswer,
      remainingCount: state.remainingCount,
      leaveRoom: state.leaveRoom,
      isEliminated: state.isEliminated,
      eliminationReason: state.eliminationReason,
      roomTerminated: state.roomTerminated,
      roomTerminationMessage: state.roomTerminationMessage,
      terminatedRoomId: state.terminatedRoomId,
      terminatedMatchId: state.terminatedMatchId,
      room: state.room,
      roomJoinMode: state.room?.joinMode,
      roomMaxPlayers: state.room?.maxPlayers,
      roomPlayers: state.room?.players,
      requestSnapshot: state.requestSnapshot,
      isTopicVotingActive: Boolean(
        state.match?.id &&
        state.topicVoting?.matchId === state.match.id &&
        !state.topicVoting?.isFinished,
      ),
      cardState: state.cardState,
      pickCard: state.pickCard,
      playCard: state.playCard,
      dismissCardOffer: state.dismissCardOffer,
      clearResolvedCardEffect: state.clearResolvedCardEffect,
    })),
  );

  const [pickingTarget, setPickingTarget] = useState<{
    cardId: CardId;
    offerSeqNo: number;
  } | null>(null);

  // Drop-in spectating baseline: a late-joiner entered the room as
  // SPECTATOR and is viewing the match read-only. The server enforces
  // the same gate independently (see MatchHandler.handleSubmitAnswer)
  // — this derivation only drives the UI.
  const isSpectator = roomJoinMode === "SPECTATOR";
  const isObserving = isSpectator || isEliminated;

  const [showLeaveModal, setShowLeaveModal] = useState(false);
  const [isSpectatingAfterElimination, setIsSpectatingAfterElimination] =
    useState(false);

  const currentRoundNo = match?.currentRoundNo ?? 0;

  const hasSecondChance = useMemo(
    () => hasSecondChancePermission(cardState, userId, currentRoundNo),
    [cardState, userId, currentRoundNo],
  );

  const {
    activeAnswerResult,
    activePendingAnswer,
    getTileVariant,
    handleSelectAnswer,
    hasCurrentQuestion,
    options,
    questionText,
    roundCompleted,
    roundDuration,
  } = useGameRoundState({
    matchId,
    match,
    pendingAnswer,
    lastAnswerResult,
    isSpectator: isObserving,
    hasSecondChance,
    submitAnswer,
  });

  useGamePageLifecycle({
    matchId,
    matchStatus: match?.status,
    roomTerminated,
    roomTerminationMessage,
    terminatedRoomId,
    terminatedMatchId,
    currentRoomId:
      room?.currentMatchId === matchId
        ? room.id
        : match?.id === matchId
          ? (match.roomId ?? null)
          : null,
    requestSnapshot,
  });

  // F5 fix: when there is no current question yet (late hydration,
  // pre-ROUND_STARTED, or a snapshot gap), render a loading
  // skeleton instead of the hardcoded monorepo-package names that
  // previously showed as "fallback question" content. The
  // skeleton is purely presentational — it does not change any
  // business logic — and it makes the empty state honest to the
  // user.

  const maxPlayers = roomMaxPlayers ?? GAME_CONFIG.MAX_PLAYERS;
  const players = match?.players?.length
    ? match.players
    : (roomPlayers ?? EMPTY_PLAYERS);
  const livePlayerCount = useMemo(
    () =>
      remainingCount ??
      match?.players?.filter((p) => p.status !== "ELIMINATED").length ??
      0,
    [remainingCount, match?.players],
  );

  const {
    timeDelta,
    timeOffsetSeconds,
    isOptionLocked,
    isFoggy,
    isDelayRender,
    isSemanticFlipped,
    hintPartial,
    disabledOptionCodes,
    fakeFlaggedIndexes,
    burningCardId,
    hasShield,
    scoreMultiplier,
  } = useGameCardEffects({
    cardState,
    userId,
    isObserving,
    currentRoundNo,
    roundEndTime: match?.roundEndTime,
  });

  const hasAnswered =
    activePendingAnswer !== null || activeAnswerResult !== null;
  const isAnswerDisabled =
    roundCompleted ||
    (!isObserving && !hasSecondChance && hasAnswered) ||
    !match?.id ||
    currentRoundNo <= 0;

  const showTopicVoting = isTopicVotingActive;
  const showCardOffer = Boolean(
    cardState.currentOffer &&
    match?.id &&
    cardState.currentOffer.matchId === match.id &&
    !isObserving,
  );
  const showSpectatorBanner =
    isSpectator || (isEliminated && isSpectatingAfterElimination);

  const handlePickHandCard = (cardId: CardId) => {
    const offerSeqNo = cardState.offerSeqNoByCardId[cardId];
    if (!offerSeqNo || offerSeqNo <= 0) return;
    setPickingTarget({ cardId, offerSeqNo });
  };

  const handleConfirmLeave = () => {
    const currentRoomId = useSocketStore.getState().room?.id;
    if (currentRoomId) {
      leaveRoom(currentRoomId);
    }
    router.push("/room/create");
  };

  return (
    <AppShellLayout>
      <GameOverlays
        isEliminated={isEliminated}
        isSpectatingAfterElimination={isSpectatingAfterElimination}
        eliminationReason={eliminationReason}
        onSpectate={() => setIsSpectatingAfterElimination(true)}
        onOpenLeaveModal={() => setShowLeaveModal(true)}
        showTopicVoting={showTopicVoting}
        currentOffer={cardState.currentOffer}
        showCardOffer={showCardOffer}
        onPickOfferedCard={pickCard}
        onDismissCardOffer={dismissCardOffer}
        pickingTarget={pickingTarget}
        players={players}
        userId={userId}
        onPlayTargetCard={(cardId, offerSeqNo, targetPlayerId) => {
          playCard(cardId, offerSeqNo, targetPlayerId);
          setPickingTarget(null);
        }}
        onCancelTargetPick={() => setPickingTarget(null)}
        lastResolvedEffect={cardState.lastResolvedEffect}
        onClearResolvedCardEffect={clearResolvedCardEffect}
        isMatchFinished={match?.status === "FINISHED"}
        showLeaveModal={showLeaveModal}
        onLeaveModalOpenChange={setShowLeaveModal}
        onConfirmLeave={handleConfirmLeave}
      />

      {/* Spectator banner: shown for drop-in spectators or eliminated players who chose to spectate */}
      {showSpectatorBanner && <SpectatorBanner isEliminated={isEliminated} />}

      <div className="max-w-6xl mx-auto w-full space-y-6 pt-2 select-none animate-slide-up">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div className="flex-1 w-full">
            <LiveGameStateRibbon
              roundNo={match?.currentRoundNo || 1}
              roundEndTime={match?.roundEndTime}
              roundDuration={roundDuration}
              matchStatus={match?.status}
              roundCompleted={roundCompleted}
              activeRoundNo={currentRoundNo}
              timeOffsetSeconds={timeOffsetSeconds}
              roomTerminated={roomTerminated}
              livePlayerCount={livePlayerCount}
              maxPlayers={maxPlayers}
              timeDelta={timeDelta}
            />
          </div>
          <GameActiveBuffs
            hasShield={hasShield}
            scoreMultiplier={scoreMultiplier}
            hasSecondChance={hasSecondChance}
            classId={cardState.classId}
          />
        </div>

        {/* Layout Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-4 gap-6">
          {/* Main Question & Answer Panel */}
          <div className="lg:col-span-3 space-y-6">
            <QuestionCard
              hasCurrentQuestion={hasCurrentQuestion}
              questionText={questionText}
              roundCompleted={roundCompleted}
              hasAnswered={hasAnswered}
              isFoggy={isFoggy}
              isDelayRender={isDelayRender}
              isSemanticFlipped={isSemanticFlipped}
              hintPartial={hintPartial}
            />

            <AnswerPanel
              isEliminated={isEliminated}
              isSpectator={isSpectator}
              options={options}
              getTileVariant={getTileVariant}
              onSelect={handleSelectAnswer}
              disabled={isAnswerDisabled}
              disabledOptionCodes={disabledOptionCodes}
              isOptionLocked={isOptionLocked}
              fakeFlaggedIndexes={fakeFlaggedIndexes}
            />

            {/* Phase 2: Player's Card Hand */}
            {!isObserving && cardState.hand.length > 0 && (
              <div className="bg-white/80 backdrop-blur-sm rounded-2xl border-[3px] border-candy-ink p-4 shadow-[4px_4px_0_0_#2B2D42] space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-black uppercase text-candy-ink tracking-wider flex items-center gap-1.5">
                    <CardGlyph
                      variant="cards"
                      size={16}
                      className="text-candy-ink"
                    />
                    {t("cardsInHand", { count: cardState.hand.length })}
                  </span>
                  <span className="text-[11px] text-candy-ink/60">
                    {t("cardActivationPrompt")}
                  </span>
                </div>
                <CardHand
                  hand={cardState.hand}
                  playedCardIds={cardState.playedCardIds}
                  classId={cardState.classId}
                  onPickCard={handlePickHandCard}
                  disabled={roundCompleted || isObserving}
                  burningCardId={burningCardId}
                />
              </div>
            )}
          </div>

          {/* Sidebar Panel: Live Feed & Eliminators */}
          <GameSidebarPanel
            roundEndTime={match?.roundEndTime}
            roundDuration={roundDuration}
            activeRoundNo={currentRoundNo}
            timeOffsetSeconds={timeOffsetSeconds}
            roomTerminated={roomTerminated}
            hasAnswered={hasAnswered}
            isCorrect={activeAnswerResult?.isCorrect ?? null}
            isEliminated={isEliminated}
            players={players}
            userId={userId}
            roundCompleted={roundCompleted}
            matchStatus={match?.status}
            onLeaveClick={() => setShowLeaveModal(true)}
          />
        </div>
      </div>
    </AppShellLayout>
  );
}
