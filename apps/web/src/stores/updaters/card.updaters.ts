import {
  ClientEvent,
  GAME_CONFIG,
  type CardId,
  type CardEffectEvent,
  type ClassAssignedSocketPayload,
} from "@arena/shared";
import type { SocketState } from "../socket-store.types";
import type {
  PendingCardCommand,
  PendingSecondChanceConsumption,
} from "../socket-store.state-maps";

function getEffectId(eff: CardEffectEvent): string {
  const seqNo = (eff as { seqNo?: number }).seqNo;
  if (typeof seqNo === "number" && Number.isFinite(seqNo) && seqNo > 0) {
    return `${eff.matchId}:${seqNo}`;
  }
  if (eff.eventId) return eff.eventId;
  if (eff.commandId) return eff.commandId;
  return `${eff.matchId}-${eff.roundNo}-${eff.cardId}-${eff.playedByPlayerId}-${eff.offerSeqNo}-${eff.serverTimestamp}`;
}

export function hasSecondChance(
  cardState: SocketState["cardState"] | undefined,
  userId: string | null | undefined,
  roundNo: number,
): boolean {
  if (!userId || !cardState) return false;

  const activeMatch = cardState.activeRoundEffects?.some(
    (e) =>
      (e.playedByPlayerId === userId || e.targetPlayerIds?.includes(userId)) &&
      e.effect.kind === "SECOND_CHANCE" &&
      (e.targetRoundNo ?? e.roundNo) === roundNo,
  );
  if (activeMatch) return true;

  const lastResolved = cardState.lastResolvedEffect;
  if (
    lastResolved &&
    (lastResolved.playedByPlayerId === userId ||
      lastResolved.targetPlayerIds?.includes(userId)) &&
    lastResolved.effect.kind === "SECOND_CHANCE" &&
    (lastResolved.targetRoundNo ?? lastResolved.roundNo) === roundNo
  ) {
    return true;
  }

  return false;
}

export function applyClassAssignedState(
  state: SocketState,
  data: ClassAssignedSocketPayload,
): Partial<SocketState> {
  const activeMatchId = state.room?.currentMatchId ?? state.match?.id ?? null;
  if (!activeMatchId || data.matchId !== activeMatchId) {
    return {};
  }
  if (state.userId && data.playerId !== state.userId) {
    return {};
  }

  const updatedRoomPlayers = state.room?.players.map((p) =>
    p.id === data.playerId ? { ...p, classId: data.classId } : p,
  );

  const updatedMatchPlayers = state.match?.players.map((p) =>
    p.id === data.playerId ? { ...p, classId: data.classId } : p,
  );

  return {
    cardState: {
      ...state.cardState,
      classId: data.classId,
    },
    room:
      state.room && updatedRoomPlayers
        ? { ...state.room, players: updatedRoomPlayers }
        : state.room,
    match:
      state.match && updatedMatchPlayers
        ? { ...state.match, players: updatedMatchPlayers }
        : state.match,
  };
}

export function applyCardOfferState(
  state: SocketState,
  data: {
    matchId: string;
    roundNo: number;
    playerId: string;
    offeredCardIds: readonly [CardId, CardId, CardId];
    offerSeqNo: number;
    seedUsed: string;
    durationMs?: number;
    expiresAt?: number;
  },
): Partial<SocketState> {
  const activeMatchId = state.room?.currentMatchId ?? state.match?.id ?? null;
  if (activeMatchId === null || data.matchId !== activeMatchId) {
    return {};
  }
  // Only apply to the designated player
  if (state.userId && data.playerId !== state.userId) {
    return {};
  }

  // If there is an existing offer, only accept newer/matching sequence
  if (
    state.cardState.currentOffer &&
    data.offerSeqNo < state.cardState.currentOffer.offerSeqNo
  ) {
    return {};
  }

  const serverExpiresAt = data.expiresAt;
  const currentOffer = state.cardState.currentOffer;
  let expiresAt: number;

  if (serverExpiresAt !== undefined) {
    expiresAt = serverExpiresAt;
  } else if (
    currentOffer?.offerSeqNo === data.offerSeqNo &&
    currentOffer.expiresAt
  ) {
    expiresAt = currentOffer.expiresAt;
  } else {
    const durationMs = data.durationMs || GAME_CONFIG.CARD_OFFER_DURATION_MS;
    expiresAt = Date.now() + durationMs;
  }

  return {
    cardState: {
      ...state.cardState,
      currentOffer: {
        matchId: data.matchId,
        roundNo: data.roundNo,
        offeredCardIds: data.offeredCardIds,
        offerSeqNo: data.offerSeqNo,
        seedUsed: data.seedUsed,
        expiresAt,
      },
    },
  };
}

