import {
  type AgentOutcome,
  type AgentOutcomeProgressSummary,
  type AgentOutcomeSummaryInput,
  type AgentOutcomesState,
  type CreateAgentOutcomeInput,
  type DeleteAgentOutcomeInput,
  isAgentOutcome,
  isAgentOutcomeProgressSummary,
  isAgentOutcomesState,
  type UpdateAgentOutcomeInput,
} from "@openbot/contracts/ipc";
import { AGENT_OUTCOMES_ROUTES } from "@openbot/contracts/team-protocol/agent-outcomes-v1";
import { Effect } from "effect";
import type { AgentMemoriesRequest } from "./team-api-requests";

function decodeOutcomesState(value: unknown): AgentOutcomesState {
  if (!isAgentOutcomesState(value)) throw new Error("The host returned an invalid outcomes state.");
  return value;
}

function decodeOutcome(value: unknown): AgentOutcome {
  if (!isAgentOutcome(value)) throw new Error("The host returned an invalid outcome.");
  return value;
}

function decodeSummary(value: unknown): AgentOutcomeProgressSummary {
  if (!isAgentOutcomeProgressSummary(value)) throw new Error("The host returned an invalid outcome summary.");
  return value;
}

export function readAgentOutcomes<E>(
  request: AgentMemoriesRequest<E>,
  agentId: string,
  supported: boolean,
): Effect.Effect<AgentOutcomesState | null, E> {
  if (!supported) return Effect.succeed(null);
  return request("POST", AGENT_OUTCOMES_ROUTES.list, decodeOutcomesState, { agentId });
}

export function createAgentOutcome<E>(request: AgentMemoriesRequest<E>, input: CreateAgentOutcomeInput) {
  return request("POST", AGENT_OUTCOMES_ROUTES.create, decodeOutcome, { ...input });
}

export function updateAgentOutcome<E>(request: AgentMemoriesRequest<E>, input: UpdateAgentOutcomeInput) {
  return request("POST", AGENT_OUTCOMES_ROUTES.update, decodeOutcome, { ...input });
}

export function deleteAgentOutcome<E>(request: AgentMemoriesRequest<E>, input: DeleteAgentOutcomeInput) {
  return request("POST", AGENT_OUTCOMES_ROUTES.delete, () => undefined, { ...input });
}

export function readAgentOutcomeSummary<E>(
  request: AgentMemoriesRequest<E>,
  input: AgentOutcomeSummaryInput,
  supported: boolean,
): Effect.Effect<AgentOutcomeProgressSummary | null, E> {
  if (!supported) return Effect.succeed(null);
  return request("POST", AGENT_OUTCOMES_ROUTES.summary, decodeSummary, { ...input });
}
