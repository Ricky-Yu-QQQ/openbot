import { INPUT_LIMITS } from "./input-limits";
import { isBoundedString, isIdentifier, isNullableBoundedString } from "./ipc-bounded-values";
import { isDynamicRecord, isNumber, isOneOf } from "./runtime-values";

export const CONVERSATION_TRACE_STEP_KINDS = ["reasoning", "tool", "message"] as const;
export type ConversationTraceStepKind = (typeof CONVERSATION_TRACE_STEP_KINDS)[number];

export interface ConversationTraceStep {
  id: string;
  kind: ConversationTraceStepKind;
  text?: string | undefined;
  command?: string | undefined;
  recipientAgentIds?: string[] | undefined;
  startedAt: string;
  endedAt: string | null;
  failed?: true | undefined;
  error?: string | undefined;
}

export interface ConversationTurnTrace {
  startedAt: string;
  endedAt: string | null;
  steps: ConversationTraceStep[];
  tokens?: number | undefined;
  cachedInput?: number | undefined;
  outputTokens?: number | undefined;
  firstTokenMs?: number | undefined;
  generationMs?: number | undefined;
  costUsd?: number | null | undefined;
}

export const CONVERSATION_TRACE_STEP_LIMIT = 500;
export const CONVERSATION_TRACE_TEXT_LIMIT = 500;
const TIME_LIMIT = 160;

export function isConversationTurnTrace(value: unknown): value is ConversationTurnTrace {
  return (
    isDynamicRecord(value) &&
    isBoundedString(value.startedAt, TIME_LIMIT) &&
    isNullableBoundedString(value.endedAt, TIME_LIMIT) &&
    Array.isArray(value.steps) &&
    value.steps.length <= CONVERSATION_TRACE_STEP_LIMIT &&
    value.steps.every(isConversationTraceStep) &&
    (value.tokens === undefined || isCount(value.tokens)) &&
    (value.cachedInput === undefined || isCount(value.cachedInput)) &&
    (value.outputTokens === undefined || isCount(value.outputTokens)) &&
    (value.firstTokenMs === undefined || isCount(value.firstTokenMs)) &&
    (value.generationMs === undefined || isCount(value.generationMs)) &&
    (value.costUsd === undefined || value.costUsd === null || isCost(value.costUsd))
  );
}

function isConversationTraceStep(value: unknown): value is ConversationTraceStep {
  return (
    isDynamicRecord(value) &&
    isIdentifier(value.id) &&
    isOneOf(CONVERSATION_TRACE_STEP_KINDS, value.kind) &&
    (value.text === undefined || isBoundedString(value.text, CONVERSATION_TRACE_TEXT_LIMIT)) &&
    (value.command === undefined || isBoundedString(value.command, CONVERSATION_TRACE_TEXT_LIMIT)) &&
    (value.error === undefined || isBoundedString(value.error, CONVERSATION_TRACE_TEXT_LIMIT)) &&
    (value.recipientAgentIds === undefined ||
      (Array.isArray(value.recipientAgentIds) &&
        value.recipientAgentIds.length <= INPUT_LIMITS.messageRecipients &&
        value.recipientAgentIds.every(isIdentifier))) &&
    isBoundedString(value.startedAt, TIME_LIMIT) &&
    isNullableBoundedString(value.endedAt, TIME_LIMIT) &&
    (value.failed === undefined || value.failed === true)
  );
}

function isCount(value: unknown): value is number {
  return isNumber(value) && Number.isSafeInteger(value) && value >= 0;
}

function isCost(value: unknown): value is number {
  return isNumber(value) && Number.isFinite(value) && value >= 0;
}

export function estimateTextTokens(text: string): number {
  if (text.trim().length === 0) return 0;
  let cjk = 0;
  let other = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (
      (code >= 0x3000 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.round(cjk * 0.6 + other * 0.25));
}

export function tokensPerSecond(tokens: number, durationMs: number, minDurationMs = 100): number | null {
  if (!Number.isFinite(tokens) || tokens <= 0 || !Number.isFinite(durationMs) || durationMs < minDurationMs) {
    return null;
  }
  return (tokens * 1_000) / durationMs;
}

export function traceOutputTokensPerSecond(
  trace: Pick<ConversationTurnTrace, "outputTokens" | "generationMs" | "startedAt" | "endedAt">,
): number | null {
  if (trace.outputTokens === undefined || trace.outputTokens <= 0) return null;
  const fallbackMs = Date.parse(trace.endedAt ?? "") - Date.parse(trace.startedAt);
  const durationMs =
    trace.generationMs !== undefined && trace.generationMs > 0
      ? trace.generationMs
      : Number.isFinite(fallbackMs) && fallbackMs > 0
        ? fallbackMs
        : 0;
  return tokensPerSecond(trace.outputTokens, durationMs, 100);
}
