import { estimateTextTokens, tokensPerSecond } from "@openbot/contracts/ipc";
import type { AgentMessage } from "@openbot/ui/data";
import type { AgentActivityMetrics } from "@openbot/ui/features/conversation/AgentActivity";
import { createEffect, createMemo, createSignal } from "solid-js";

const ACTIVE_GAP_LIMIT_MS = 2_500;
const TICK_INTERVAL_MS = 500;
const MIN_RATE_WINDOW_MS = 350;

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

export function agentTurnOutputTokens(messages: readonly AgentMessage[], turnId: string): number {
  let tokens = 0;
  for (const message of messages) {
    if (message.turnId !== turnId || message.author !== "agent") continue;
    if (message.kind === "thinking") {
      const items = message.items;
      if (items?.length) {
        for (const item of items) tokens += estimateTextTokens(item);
      } else {
        tokens += estimateTextTokens(message.body);
      }
    } else if (message.kind === "text") {
      tokens += estimateTextTokens(message.body);
    }
  }
  return tokens;
}

export function createLiveTurnMetrics(deps: {
  turnId: () => string | null | undefined;
  messages: () => readonly AgentMessage[];
  paused?: (() => boolean) | undefined;
}): () => AgentActivityMetrics | null {
  const [tick, setTick] = createSignal(Date.now());
  const outputTokens = createMemo(() => {
    const id = deps.turnId();
    return id ? agentTurnOutputTokens(deps.messages(), id) : 0;
  });

  createEffect(
    () => ({ id: deps.turnId(), paused: deps.paused?.() ?? false }),
    ({ id, paused }) => {
      if (!id || paused) return;
      setTick(Date.now());
      const timer = window.setInterval(() => setTick(Date.now()), TICK_INTERVAL_MS);
      return () => window.clearInterval(timer);
    },
  );

  const tracker = createMemo<TurnTracker | null>((previous) => {
    const id = deps.turnId();
    if (!id) return null;
    const tokens = outputTokens();
    const now = Date.now();
    if (!previous || previous.turnId !== id) {
      return {
        turnId: id,
        turnStartedAt: now,
        joinedMidTurn: tokens > 0,
        baselineTokens: tokens,
        firstTokenAt: null,
        lastTokens: 0,
        lastDeltaAt: null,
        activeMs: 0,
      };
    }
    const generated = Math.max(0, tokens - previous.baselineTokens);
    if (generated <= previous.lastTokens) return previous;
    const gap = previous.lastDeltaAt !== null ? now - previous.lastDeltaAt : 0;
    return {
      ...previous,
      firstTokenAt: !previous.joinedMidTurn && previous.firstTokenAt === null ? now : previous.firstTokenAt,
      activeMs: previous.activeMs + (gap > 0 && gap <= ACTIVE_GAP_LIMIT_MS ? gap : 0),
      lastDeltaAt: now,
      lastTokens: generated,
    };
  });

  return createMemo(() => {
    const current = tracker();
    const paused = deps.paused?.() ?? false;
    const now = tick();
    if (!current || paused) return null;
    const currentNow = Math.max(now, current.lastDeltaAt ?? 0);
    const firstTokenMs =
      current.firstTokenAt !== null ? Math.max(0, current.firstTokenAt - current.turnStartedAt) : null;
    const trailing =
      current.lastDeltaAt !== null && currentNow - current.lastDeltaAt <= ACTIVE_GAP_LIMIT_MS
        ? Math.max(0, currentNow - current.lastDeltaAt)
        : 0;
    const effectiveActiveMs = current.activeMs + trailing;
    const estimatedTokensPerSecond = tokensPerSecond(current.lastTokens, effectiveActiveMs, MIN_RATE_WINDOW_MS);
    if (firstTokenMs === null && estimatedTokensPerSecond === null) return null;
    return { firstTokenMs, estimatedTokensPerSecond };
  });
}
