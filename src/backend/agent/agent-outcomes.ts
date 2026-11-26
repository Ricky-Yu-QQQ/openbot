import {
  AGENT_OUTCOME_ACTIVE_LIMIT,
  AGENT_OUTCOME_AIM_LIMIT,
  AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT,
  AGENT_OUTCOME_SUGGESTION_LIMIT,
  AGENT_OUTCOME_TITLE_LIMIT,
  type AgentEvent,
  type AgentOutcome,
  type AgentOutcomeEvidence,
  type AgentOutcomeNeedsUser,
  type AgentOutcomeProject,
  type AgentOutcomeSuggestion,
  type AgentOutcomesState,
  type AgentSummary,
  type AgentTask,
  type AgentWait,
  type CreateAgentOutcomeInput,
  type DeleteAgentOutcomeInput,
  type Routine,
  type UpdateAgentOutcomeInput,
} from "@openbot/contracts/ipc";
import { sourceText } from "@openbot/i18n/source";
import { redactText } from "@openbot/logging";
import { AgentOutcomeError, type AgentOutcomeStore, type StoredAgentOutcome } from "./agent-outcome-store";
import { scopedMemoryProjects } from "./scoped-memory-store";

export interface OutcomeAttentionApproval {
  requestId: string;
  threadId: string;
  executionThreadId: string;
  kind: string;
  command: string | null;
  reason: string | null;
}

export interface OutcomeAttentionPrompt {
  requestId: string;
  threadId: string;
  question: string | null;
}

export interface OutcomeAttentionTakeover {
  requestId: string;
  threadId: string;
  tabId: string;
  reason: string | null;
}

export interface PendingOutcomeAttention {
  approvals: readonly OutcomeAttentionApproval[];
  prompts: readonly OutcomeAttentionPrompt[];
  takeovers: readonly OutcomeAttentionTakeover[];
}

export interface AgentOutcomesHooks {
  requireKnownAgent(agentId: string): AgentSummary;
  tasks(agentId: string): readonly AgentTask[];
  taskThreadId(agentId: string, taskId: string): string | null;
  routines(agentId: string): readonly Routine[];
  routineThreadId(agentId: string, routineId: string): string | null;
  waits(agentId: string): readonly AgentWait[];
  waitTaskId(requestMessageId: string): string | null;
  pendingAttention(agentId: string): PendingOutcomeAttention;
  emit(event: AgentEvent): void;
}

function clampText(text: string, limit: number): string {
  const cleaned = redactText(text).replace(/\s+/gu, " ").trim();
  if (cleaned.length <= limit) return cleaned;
  return `${cleaned.slice(0, limit - 1)}…`;
}

function outcomeProjects(agent: AgentSummary): AgentOutcomeProject[] {
  return scopedMemoryProjects(agent);
}

export class AgentOutcomes {
  readonly #store: AgentOutcomeStore;
  readonly #hooks: AgentOutcomesHooks;

  constructor(store: AgentOutcomeStore, hooks: AgentOutcomesHooks) {
    this.#store = store;
    this.#hooks = hooks;
  }

