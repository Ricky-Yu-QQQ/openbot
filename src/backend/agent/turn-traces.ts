import { INPUT_LIMITS } from "@openbot/contracts/input-limits";
import {
  CONVERSATION_MEMORY_CHANGES_ITEM_TYPE,
  CONVERSATION_PLAN_ITEM_TYPE,
  CONVERSATION_SUBAGENTS_ITEM_TYPE,
  CONVERSATION_TRACE_STEP_LIMIT,
  CONVERSATION_TRACE_TEXT_LIMIT,
  type ConversationMessage,
  type ConversationTraceStep,
  type ConversationTraceStepKind,
  type ConversationTurnTrace,
} from "@openbot/contracts/ipc";
import { redactText } from "@openbot/logging";

export interface ToolOutcome {
  tool: string | null;
  result: string | null;
}

interface RunningTrace {
  startedAt: string;
  startedAtMs: number;
  firstTokenAtMs: number | null;
  lastTokenAt: Map<string, number>;
  steps: Map<string, ConversationTraceStep>;
  outcomes: Map<string, ToolOutcome>;
}

export class TurnTraces {
  readonly #turns = new Map<string, RunningTrace>();

  begin(turnId: string, startedAt: string, startedAtMs = Date.now()): void {
    const parsed = Date.parse(startedAt);
    this.#turns.set(turnId, {
      startedAt,
      startedAtMs: Number.isFinite(parsed) ? parsed : startedAtMs,
      firstTokenAtMs: null,
      lastTokenAt: new Map(),
      steps: new Map(),
      outcomes: new Map(),
    });
  }

  recordToken(turnId: string, itemId: string, atMs = Date.now()): void {
    const trace = this.#turns.get(turnId);
    if (!trace) return;
    trace.firstTokenAtMs ??= atMs;
    if (itemId) trace.lastTokenAt.set(itemId, atMs);
  }

  ensureFirstToken(turnId: string, atMs = Date.now()): void {
    const trace = this.#turns.get(turnId);
    if (!trace) return;
    trace.firstTokenAtMs ??= atMs;
  }

  observe(
    turnId: string,
    itemId: string,
    kind: ConversationTraceStepKind,
    event: {
      completed: boolean;
      failed?: boolean;
      text?: string | null;
      command?: string | null;
      recipientAgentIds?: string[] | null;
      error?: string | null;
      tool?: string | null;
      result?: string | null;
    },
  ): void {
    const trace = this.#turns.get(turnId);
    if (!trace || !itemId || itemId.length > INPUT_LIMITS.identifier) return;
    const now = new Date().toISOString();
    let step = trace.steps.get(itemId);
    if (!step) {
      if (trace.steps.size >= CONVERSATION_TRACE_STEP_LIMIT) return;
      step = { id: itemId, kind, startedAt: now, endedAt: null };
      trace.steps.set(itemId, step);
    }
    if (step.kind !== "tool") step.kind = kind;
    if (kind === "tool" && step.text === undefined && event.text)
      step.text = event.text.slice(0, CONVERSATION_TRACE_TEXT_LIMIT);
    const command = event.command?.trim();
    if (kind === "tool" && step.command === undefined && command)
      step.command = redactText(command).slice(0, CONVERSATION_TRACE_TEXT_LIMIT);
    if (kind === "tool" && step.recipientAgentIds === undefined && event.recipientAgentIds?.length)
      step.recipientAgentIds = [...event.recipientAgentIds];
    if (kind === "tool" && step.error === undefined && event.error) step.error = event.error;
    if (event.completed && step.endedAt === null) step.endedAt = now;
    if (event.completed && event.failed) step.failed = true;
    if (step.kind === "tool" && (event.tool || event.result)) {
      const outcome = trace.outcomes.get(itemId);
      trace.outcomes.set(itemId, {
        tool: outcome?.tool ?? event.tool ?? null,
        result: event.result ?? outcome?.result ?? null,
      });
    }
  }

  toolOutcomes(turnId: string): ReadonlyMap<string, ToolOutcome> {
    return this.#turns.get(turnId)?.outcomes ?? new Map();
  }

  take(turnId: string, endedAt: string): ConversationTurnTrace | null {
    const trace = this.#turns.get(turnId);
    this.#turns.delete(turnId);
    if (!trace) return null;
    const parsedEndedAt = Date.parse(endedAt);
    const endedAtMs = Number.isFinite(parsedEndedAt) ? parsedEndedAt : Date.now();
    const firstTokenMs =
      trace.firstTokenAtMs === null ? undefined : Math.max(0, Math.round(trace.firstTokenAtMs - trace.startedAtMs));
    const generationMs = computeGenerationMs(trace, endedAtMs);
    return {
      startedAt: trace.startedAt,
      endedAt,
      steps: [...trace.steps.values()],
      ...(firstTokenMs === undefined ? {} : { firstTokenMs }),
      ...(generationMs !== undefined && generationMs > 0 ? { generationMs } : {}),
    };
  }

  drop(turnId: string): void {
    this.#turns.delete(turnId);
  }

  clear(): void {
    this.#turns.clear();
  }
}

function computeGenerationMs(trace: RunningTrace, endedAtMs: number): number | undefined {
  const intervals: Array<[number, number]> = [];
  for (const step of trace.steps.values()) {
    if (step.kind !== "reasoning" && step.kind !== "message") continue;
    const startMs = Date.parse(step.startedAt);
    if (!Number.isFinite(startMs)) continue;
    const parsedEnd = step.endedAt !== null ? Date.parse(step.endedAt) : Number.NaN;
    const endMs = Number.isFinite(parsedEnd) ? parsedEnd : (trace.lastTokenAt.get(step.id) ?? endedAtMs);
    if (endMs > startMs) intervals.push([startMs, endMs]);
  }
  if (intervals.length > 0) {
    intervals.sort((left, right) => left[0] - right[0]);
    let mergedSum = 0;
    let [currentStart, currentEnd] = intervals[0] ?? [0, 0];
    for (let index = 1; index < intervals.length; index += 1) {
      const [start, end] = intervals[index] ?? [0, 0];
      if (start <= currentEnd) {
        if (end > currentEnd) currentEnd = end;
      } else {
        mergedSum += currentEnd - currentStart;
        currentStart = start;
        currentEnd = end;
      }
    }
    mergedSum += currentEnd - currentStart;
    if (mergedSum > 0) return Math.round(mergedSum);
  }
  if (trace.firstTokenAtMs !== null && endedAtMs > trace.firstTokenAtMs)
    return Math.round(endedAtMs - trace.firstTokenAtMs);
  return undefined;
}

export function traceMessage(
  messages: readonly ConversationMessage[],
  turnId: string,
): ConversationMessage | undefined {
  let thinking: ConversationMessage | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.author !== "assistant" || message.turnId !== turnId) continue;
    if (message.itemType === "commentary") {
      thinking ??= message;
      continue;
    }
    if (
      message.itemType === "question_prompt" ||
      message.itemType === CONVERSATION_PLAN_ITEM_TYPE ||
      message.itemType === CONVERSATION_SUBAGENTS_ITEM_TYPE ||
      message.itemType === CONVERSATION_MEMORY_CHANGES_ITEM_TYPE
    )
      continue;
    if (message.text.trim()) return message;
  }
  return thinking;
}