export function applyCardPickedState(
  state: SocketState,
  data: {
    matchId: string;
    roundNo: number;
    playerId: string;
    selectedCardId: CardId;
    offerSeqNo: number;
  },
): Partial<SocketState> {
  const activeMatchId = state.room?.currentMatchId ?? state.match?.id ?? null;
  if (activeMatchId === null || data.matchId !== activeMatchId) {
    return {};
  }
  if (state.userId && data.playerId !== state.userId) {
    return {};
  }

  // If currentOffer is active and offerSeqNo does not match, ignore stale pick
  if (
    state.cardState.currentOffer &&
    data.offerSeqNo !== state.cardState.currentOffer.offerSeqNo
  ) {
    return {};
  }

  const currentHand = state.cardState.hand;
  const isAlreadyInHand = currentHand.includes(data.selectedCardId);
  const nextHand = isAlreadyInHand
    ? currentHand
    : [...currentHand, data.selectedCardId];

  return {
    cardState: {
      ...state.cardState,
      hand: nextHand,
      offerSeqNoByCardId: {
        ...state.cardState.offerSeqNoByCardId,
        [data.selectedCardId]: data.offerSeqNo,
      },
      currentOffer: null, // dismiss active offer
    },
  };
}

export function applyCardResolvedState(
  state: SocketState,
  data: CardEffectEvent,
  options?: { isReplay?: boolean; now?: number },
): Partial<SocketState> {
  const activeMatchId = state.room?.currentMatchId ?? state.match?.id ?? null;
  if (activeMatchId === null || data.matchId !== activeMatchId) {
    return {};
  }

  const isPlayedBySelf = state.userId && data.playedByPlayerId === state.userId;
  const currentPlayed = state.cardState.playedCardIds;
  const nextPlayed =
    isPlayedBySelf && data.cardId && !currentPlayed.includes(data.cardId)
      ? [...currentPlayed, data.cardId]
      : currentPlayed;

  const currentRoundNo = state.match?.currentRoundNo ?? data.roundNo;
  const targetRoundNo = data.targetRoundNo ?? data.roundNo;

  const isCurrentRound = targetRoundNo <= currentRoundNo;

  const currentActive = state.cardState.activeRoundEffects ?? [];
  const currentPending = state.cardState.pendingNextRoundEffects ?? [];
  const incomingEffectId = getEffectId(data);
  const currentConsumedIds = state.cardState.consumedEffectIds ?? [];

  if (currentConsumedIds.includes(incomingEffectId)) {
    return {
      cardState: {
        ...state.cardState,
        playedCardIds: nextPlayed,
      },
    };
  }

  if (state.userId && data.blockedTargetIds?.includes(state.userId)) {
    const userId = state.userId;
    const lastResolved = state.cardState.lastResolvedEffect;
    const hasExactShieldForRound = [
      ...currentActive,
      ...currentPending,
      ...(lastResolved ? [lastResolved] : []),
    ].some(
      (e) =>
        e.playedByPlayerId === userId &&
        e.effect.kind === "SHIELD" &&
        e.effect.expiresAtRound === data.roundNo,
    );
    const isActiveShieldForSelf = (e: CardEffectEvent) =>
      e.playedByPlayerId === userId &&
      e.effect.kind === "SHIELD" &&
      (hasExactShieldForRound
        ? e.effect.expiresAtRound === data.roundNo
        : e.roundNo <= data.roundNo && e.effect.expiresAtRound >= data.roundNo);
    const consumedShieldIds: string[] = [];
    const nextActive = currentActive.filter((e) => {
      if (isActiveShieldForSelf(e)) {
        consumedShieldIds.push(getEffectId(e));
        return false;
      }
      return true;
    });
    const nextPending = currentPending.filter((e) => {
      if (isActiveShieldForSelf(e)) {
        consumedShieldIds.push(getEffectId(e));
        return false;
      }
      return true;
    });
    const consumeLast = Boolean(
      lastResolved && isActiveShieldForSelf(lastResolved),
    );
    if (consumeLast && lastResolved) {
      consumedShieldIds.push(getEffectId(lastResolved));
    }
    const nextConsumed = Array.from(
      new Set([...currentConsumedIds, incomingEffectId, ...consumedShieldIds]),
    );
    return {
      cardState: {
        ...state.cardState,
        playedCardIds: nextPlayed,
        lastResolvedEffect: consumeLast ? null : lastResolved,
        activeRoundEffects: nextActive,
        pendingNextRoundEffects: nextPending,
        consumedEffectIds: nextConsumed,
      },
    };
  }

  const now = options?.now ?? Date.now();
  let resolvedData = data;
  if (options?.isReplay) {
    const isExpiredTemporary =
      data.resolution === "TEMPORARY" &&
      data.expiresAtServer != null &&
      data.expiresAtServer - now <= 0;
    const isExpiredDelayRender =
      data.effect.kind === "DELAY_RENDER" &&
      data.expiresAtServer == null &&
      data.serverTimestamp + data.effect.delayMs - now <= 0;
    if (isExpiredTemporary || isExpiredDelayRender) {
      const expiredId = getEffectId(data);
      const consumedIds = state.cardState.consumedEffectIds ?? [];
      const nextActive = currentActive.filter(
        (e) => getEffectId(e) !== expiredId,
      );
      const nextPending = currentPending.filter(
        (e) => getEffectId(e) !== expiredId,
      );
      const currentLast = state.cardState.lastResolvedEffect;
      const nextLast =
        currentLast && getEffectId(currentLast) === expiredId
          ? null
          : currentLast;
      return {
        cardState: {
          ...state.cardState,
          playedCardIds: nextPlayed,
          activeRoundEffects: nextActive,
          pendingNextRoundEffects: nextPending,
          lastResolvedEffect: nextLast,
          consumedEffectIds: consumedIds.includes(expiredId)
            ? consumedIds
            : [...consumedIds, expiredId],
        },
      };
    }
  }

  const effectId = getEffectId(data);
  const existingEffect =
    currentActive.find((e) => getEffectId(e) === effectId) ??
    currentPending.find((e) => getEffectId(e) === effectId);

  if (data.resolution === "TEMPORARY" && data.expiresAtServer != null) {
    const expiresAtServer = data.expiresAtServer;
    const incomingRemainingMs: number | null | undefined = data.remainingMs;
    resolvedData = {
      ...data,
      remainingMs: options?.isReplay
        ? expiresAtServer - now
        : existingEffect?.remainingMs != null
          ? existingEffect.remainingMs
          : incomingRemainingMs != null
            ? incomingRemainingMs
            : Math.max(0, expiresAtServer - now),
    } as unknown as CardEffectEvent;
  } else if (
    data.effect.kind === "DELAY_RENDER" &&
    data.expiresAtServer == null
  ) {
    const expiresAt =
      !options?.isReplay && existingEffect?.expiresAtServer != null
        ? existingEffect.expiresAtServer
        : data.serverTimestamp + data.effect.delayMs;
    const incomingRemainingMs: number | null | undefined = data.remainingMs;
    const remainingMs = options?.isReplay
      ? expiresAt - now
      : existingEffect?.remainingMs != null
        ? existingEffect.remainingMs
        : incomingRemainingMs != null
          ? incomingRemainingMs
          : data.effect.delayMs;
    resolvedData = {
      ...data,
      expiresAtServer: expiresAt,
      remainingMs,
    } as unknown as CardEffectEvent;
  }

  const consumedIds = state.cardState.consumedEffectIds ?? [];
  if (consumedIds.includes(effectId)) {
    return {
      cardState: {
        ...state.cardState,
        playedCardIds: nextPlayed,
      },
    };
  }

  const alreadyInActive = currentActive.some(
    (e) => getEffectId(e) === effectId,
  );
  const alreadyInPending = currentPending.some(
    (e) => getEffectId(e) === effectId,
  );

  if (alreadyInActive || alreadyInPending) {
    const nextActive = alreadyInActive
      ? currentActive.map((e) =>
          getEffectId(e) === effectId ? resolvedData : e,
        )
      : currentActive;
    const nextPending = alreadyInPending
      ? currentPending.map((e) =>
          getEffectId(e) === effectId ? resolvedData : e,
        )
      : currentPending;
    const currentLast = state.cardState.lastResolvedEffect;
    const shouldUpdateLast =
      !options?.isReplay ||
      currentLast === null ||
      getEffectId(currentLast) === effectId;
    return {
      cardState: {
        ...state.cardState,
        playedCardIds: nextPlayed,
        lastResolvedEffect: shouldUpdateLast ? resolvedData : currentLast,
        activeRoundEffects: nextActive,
        pendingNextRoundEffects: nextPending,
      },
    };
  }

  const nextActive = isCurrentRound
    ? [...currentActive, resolvedData]
    : currentActive;
  const nextPending = isCurrentRound
    ? currentPending
    : [...currentPending, resolvedData];

  return {
    cardState: {
      ...state.cardState,
      playedCardIds: nextPlayed,
      lastResolvedEffect: resolvedData,
      activeRoundEffects: nextActive,
      pendingNextRoundEffects: nextPending,
    },
  };
}

