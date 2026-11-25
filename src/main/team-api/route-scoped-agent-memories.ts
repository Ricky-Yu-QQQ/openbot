import {
  SCOPED_AGENT_MEMORIES_CAPABILITY,
  SCOPED_AGENT_MEMORY_PAGE_SIZE,
  SCOPED_AGENT_MEMORY_ROUTES,
} from "@openbot/contracts/team-protocol/scoped-agent-memories-v1";
import { TEAM_PROTOCOL_V10 } from "@openbot/contracts/team-protocol/v10";
import { sourceText } from "@openbot/i18n/source";
import { ScopedMemoryError } from "../../backend/agent/scoped-memory-store";
import { parseCreateScopedMemory, parseDeleteScopedMemory, parseUpdateScopedMemory } from "../ipc/scoped-memory-inputs";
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

type ScopedMemoryAgents = Pick<
  TeamApiAgents,
  "listAgents" | "listScopedMemories" | "createScopedMemory" | "updateScopedMemory" | "deleteScopedMemory"
>;

const STATUS_BY_CODE = {
  conflict: 409,
  project: 400,
  owner: 403,
  limit: 409,
  gone: 404,
  text: 400,
} as const;

function parseMemoryInput<T>(parse: (value: unknown) => T, body: unknown): T {
  try {
    return parse(body);
  } catch {
    throw new HttpError(400, sourceText("error.team.scopedMemoryInvalid"));
  }
}

export async function routeScopedAgentMemories(
  context: TeamApiRequestContext,
  agents: ScopedMemoryAgents,
  hiddenAgentIds: ReadonlySet<string>,
): Promise<RouteOutcome> {
  const { method, url, capabilities, request, json, protocol } = context;
  const { page, create, update, delete: remove } = SCOPED_AGENT_MEMORY_ROUTES;
  if (
    method !== "POST" ||
    protocol < TEAM_PROTOCOL_V10 ||
    !capabilities.has(SCOPED_AGENT_MEMORIES_CAPABILITY) ||
    ![page, create, update, remove].some((path) => url.pathname === path)
  )
    return "unmatched";
  const body = await readJson(request);
  const agentId = stringField(body, "agentId");
  requireVisibleBodyAgent(body, hiddenAgentIds);
  requireListedAgent(agents, agentId);
  requireAgentLevel(context, agentId, "manage");
  try {
    if (url.pathname === page) {
      const after = body.after === null ? null : stringField(body, "after");
      const { projects, memories } = agents.listScopedMemories(agentId);
      const remaining = memories
        .filter((memory) => after === null || memory.id > after)
        .sort((a, b) => (a.id < b.id ? -1 : 1));
      const entries = remaining.slice(0, SCOPED_AGENT_MEMORY_PAGE_SIZE);
      return json(200, {
        projects,
        memories: entries,
        nextCursor: remaining.length > entries.length ? (entries.at(-1)?.id ?? null) : null,
      });
    }
    if (url.pathname === create) {
      return json(201, agents.createScopedMemory(parseMemoryInput(parseCreateScopedMemory, body)));
    }
    if (url.pathname === update) {
      return json(200, agents.updateScopedMemory(parseMemoryInput(parseUpdateScopedMemory, body)));
    }
    agents.deleteScopedMemory(parseMemoryInput(parseDeleteScopedMemory, body));
    return json(200, {});
  } catch (error) {
    if (error instanceof ScopedMemoryError) throw new HttpError(STATUS_BY_CODE[error.code], error.message);
    throw error;
  }
}
