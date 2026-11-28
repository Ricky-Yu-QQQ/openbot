import {
  type ConversationTraceStep,
  type ConversationTurnTrace,
  isConversationTurnTrace,
} from "../ipc-conversation-trace";
import { type DynamicRecord, isDynamicRecord, isString } from "../runtime-values";
import { decodeTeamProtocolV2Json } from "./webrtc-framing";

export const TEAM_CONVERSATION_TRACE_CAPABILITY = "conversation-trace-v1";

const MAXIMUM_DEPTH = 8;
const CONVERSATION_TRACE_WIRE_BUDGET = 1_000_000;

function sanitizeStep(step: ConversationTraceStep): ConversationTraceStep {
  return {
    id: step.id,
    kind: step.kind,
    ...(step.text === undefined ? {} : { text: step.text }),
    ...(step.command === undefined ? {} : { command: step.command }),
    ...(step.recipientAgentIds === undefined ? {} : { recipientAgentIds: [...step.recipientAgentIds] }),
    startedAt: step.startedAt,
    endedAt: step.endedAt,
    ...(step.failed === true ? { failed: true as const } : {}),
    ...(step.error === undefined ? {} : { error: step.error }),
    ...(step.inputTokens === undefined ? {} : { inputTokens: step.inputTokens }),
    ...(step.cachedInput === undefined ? {} : { cachedInput: step.cachedInput }),
    ...(step.outputTokens === undefined ? {} : { outputTokens: step.outputTokens }),
  };
}

function sanitizeTrace(trace: ConversationTurnTrace): ConversationTurnTrace {
  return {
    startedAt: trace.startedAt,
    endedAt: trace.endedAt,
    steps: trace.steps.map(sanitizeStep),
    ...(trace.tokens === undefined ? {} : { tokens: trace.tokens }),
    ...(trace.inputTokens === undefined ? {} : { inputTokens: trace.inputTokens }),
    ...(trace.cachedInput === undefined ? {} : { cachedInput: trace.cachedInput }),
    ...(trace.outputTokens === undefined ? {} : { outputTokens: trace.outputTokens }),
    ...(trace.firstTokenMs === undefined ? {} : { firstTokenMs: trace.firstTokenMs }),
    ...(trace.generationMs === undefined ? {} : { generationMs: trace.generationMs }),
    ...(trace.costUsd === undefined ? {} : { costUsd: trace.costUsd }),
  };
}

function isMessageWithTrace(value: unknown): value is DynamicRecord & { id: string; trace: ConversationTurnTrace } {
  return (
    isDynamicRecord(value) && isString(value.id) && value.trace !== undefined && isConversationTurnTrace(value.trace)
  );
}

function eachCandidate(
  value: unknown,
  visit: (message: DynamicRecord & { id: string; trace: ConversationTurnTrace }) => void,
  depth: number,
): void {
  if (depth > MAXIMUM_DEPTH) return;
  if (Array.isArray(value)) {
    for (let index = value.length - 1; index >= 0; index -= 1) eachCandidate(value[index], visit, depth + 1);
    return;
  }
  if (!isDynamicRecord(value)) return;
  if (isMessageWithTrace(value)) visit(value);
  if (Array.isArray(value.messages)) eachCandidate(value.messages, visit, depth + 1);
  if (isDynamicRecord(value.references)) {
    for (const entry of Object.values(value.references)) eachCandidate(entry, visit, depth + 1);
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === "messages" || key === "references" || key === "trace") continue;
    eachCandidate(child, visit, depth + 1);
  }
}

function collect(source: unknown): Map<string, ConversationTurnTrace> {
  const traces = new Map<string, ConversationTurnTrace>();
  let used = 0;
  eachCandidate(
    source,
    (message) => {
      if (traces.has(message.id)) return;
      const cleaned = sanitizeTrace(message.trace);
      const size = JSON.stringify(cleaned).length;
      if (used + size > CONVERSATION_TRACE_WIRE_BUDGET) return;
      traces.set(message.id, cleaned);
      used += size;
    },
    0,
  );
  return traces;
}

function apply(value: unknown, traces: ReadonlyMap<string, ConversationTurnTrace>, depth: number): void {
  if (depth > MAXIMUM_DEPTH) return;
  if (Array.isArray(value)) {
    for (const item of value) apply(item, traces, depth + 1);
    return;
  }
  if (!isDynamicRecord(value)) return;
  if (isString(value.id) && isString(value.author) && isString(value.createdAt)) {
    const trace = traces.get(value.id);
    if (trace !== undefined) Object.assign(value, { trace });
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === "trace") continue;
    apply(child, traces, depth + 1);
  }
}

export function addConversationTraces(target: unknown, source: unknown): void {
  const traces = collect(source);
  if (traces.size > 0) apply(target, traces, 0);
}

export function withConversationTraces(encoded: string, source: unknown): string {
  const traces = collect(source);
  if (traces.size === 0) return encoded;
  const value = decodeTeamProtocolV2Json(JSON.parse(encoded));
  apply(value, traces, 0);
  return JSON.stringify(value);
}
