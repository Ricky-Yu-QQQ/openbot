import {
  type AgentOutcome,
  type AgentOutcomeProgressSummary,
  type AgentOutcomesState,
  isAgentOutcome,
  isAgentOutcomeProgressSummary,
  isAgentOutcomesState,
} from "@openbot/contracts/ipc";

export function decodeAgentOutcomesStateOrNull(value: unknown): AgentOutcomesState | null {
  if (value === null) return null;
  if (!isAgentOutcomesState(value)) throw new Error("Invalid outcomes payload from main process.");
  return value;
}

export function decodeAgentOutcome(value: unknown): AgentOutcome {
  if (!isAgentOutcome(value)) throw new Error("Invalid outcome payload from main process.");
  return value;
}

export function decodeAgentOutcomeProgressSummaryOrNull(value: unknown): AgentOutcomeProgressSummary | null {
  if (value === null) return null;
  if (!isAgentOutcomeProgressSummary(value)) throw new Error("Invalid outcome summary payload from main process.");
  return value;
}
