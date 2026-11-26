import type {
  AgentEvent,
  AgentOutcome,
  AgentOutcomeProgressSummary,
  AgentOutcomeSummaryInput,
  AgentOutcomesState,
  CreateAgentOutcomeInput,
  DeleteAgentOutcomeInput,
  OpenBotDesktopApi,
  UpdateAgentOutcomeInput,
} from "@openbot/contracts/ipc";

export type AgentOutcomesApi = Pick<
  OpenBotDesktopApi["agent"],
  "listOutcomes" | "createOutcome" | "updateOutcome" | "deleteOutcome" | "summarizeOutcomes" | "onEvent"
>;

export interface OutcomesPort {
  read: () => Promise<AgentOutcomesState | null>;
  summarize: (input: Omit<AgentOutcomeSummaryInput, "agentId">) => Promise<AgentOutcomeProgressSummary | null>;
  create: (input: Omit<CreateAgentOutcomeInput, "agentId">) => Promise<AgentOutcome>;
  update: (input: Omit<UpdateAgentOutcomeInput, "agentId">) => Promise<AgentOutcome>;
  remove: (input: Omit<DeleteAgentOutcomeInput, "agentId">) => Promise<void>;
  subscribe: (reload: () => void) => () => void;
}

export function agentOutcomesPort(
  agentId: string,
  serverId: string | undefined,
  api: AgentOutcomesApi = window.openbot.agent,
): OutcomesPort {
  return {
    read: () => api.listOutcomes(agentId, serverId),
    summarize: (input) => api.summarizeOutcomes({ ...input, agentId }, serverId),
    create: (input) => api.createOutcome({ ...input, agentId }, serverId),
    update: (input) => api.updateOutcome({ ...input, agentId }, serverId),
    remove: (input) => api.deleteOutcome({ ...input, agentId }, serverId),
    subscribe: (reload) =>
      api.onEvent((event: AgentEvent) => {
        if (
          (event.type === "outcomes-changed" && event.agentId === agentId) ||
          (event.type === "routines-changed" && event.agentId === agentId) ||
          (event.type === "waits-changed" && event.snapshot.agentId === agentId) ||
          (event.type === "agent-tasks-changed" && event.snapshot.agentId === agentId) ||
          (event.type === "approval" && event.approval.agentId === agentId) ||
          (event.type === "prompt" && event.agentId === agentId) ||
          (event.type === "agent-input-resolved" && event.agentId === agentId) ||
          (event.type === "browser-takeover-requested" && event.request.agentId === agentId) ||
          (event.type === "browser-takeover-resolved" && event.agentId === agentId)
        ) {
          reload();
        }
      }),
  };
}