export function applyConsumeSecondChance(
  state: SocketState,
  playerId?: string,
  roundNo?: number,
): Partial<SocketState> {
  const targetId = playerId ?? state.userId;
  if (!targetId) return {};

  const matchesRound = (e: { targetRoundNo?: number; roundNo: number }) =>
    roundNo === undefined || (e.targetRoundNo ?? e.roundNo) === roundNo;

  const currentActive = state.cardState.activeRoundEffects ?? [];
  const consumedFromActive: string[] = [];
  const nextActive = currentActive.filter((e) => {
    const isTarget =
      (e.playedByPlayerId === targetId ||
        e.targetPlayerIds?.includes(targetId)) &&
      e.effect.kind === "SECOND_CHANCE" &&
      matchesRound(e);
    if (isTarget) {
      consumedFromActive.push(getEffectId(e));
      return false;
    }
    return true;
  });

  const lastResolved = state.cardState.lastResolvedEffect;
  const isLastResolvedTarget = Boolean(
    lastResolved &&
    (lastResolved.playedByPlayerId === targetId ||
      lastResolved.targetPlayerIds?.includes(targetId)) &&
    lastResolved.effect.kind === "SECOND_CHANCE" &&
    matchesRound(lastResolved),
  );

  if (isLastResolvedTarget && lastResolved) {
    consumedFromActive.push(getEffectId(lastResolved));
  }

  const nextLastResolved = isLastResolvedTarget ? null : lastResolved;

  const currentConsumed = state.cardState.consumedEffectIds ?? [];
  const nextConsumed = Array.from(
    new Set([...currentConsumed, ...consumedFromActive]),
  );

  return {
    cardState: {
      ...state.cardState,
      activeRoundEffects: nextActive,
      lastResolvedEffect: nextLastResolved,
      consumedEffectIds: nextConsumed,
    },
  };
}

