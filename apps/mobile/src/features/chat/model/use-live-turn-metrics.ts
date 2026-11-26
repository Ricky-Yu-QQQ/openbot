import {
  CONVERSATION_MEMORY_CHANGES_ITEM_TYPE,
  CONVERSATION_PLAN_ITEM_TYPE,
  CONVERSATION_SUBAGENTS_ITEM_TYPE,
  type ConversationMessage,
  estimateTextTokens,
  tokensPerSecond,
} from "@openbot/contracts/ipc";
import { useEffect, useRef, useState } from "react";
import type { ChatMessage } from "./chat-messages";

const ACTIVE_GAP_LIMIT_MS = 2_500;
const TICK_INTERVAL_MS = 500;
const MIN_RATE_WINDOW_MS = 350;

export interface LiveTurnMetrics {
  firstTokenMs: number | null;
  estimatedTokensPerSecond: number | null;
}

interface TurnTracker {
  turnId: string;
  turnStartedAt: number;
  joinedMidTurn: boolean;
  baselineTokens: number;
  firstTokenAt: number | null;
  lastTokens: number;
  lastDeltaAt: number | null;
  activeMs: number;
}

export function conversationTurnOutputTokens(messages: readonly ConversationMessage[], turnId: string | null): number {
  if (!turnId) return 0;
  let tokens = 0;
  for (const message of messages) {
    if (message.turnId !== turnId || message.author !== "assistant") continue;
    if (
      message.itemType === "question_prompt" ||
      message.itemType === CONVERSATION_PLAN_ITEM_TYPE ||
      message.itemType === CONVERSATION_SUBAGENTS_ITEM_TYPE ||
      message.itemType === CONVERSATION_MEMORY_CHANGES_ITEM_TYPE
    )
      continue;
    tokens += estimateTextTokens(message.text);
  }
  return tokens;
}

export function visibleTurnOutputTokens(messages: readonly ChatMessage[], turnId: string | null): number {
  if (!turnId) return 0;
  let tokens = 0;
  for (const message of messages) {
    if (message.kind === "thinking" && message.turnId === turnId) {
      for (const step of message.steps) {
        if (!step.progress) tokens += estimateTextTokens(step.text);
      }
    } else if (
      message.kind === "message" &&
      message.author === "agent" &&
      !message.progress &&
      message.turnId === turnId
    ) {
      tokens += estimateTextTokens(message.body);
    }
  }
  return tokens;
}

export function useLiveTurnMetrics(
  turnId: string | null,
  outputTokens: number,
  paused = false,
): LiveTurnMetrics | null {
  const trackerRef = useRef<TurnTracker | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const eventNow = Date.now();
  if (!turnId) {
    trackerRef.current = null;
  } else if (trackerRef.current?.turnId !== turnId) {
    trackerRef.current = {
      turnId,
      turnStartedAt: eventNow,
      joinedMidTurn: outputTokens > 0,
      baselineTokens: outputTokens,
      firstTokenAt: null,
      lastTokens: 0,
      lastDeltaAt: null,
      activeMs: 0,
    };
  } else {
    const tracker = trackerRef.current;
    const generated = Math.max(0, outputTokens - tracker.baselineTokens);
    if (generated > tracker.lastTokens) {
      if (!tracker.joinedMidTurn && tracker.firstTokenAt === null) {
        tracker.firstTokenAt = eventNow;
      }
      if (tracker.lastDeltaAt !== null) {
        const gap = eventNow - tracker.lastDeltaAt;
        if (gap > 0 && gap <= ACTIVE_GAP_LIMIT_MS) tracker.activeMs += gap;
      }
      tracker.lastDeltaAt = eventNow;
      tracker.lastTokens = generated;
    }
  }

  useEffect(() => {
    if (!turnId || paused) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), TICK_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [turnId, paused]);

  const tracker = trackerRef.current;
  if (!turnId || paused || !tracker || tracker.turnId !== turnId) return null;
  const currentNow = Math.max(now, eventNow);
  const firstTokenMs = tracker.firstTokenAt !== null ? Math.max(0, tracker.firstTokenAt - tracker.turnStartedAt) : null;
  const trailing =
    tracker.lastDeltaAt !== null && currentNow - tracker.lastDeltaAt <= ACTIVE_GAP_LIMIT_MS
      ? Math.max(0, currentNow - tracker.lastDeltaAt)
      : 0;
  const effectiveActiveMs = tracker.activeMs + trailing;
  const estimatedTokensPerSecond = tokensPerSecond(tracker.lastTokens, effectiveActiveMs, MIN_RATE_WINDOW_MS);
  if (firstTokenMs === null && estimatedTokensPerSecond === null) return null;
  return { firstTokenMs, estimatedTokensPerSecond };
}
