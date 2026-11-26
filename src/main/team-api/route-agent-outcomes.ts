import { agentAccessRank } from "@openbot/contracts/ipc";
import { AGENT_OUTCOMES_CAPABILITY, AGENT_OUTCOMES_ROUTES } from "@openbot/contracts/team-protocol/agent-outcomes-v1";
import { TEAM_PROTOCOL_V10 } from "@openbot/contracts/team-protocol/v10";
import { sourceText } from "@openbot/i18n/source";
import { AgentOutcomeError } from "../../backend/agent/agent-outcome-store";
import {
  parseAgentOutcomeSummaryInput,
  parseCreateAgentOutcome,
  parseDeleteAgentOutcome,
  parseUpdateAgentOutcome,
} from "../ipc/outcome-inputs";
import type { TeamApiAgents } from "./dependencies";
import { HttpError } from "./http-error";
import type { RouteOutcome, TeamApiRequestContext } from "./request-context";
import {
  readJson,
  requireAgentLevel,
  requireListedAgent,
  requireVisibleBodyAgent,
  stringField,
} from "./request-helpers";

type OutcomeAgents = Pick<
  TeamApiAgents,
  "listAgents" | "listOutcomes" | "createOutcome" | "updateOutcome" | "deleteOutcome" | "summarizeOutcomes"
>;

const STATUS_BY_CODE = {
  conflict: 409,
  limit: 409,
  gone: 404,
  project: 400,
  invalid: 400,
} as const;

function parseOutcomeInput<T>(parse: (value: unknown) => T, body: unknown): T {
  try {
    return parse(body);
  } catch {
    throw new HttpError(400, sourceText("error.team.agentOutcomeInvalid"));
  }
}

export async function routeAgentOutcomes(
  context: TeamApiRequestContext,
  agents: OutcomeAgents,
  hiddenAgentIds: ReadonlySet<string>,
): Promise<RouteOutcome> {
  const { method, url, capabilities, request, json, protocol } = context;
  const { list, create, update, delete: remove, summary } = AGENT_OUTCOMES_ROUTES;
  if (
    method !== "POST" ||
    protocol < TEAM_PROTOCOL_V10 ||
    !capabilities.has(AGENT_OUTCOMES_CAPABILITY) ||
    ![list, create, update, remove, summary].some((path) => url.pathname === path)
  ) {
    return "unmatched";
  }
  const body = await readJson(request);
  const agentId = stringField(body, "agentId");
  requireVisibleBodyAgent(body, hiddenAgentIds);
  requireListedAgent(agents, agentId);
  try {
    if (url.pathname === list) {
      requireAgentLevel(context, agentId, "chat");
      const writable = agentAccessRank(context.agentLevel(agentId)) >= agentAccessRank("manage");
      return json(200, agents.listOutcomes(agentId, writable));
    }
    if (url.pathname === summary) {
      requireAgentLevel(context, agentId, "chat");
      return json(200, agents.summarizeOutcomes(parseOutcomeInput(parseAgentOutcomeSummaryInput, body)));
    }
    requireAgentLevel(context, agentId, "manage");
    if (url.pathname === create) {
      return json(201, agents.createOutcome(parseOutcomeInput(parseCreateAgentOutcome, body)));
    }
    if (url.pathname === update) {
      return json(200, agents.updateOutcome(parseOutcomeInput(parseUpdateAgentOutcome, body)));
    }
    agents.deleteOutcome(parseOutcomeInput(parseDeleteAgentOutcome, body));
    return json(200, {});
  } catch (error) {
    if (error instanceof AgentOutcomeError) throw new HttpError(STATUS_BY_CODE[error.code], error.message);
    throw error;
  }
}