export function applyOptimisticCardPick(
  state: SocketState,
  data: { cardId: CardId; offerSeqNo: number },
): Partial<SocketState> {
  const { cardId, offerSeqNo } = data;
  return {
    cardState: {
      ...state.cardState,
      hand: state.cardState.hand.includes(cardId)
        ? state.cardState.hand
        : [...state.cardState.hand, cardId],
      offerSeqNoByCardId: {
        ...state.cardState.offerSeqNoByCardId,
        [cardId]: offerSeqNo,
      },
      currentOffer: null,
    },
  };
}

export function applyOptimisticCardPlay(
  state: SocketState,
  data: { cardId: CardId },
): Partial<SocketState> {
  const { cardId } = data;
  return {
    cardState: {
      ...state.cardState,
      playedCardIds: state.cardState.playedCardIds.includes(cardId)
        ? state.cardState.playedCardIds
        : [...state.cardState.playedCardIds, cardId],
    },
  };
}

export function applySubmitAnswerErrorState(
  state: SocketState,
  data: { failedEvent?: string; submissionId?: string },
  savedSecondChance?: PendingSecondChanceConsumption,
): Partial<SocketState> {
  const { submissionId } = data;
  const pendingAnswer = state.pendingAnswer;
  if (
    !pendingAnswer ||
    data.failedEvent !== ClientEvent.SUBMIT_ANSWER ||
    submissionId !== pendingAnswer.submissionId
  ) {
    return {};
  }

  const currentMatchId = state.room?.currentMatchId ?? state.match?.id;
  const shouldRestoreCard =
    savedSecondChance &&
    (!currentMatchId || savedSecondChance.matchId === currentMatchId);

  return {
    pendingAnswer: null,
    ...(shouldRestoreCard ? { cardState: savedSecondChance.cardState } : {}),
  };
}

export function applyCardCommandErrorState(
  state: SocketState,
  data: { failedEvent?: string; commandId?: string },
  pending?: PendingCardCommand,
): Partial<SocketState> {
  if (
    (data.failedEvent !== ClientEvent.CARD_PICK &&
      data.failedEvent !== ClientEvent.CARD_PLAY) ||
    !data.commandId ||
    !pending
  ) {
    return {};
  }

  const currentMatchId = state.room?.currentMatchId ?? state.match?.id;
  if (currentMatchId !== pending.matchId) {
    return {};
  }

  if (pending.type === "PICK") {
    const nextOfferSeqNo = {
      ...state.cardState.offerSeqNoByCardId,
    };
    if (pending.addedToHand) {
      delete nextOfferSeqNo[pending.cardId];
    }
    return {
      cardState: {
        ...state.cardState,
        hand: pending.addedToHand
          ? state.cardState.hand.filter((id) => id !== pending.cardId)
          : state.cardState.hand,
        offerSeqNoByCardId: nextOfferSeqNo,
        currentOffer:
          state.cardState.currentOffer ??
          (pending.previousOffer?.matchId === currentMatchId
            ? pending.previousOffer
            : null),
      },
    };
  }

  if (pending.type === "PLAY") {
    return {
      cardState: {
        ...state.cardState,
        playedCardIds: pending.addedToPlayed
          ? state.cardState.playedCardIds.filter((id) => id !== pending.cardId)
          : state.cardState.playedCardIds,
      },
    };
  }

  return {};
}
