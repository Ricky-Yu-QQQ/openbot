import { INPUT_LIMITS } from "../input-limits";
import {
  adminRoute,
  boolean,
  count,
  empty,
  fields,
  identifier,
  list,
  nullable,
  type OptionalRouteCodec,
  oneOf,
  string,
} from "./admin-wire";

export const SCOPED_AGENT_MEMORIES_CAPABILITY = "scoped-agent-memories-v1";
export const SCOPED_AGENT_MEMORY_PAGE_SIZE = 64;
export const SCOPED_AGENT_MEMORY_ROUTES = {
  page: "/v1/scoped-agent-memories/page",
  create: "/v1/scoped-agent-memories/create",
  update: "/v1/scoped-agent-memories/update",
  delete: "/v1/scoped-agent-memories/delete",
} as const;

const text = string(INPUT_LIMITS.agentMemoryText);
const scope = oneOf("user", "project");
const projectId = { projectId: identifier };
const revisionInput = { agentId: identifier, memoryId: identifier, expectedRevision: count };
const memory = fields(
  { id: identifier, text, scope, revision: count, updatedAt: string(64), writable: boolean },
  projectId,
);

export const SCOPED_AGENT_MEMORY_CODECS: ReadonlyMap<string, OptionalRouteCodec> = new Map([
  [
    SCOPED_AGENT_MEMORY_ROUTES.page,
    adminRoute(
      fields({ agentId: identifier, after: nullable(identifier) }),
      fields({
        projects: list(fields({ id: identifier, name: string(INPUT_LIMITS.path) }), 32),
        memories: list(memory, SCOPED_AGENT_MEMORY_PAGE_SIZE),
        nextCursor: nullable(identifier),
      }),
    ),
  ],
  [SCOPED_AGENT_MEMORY_ROUTES.create, adminRoute(fields({ agentId: identifier, text, scope }, projectId), memory)],
  [SCOPED_AGENT_MEMORY_ROUTES.update, adminRoute(fields({ ...revisionInput, text }), memory)],
  [SCOPED_AGENT_MEMORY_ROUTES.delete, adminRoute(fields(revisionInput), empty)],
]);