  list(agentId: string, writable = true): AgentOutcomesState {
    const agent = this.#hooks.requireKnownAgent(agentId);
    const projects = outcomeProjects(agent);
    const stored = this.#store.list(agentId);
    const tasks = this.#hooks.tasks(agentId);
    const routines = this.#hooks.routines(agentId);
    const waits = this.#hooks.waits(agentId);
    const attention = this.#hooks.pendingAttention(agentId);
    const outcomes = stored.map((row) => this.#hydrate(agent, row, waits, attention));
    const suggestions = this.#suggestions(stored, tasks, routines);
    return {
      agentId,
      limit: AGENT_OUTCOME_ACTIVE_LIMIT,
      writable,
      projects,
      outcomes,
      suggestions,
    };
  }

  create(input: CreateAgentOutcomeInput): AgentOutcome {
    const agent = this.#hooks.requireKnownAgent(input.agentId);
    this.#assertProject(agent, input.projectId ?? null);
    const created = this.#store.create(input);
    const outcome = this.#hydrateForAgent(agent, created);
    this.#hooks.emit({ type: "outcomes-changed", agentId: agent.id });
    return outcome;
  }

  update(input: UpdateAgentOutcomeInput): AgentOutcome {
    const agent = this.#hooks.requireKnownAgent(input.agentId);
    if (input.projectId !== undefined && input.projectId !== null) {
      this.#assertProject(agent, input.projectId);
    }
    const updated = this.#store.update(input);
    const outcome = this.#hydrateForAgent(agent, updated);
    this.#hooks.emit({ type: "outcomes-changed", agentId: agent.id });
    return outcome;
  }

  delete(input: DeleteAgentOutcomeInput): void {
    const agent = this.#hooks.requireKnownAgent(input.agentId);
    this.#store.delete(input);
    this.#hooks.emit({ type: "outcomes-changed", agentId: agent.id });
  }

  recordTaskSettled(input: {
    agentId: string;
    taskId: string;
    turnId: string;
    status: "completed" | "failed" | "interrupted";
    summary: string;
    occurredAt: string;
  }): void {
    const entry: AgentOutcomeEvidence = {
      eventId: `task:${input.taskId}:${input.turnId}`,
      sourceType: "task",
      sourceId: input.taskId,
      status: input.status,
      summary: input.summary,
      occurredAt: input.occurredAt,
    };
    const changed = this.#store.recordEvidence(input.agentId, { taskId: input.taskId }, entry);
    if (changed.length > 0) this.#hooks.emit({ type: "outcomes-changed", agentId: input.agentId });
  }

  recordRoutineSettled(input: {
    agentId: string;
    routineId: string;
    runId: string;
    status: "completed" | "failed" | "cancelled";
    summary: string;
    occurredAt: string;
  }): void {
    const entry: AgentOutcomeEvidence = {
      eventId: `routine:${input.routineId}:${input.runId}`,
      sourceType: "routine",
      sourceId: input.routineId,
      status: input.status === "cancelled" ? "interrupted" : input.status,
      summary: input.summary,
      occurredAt: input.occurredAt,
    };
    const changed = this.#store.recordEvidence(input.agentId, { routineId: input.routineId }, entry);
    if (changed.length > 0) this.#hooks.emit({ type: "outcomes-changed", agentId: input.agentId });
  }

  recordDeliveredMessage(input: {
    agentId: string;
    taskId: string | null;
    routineId: string | null;
    messageId: string;
    summary: string;
    occurredAt: string;
  }): void {
    if (input.taskId === null && input.routineId === null) return;
    const entry: AgentOutcomeEvidence = {
      eventId: `message:${input.messageId}`,
      sourceType: "message",
      sourceId: input.messageId,
      status: "delivered",
      summary: input.summary,
      occurredAt: input.occurredAt,
    };
    const matcher = {
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.routineId ? { routineId: input.routineId } : {}),
    };
    const changed = this.#store.recordEvidence(input.agentId, matcher, entry);
    if (changed.length > 0) this.#hooks.emit({ type: "outcomes-changed", agentId: input.agentId });
  }

  isTaskStoppedByOutcome(agentId: string, taskId: string): boolean {
    return this.#store.hasOnlyStoppedOutcomesForTask(agentId, taskId);
  }

  activeSummaryLines(agentId: string): string[] {
    const agent = this.#hooks.requireKnownAgent(agentId);
    const waits = this.#hooks.waits(agentId);
    const attention = this.#hooks.pendingAttention(agentId);
    return this.#store
      .list(agentId)
      .filter((row) => row.state === "active")
      .slice(0, AGENT_OUTCOME_ACTIVE_LIMIT)
      .map((row) => {
        const hydrated = this.#hydrate(agent, row, waits, attention);
        return `- [${hydrated.state}] ${hydrated.title}: ${clampText(hydrated.aim, 120)}`;
      });
  }

