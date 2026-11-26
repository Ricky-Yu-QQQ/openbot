import {
  AGENT_OUTCOME_ACTIVE_LIMIT,
  type AgentEvent,
  type AgentOutcome,
  type AgentOutcomeProgressSummary,
  type AgentOutcomeProject,
  type AgentOutcomesState,
  type ClientAgentSummary,
  type OpenBotDesktopApi,
} from "@openbot/contracts/ipc";
import { sourceText } from "@openbot/i18n/source";

type AgentOutcomesMethods = Pick<
  OpenBotDesktopApi["agent"],
  "listOutcomes" | "createOutcome" | "updateOutcome" | "deleteOutcome" | "summarizeOutcomes"
>;

export function mockOutcomes(
  agents: () => readonly ClientAgentSummary[],
  emit: (event: AgentEvent) => void,
): AgentOutcomesMethods {
  const outcomes = new Map<string, AgentOutcome>();
  const projectIds = new Map<string, string>();

  function projects(agentId: string): AgentOutcomeProject[] {
    const folders = agents().find((agent) => agent.id === agentId)?.additionalFolders ?? [];
    return [...new Set(folders)].map((folder) => {
      const id = projectIds.get(folder) ?? `project-${projectIds.size + 1}`;
      projectIds.set(folder, id);
      return {
        id,
        name:
          folder
            .split(/[/\\]+/)
            .filter(Boolean)
            .at(-1) ?? folder,
      };
    });
  }

  return {
    listOutcomes: async (agentId): Promise<AgentOutcomesState | null> => {
      const entries = [...outcomes.values()].filter((outcome) => outcome.agentId === agentId);
      return {
        agentId,
        limit: AGENT_OUTCOME_ACTIVE_LIMIT,
        writable: true,
        projects: projects(agentId),
        outcomes: entries,
        suggestions: [],
      };
    },
    createOutcome: async (input) => {
      const now = new Date().toISOString();
      const outcome: AgentOutcome = {
        id: `outcome-${crypto.randomUUID()}`,
        agentId: input.agentId,
        title: input.title.trim(),
        aim: input.aim.trim(),
        projectId: input.projectId ?? null,
        state: "active",
        revision: 1,
        linkedTaskIds: [...(input.linkedTaskIds ?? [])],
        linkedRoutineIds: [...(input.linkedRoutineIds ?? [])],
        recentEvidence: [],
        needsUser: null,
        sourceKind: input.sourceKind ?? "manual",
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      };
      outcomes.set(outcome.id, outcome);
      emit({ type: "outcomes-changed", agentId: input.agentId });
      return { ...outcome };
    },
    updateOutcome: async (input) => {
      const current = outcomes.get(input.outcomeId);
      if (!current || current.agentId !== input.agentId) throw new Error(sourceText("error.backend.outcomeGone"));
      if (current.revision !== input.expectedRevision) throw new Error(sourceText("error.backend.outcomeConflict"));
      const nextState = input.state ?? (current.state === "needs_user" ? "active" : current.state);
      const now = new Date().toISOString();
      const updated: AgentOutcome = {
        ...current,
        title: input.title?.trim() ?? current.title,
        aim: input.aim?.trim() ?? current.aim,
        projectId: input.projectId === undefined ? current.projectId : input.projectId,
        state: nextState,
        revision: current.revision + 1,
        linkedTaskIds: input.linkedTaskIds ? [...input.linkedTaskIds] : current.linkedTaskIds,
        linkedRoutineIds: input.linkedRoutineIds ? [...input.linkedRoutineIds] : current.linkedRoutineIds,
        updatedAt: now,
        completedAt:
          nextState === "completed"
            ? (current.completedAt ?? now)
            : nextState === "active"
              ? null
              : current.completedAt,
      };
      outcomes.set(updated.id, updated);
      emit({ type: "outcomes-changed", agentId: input.agentId });
      return { ...updated };
    },
    deleteOutcome: async (input) => {
      const current = outcomes.get(input.outcomeId);
      if (!current || current.agentId !== input.agentId) throw new Error(sourceText("error.backend.outcomeGone"));
      if (current.revision !== input.expectedRevision) throw new Error(sourceText("error.backend.outcomeConflict"));
      outcomes.delete(input.outcomeId);
      emit({ type: "outcomes-changed", agentId: input.agentId });
    },
    summarizeOutcomes: async (input): Promise<AgentOutcomeProgressSummary | null> => {
      const entries = [...outcomes.values()].filter((outcome) => outcome.agentId === input.agentId);
      const now = new Date().toISOString();
      const timezone = input.timezone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
      const completed = entries
        .filter((entry) => entry.state === "completed")
        .map((entry) => ({
          outcomeId: entry.id,
          title: entry.title,
          state: entry.state,
          completedInWindow: true,
          settledEvidenceCount: entry.recentEvidence.length,
          latestSummary: entry.recentEvidence[0]?.summary ?? entry.aim,
          latestOccurredAt: entry.completedAt ?? entry.updatedAt,
        }));
      const needsUser = entries
        .filter((entry) => entry.state === "needs_user")
        .map((entry) => ({
          outcomeId: entry.id,
          title: entry.title,
          state: entry.state,
          completedInWindow: false,
          settledEvidenceCount: entry.recentEvidence.length,
          latestSummary: entry.needsUser?.summary ?? entry.aim,
          latestOccurredAt: entry.updatedAt,
        }));
      return {
        agentId: input.agentId,
        period: input.period,
        timezone,
        windowStart: now,
        windowEnd: now,
        windowLabel: input.referenceDate ?? now.slice(0, 10),
        generatedAt: now,
        readOnly: true,
        counts: {
          outcomesActive: entries.filter((entry) => entry.state === "active" || entry.state === "needs_user").length,
          outcomesNeedsUser: needsUser.length,
          outcomesCompletedInWindow: completed.length,
          evidenceSettledInWindow: 0,
          routineRunsSucceeded: 0,
          routineRunsFailed: 0,
          routineRunsInterrupted: 0,
          routineRunsCancelled: 0,
        },
        completedOutcomes: completed,
        progressedOutcomes: [],
        needsUserOutcomes: needsUser,
        routineActivity: [],
      };
    },
  };
}
