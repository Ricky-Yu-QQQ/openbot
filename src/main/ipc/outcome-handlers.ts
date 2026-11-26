import { AGENT_OUTCOMES_CAPABILITY } from "@openbot/contracts/team-protocol/agent-outcomes-v1";
import { sourceText } from "@openbot/i18n/source";
import {
  createAgentOutcome,
  deleteAgentOutcome,
  readAgentOutcomeSummary,
  readAgentOutcomes,
  updateAgentOutcome,
} from "@openbot/team-client/agent-outcomes";
import type { AgentMemoriesRequest } from "@openbot/team-client/team-api-requests";
import type { AgentService } from "../../backend/agent-service";
import { runCauseEffect } from "../../backend/effect-boundary";
import type { RemoteServerManager } from "../remote-server-manager";
import type { RemoteWorkflowError } from "../remote-service-effects";
import { parseAgentId } from "./agent-inputs";
import type { IpcGroupHandlers } from "./define-ipc-group";
import {
  parseAgentOutcomeSummaryInput,
  parseCreateAgentOutcome,
  parseDeleteAgentOutcome,
  parseUpdateAgentOutcome,
} from "./outcome-inputs";
import { scopedHandler } from "./scoped-handler";

interface OutcomeIpcDependencies {
  service: AgentService;
  remoteServers: RemoteServerManager;
}

export function outcomeIpcHandlers({
  service,
  remoteServers,
}: OutcomeIpcDependencies): Pick<IpcGroupHandlers, "agentOutcomes"> {
  function requireRemoteSupport(serverId: string): void {
    if (!remoteServers.supportsCapability(serverId, AGENT_OUTCOMES_CAPABILITY)) {
      throw new Error(sourceText("error.team.agentOutcomesUnsupported"));
    }
  }

  function requestFor(serverId: string): AgentMemoriesRequest<RemoteWorkflowError> {
    return (method, path, decode, body) => remoteServers.request(serverId, path, decode, { method, body });
  }

  return {
    agentOutcomes: {
      listOutcomes: scopedHandler(parseAgentId, {
        local: (agentId) => service.listOutcomes(agentId),
        remote: (agentId, serverId) =>
          runCauseEffect(
            readAgentOutcomes(
              requestFor(serverId),
              agentId,
              remoteServers.supportsCapability(serverId, AGENT_OUTCOMES_CAPABILITY),
            ),
          ),
      }),
      createOutcome: scopedHandler(parseCreateAgentOutcome, {
        local: (input) => service.createOutcome(input),
        remote: (input, serverId) => {
          requireRemoteSupport(serverId);
          return runCauseEffect(createAgentOutcome(requestFor(serverId), input));
        },
      }),
      updateOutcome: scopedHandler(parseUpdateAgentOutcome, {
        local: (input) => service.updateOutcome(input),
        remote: (input, serverId) => {
          requireRemoteSupport(serverId);
          return runCauseEffect(updateAgentOutcome(requestFor(serverId), input));
        },
      }),
      deleteOutcome: scopedHandler(parseDeleteAgentOutcome, {
        local: (input) => service.deleteOutcome(input),
        remote: (input, serverId) => {
          requireRemoteSupport(serverId);
          return runCauseEffect(deleteAgentOutcome(requestFor(serverId), input));
        },
      }),
      summarizeOutcomes: scopedHandler(parseAgentOutcomeSummaryInput, {
        local: (input) => service.summarizeOutcomes(input),
        remote: (input, serverId) =>
          runCauseEffect(
            readAgentOutcomeSummary(
              requestFor(serverId),
              input,
              remoteServers.supportsCapability(serverId, AGENT_OUTCOMES_CAPABILITY),
            ),
          ),
      }),
    },
  };
}