  #assertProject(agent: AgentSummary, projectId: string | null): void {
    if (projectId === null) return;
    if (!outcomeProjects(agent).some((project) => project.id === projectId)) {
      throw new AgentOutcomeError({ code: "project", message: sourceText("error.backend.outcomeProject") });
    }
  }

  #hydrateForAgent(agent: AgentSummary, row: StoredAgentOutcome): AgentOutcome {
    return this.#hydrate(agent, row, this.#hooks.waits(agent.id), this.#hooks.pendingAttention(agent.id));
  }

  #hydrate(
    agent: AgentSummary,
    row: StoredAgentOutcome,
    waits: readonly AgentWait[],
    attention: PendingOutcomeAttention,
  ): AgentOutcome {
    const needsUser = row.state === "active" ? this.#deriveNeedsUser(agent, row, waits, attention) : null;
    return {
      ...row,
      state: needsUser ? "needs_user" : row.state,
      needsUser,
    };
  }

  #deriveNeedsUser(
    agent: AgentSummary,
    outcome: StoredAgentOutcome,
    waits: readonly AgentWait[],
    attention: PendingOutcomeAttention,
  ): AgentOutcomeNeedsUser | null {
    const linkedThreads = new Map<string, string>();
    for (const taskId of outcome.linkedTaskIds) {
      const threadId = this.#hooks.taskThreadId(agent.id, taskId);
      if (threadId) linkedThreads.set(threadId, taskId);
    }
    const routineThreads = new Map<string, string>();
    for (const routineId of outcome.linkedRoutineIds) {
      const threadId = this.#hooks.routineThreadId(agent.id, routineId);
      if (threadId) routineThreads.set(threadId, routineId);
    }
    const unlinked = outcome.linkedTaskIds.length === 0 && outcome.linkedRoutineIds.length === 0;
    const matchesThread = (threadId: string) =>
      linkedThreads.has(threadId) ||
      routineThreads.has(threadId) ||
      (unlinked && agent.threadId !== null && threadId === agent.threadId);

    const approval = attention.approvals.find(
      (candidate) => matchesThread(candidate.threadId) || matchesThread(candidate.executionThreadId),
    );
    if (approval) {
      const summary = clampText(
        approval.reason ?? approval.command ?? approval.kind,
        AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT,
      );
      return {
        kind: "approval",
        requestId: approval.requestId,
        waitId: null,
        taskId: linkedThreads.get(approval.threadId) ?? linkedThreads.get(approval.executionThreadId) ?? null,
        routineId: routineThreads.get(approval.threadId) ?? routineThreads.get(approval.executionThreadId) ?? null,
        summary,
        draftText: clampText(
          `Outcome "${outcome.title}": review pending approval (${summary}).`,
          AGENT_OUTCOME_AIM_LIMIT,
        ),
      };
    }

    const prompt = attention.prompts.find((candidate) => matchesThread(candidate.threadId));
    if (prompt) {
      const summary = clampText(prompt.question ?? outcome.title, AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT);
      return {
        kind: "prompt",
        requestId: prompt.requestId,
        waitId: null,
        taskId: linkedThreads.get(prompt.threadId) ?? null,
        routineId: routineThreads.get(prompt.threadId) ?? null,
        summary,
        draftText: clampText(`Regarding "${outcome.title}": ${summary}`, AGENT_OUTCOME_AIM_LIMIT),
      };
    }

    const takeover = attention.takeovers.find((candidate) => matchesThread(candidate.threadId));
    if (takeover) {
      const summary = clampText(takeover.reason ?? outcome.title, AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT);
      return {
        kind: "browser",
        requestId: takeover.requestId,
        waitId: null,
        taskId: linkedThreads.get(takeover.threadId) ?? null,
        routineId: routineThreads.get(takeover.threadId) ?? null,
        summary,
        draftText: clampText(
          `Outcome "${outcome.title}": browser sign-in or confirmation is ready to continue.`,
          AGENT_OUTCOME_AIM_LIMIT,
        ),
      };
    }

    for (const wait of waits) {
      const waitTaskId = this.#hooks.waitTaskId(wait.requestMessageId);
      const matchedRoutine = wait.routineId !== null && outcome.linkedRoutineIds.includes(wait.routineId);
      const matchedTask = waitTaskId !== null && outcome.linkedTaskIds.includes(waitTaskId);
      const matchedMainWait = unlinked && waitTaskId === null;
      if (!matchedRoutine && !matchedTask && !matchedMainWait) continue;
      const summary = clampText(wait.note, AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT);
      return {
        kind: "wait",
        requestId: null,
        waitId: wait.id,
        taskId: matchedTask ? waitTaskId : null,
        routineId: matchedRoutine ? wait.routineId : null,
        summary,
        draftText: clampText(`Outcome "${outcome.title}" update on wait: ${summary}`, AGENT_OUTCOME_AIM_LIMIT),
      };
    }

    return null;
  }

  #suggestions(
    stored: readonly StoredAgentOutcome[],
    tasks: readonly AgentTask[],
    routines: readonly Routine[],
  ): AgentOutcomeSuggestion[] {
    const linkedTasks = new Set<string>();
    const linkedRoutines = new Set<string>();
    for (const outcome of stored) {
      if (outcome.state === "archived") continue;
      for (const taskId of outcome.linkedTaskIds) linkedTasks.add(taskId);
      for (const routineId of outcome.linkedRoutineIds) linkedRoutines.add(routineId);
    }

    const suggestions: AgentOutcomeSuggestion[] = [];
    for (const routine of routines) {
      if (suggestions.length >= AGENT_OUTCOME_SUGGESTION_LIMIT) break;
      if (!routine.active || linkedRoutines.has(routine.id)) continue;
      const routineTask = tasks.find((task) => task.routineId === routine.id);
      const title = clampText(routine.name, AGENT_OUTCOME_TITLE_LIMIT);
      const aim = clampText(routine.instruction || routine.name, AGENT_OUTCOME_AIM_LIMIT);
      suggestions.push({
        suggestionId: `routine:${routine.id}`,
        title,
        aim,
        projectId: null,
        linkedTaskIds: routineTask ? [routineTask.id] : [],
        linkedRoutineIds: [routine.id],
        sourceKind: "suggested_work",
        reason: clampText(routine.name, AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT),
      });
    }

    for (const task of tasks) {
      if (suggestions.length >= AGENT_OUTCOME_SUGGESTION_LIMIT) break;
      if (task.state === "closed" || task.routineId !== null || linkedTasks.has(task.id)) continue;
      const title = clampText(task.title, AGENT_OUTCOME_TITLE_LIMIT);
      const aim = clampText(task.progress || task.title, AGENT_OUTCOME_AIM_LIMIT);
      suggestions.push({
        suggestionId: `task:${task.id}`,
        title,
        aim,
        projectId: null,
        linkedTaskIds: [task.id],
        linkedRoutineIds: [],
        sourceKind: "suggested_work",
        reason: clampText(task.title, AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT),
      });
    }

    return suggestions;
  }
}
