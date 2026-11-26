import { isBoolean, isDynamicRecord, isNumber, isOneOf, isString } from "./runtime-values";

export const AGENT_OUTCOME_ACTIVE_LIMIT = 12;
export const AGENT_OUTCOME_EVIDENCE_LIMIT = 20;
export const AGENT_OUTCOME_LINK_LIMIT = 24;
export const AGENT_OUTCOME_SUGGESTION_LIMIT = 8;
export const AGENT_OUTCOME_TITLE_LIMIT = 120;
export const AGENT_OUTCOME_AIM_LIMIT = 600;
export const AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT = 300;
export const AGENT_OUTCOME_PROJECT_LIMIT = 32;
export const AGENT_OUTCOME_SUMMARY_ITEM_LIMIT = 24;
export const AGENT_OUTCOME_SUMMARY_ROUTINE_LIMIT = 24;

export const AGENT_OUTCOME_SUMMARY_PERIODS = ["daily", "weekly", "monthly"] as const;
export type AgentOutcomeSummaryPeriod = (typeof AGENT_OUTCOME_SUMMARY_PERIODS)[number];

export const AGENT_OUTCOME_SUMMARY_SETTLED_ROUTINE_STATUSES = [
  "succeeded",
  "failed",
  "interrupted",
  "cancelled",
] as const;
export type AgentOutcomeSummaryRoutineStatus = (typeof AGENT_OUTCOME_SUMMARY_SETTLED_ROUTINE_STATUSES)[number];

export const AGENT_OUTCOME_STORED_STATES = ["active", "paused", "completed", "archived"] as const;
export type AgentOutcomeStoredState = (typeof AGENT_OUTCOME_STORED_STATES)[number];

export const AGENT_OUTCOME_STATES = ["active", "needs_user", "paused", "completed", "archived"] as const;
export type AgentOutcomeState = (typeof AGENT_OUTCOME_STATES)[number];

export const AGENT_OUTCOME_SOURCE_KINDS = ["manual", "suggested_work", "dream"] as const;
export type AgentOutcomeSourceKind = (typeof AGENT_OUTCOME_SOURCE_KINDS)[number];

export const AGENT_OUTCOME_SUGGESTION_SOURCES = ["suggested_work", "dream"] as const;
export type AgentOutcomeSuggestionSource = (typeof AGENT_OUTCOME_SUGGESTION_SOURCES)[number];

export const AGENT_OUTCOME_EVIDENCE_SOURCES = ["task", "routine", "message", "wait"] as const;
export type AgentOutcomeEvidenceSource = (typeof AGENT_OUTCOME_EVIDENCE_SOURCES)[number];

export const AGENT_OUTCOME_EVIDENCE_STATUSES = ["completed", "failed", "interrupted", "delivered"] as const;
export type AgentOutcomeEvidenceStatus = (typeof AGENT_OUTCOME_EVIDENCE_STATUSES)[number];

export const AGENT_OUTCOME_NEEDS_USER_KINDS = ["approval", "prompt", "browser", "wait"] as const;
export type AgentOutcomeNeedsUserKind = (typeof AGENT_OUTCOME_NEEDS_USER_KINDS)[number];

export interface AgentOutcomeEvidence {
  eventId: string;
  sourceType: AgentOutcomeEvidenceSource;
  sourceId: string;
  status: AgentOutcomeEvidenceStatus;
  summary: string;
  occurredAt: string;
}

export interface AgentOutcomeNeedsUser {
  kind: AgentOutcomeNeedsUserKind;
  requestId: string | null;
  waitId: string | null;
  taskId: string | null;
  routineId: string | null;
  summary: string;
  draftText: string;
}

export interface AgentOutcome {
  id: string;
  agentId: string;
  title: string;
  aim: string;
  projectId: string | null;
  state: AgentOutcomeState;
  revision: number;
  linkedTaskIds: string[];
  linkedRoutineIds: string[];
  recentEvidence: AgentOutcomeEvidence[];
  needsUser: AgentOutcomeNeedsUser | null;
  sourceKind: AgentOutcomeSourceKind;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface AgentOutcomeSuggestion {
  suggestionId: string;
  title: string;
  aim: string;
  projectId: string | null;
  linkedTaskIds: string[];
  linkedRoutineIds: string[];
  sourceKind: AgentOutcomeSuggestionSource;
  reason: string;
}

export interface AgentOutcomeProject {
  id: string;
  name: string;
}

export interface AgentOutcomesState {
  agentId: string;
  limit: number;
  writable: boolean;
  projects: AgentOutcomeProject[];
  outcomes: AgentOutcome[];
  suggestions: AgentOutcomeSuggestion[];
}

export interface CreateAgentOutcomeInput {
  agentId: string;
  title: string;
  aim: string;
  projectId?: string | null;
  linkedTaskIds?: string[];
  linkedRoutineIds?: string[];
  sourceKind?: AgentOutcomeSourceKind;
}

export interface UpdateAgentOutcomeInput {
  agentId: string;
  outcomeId: string;
  expectedRevision: number;
  title?: string;
  aim?: string;
  projectId?: string | null;
  state?: AgentOutcomeStoredState;
  linkedTaskIds?: string[];
  linkedRoutineIds?: string[];
}

export interface DeleteAgentOutcomeInput {
  agentId: string;
  outcomeId: string;
  expectedRevision: number;
}

export interface AgentOutcomeSummaryInput {
  agentId: string;
  period: AgentOutcomeSummaryPeriod;
  referenceDate?: string;
  timezone?: string;
}

export interface AgentOutcomeSummaryOutcomeItem {
  outcomeId: string;
  title: string;
  state: AgentOutcomeState;
  completedInWindow: boolean;
  settledEvidenceCount: number;
  latestSummary: string | null;
  latestOccurredAt: string | null;
}

export interface AgentOutcomeSummaryRoutineItem {
  routineId: string;
  routineName: string;
  succeededCount: number;
  failedCount: number;
  interruptedCount: number;
  cancelledCount: number;
  latestStatus: AgentOutcomeSummaryRoutineStatus;
  latestOccurredAt: string;
  latestError: string | null;
}

export interface AgentOutcomeProgressSummaryCounts {
  outcomesActive: number;
  outcomesNeedsUser: number;
  outcomesCompletedInWindow: number;
  evidenceSettledInWindow: number;
  routineRunsSucceeded: number;
  routineRunsFailed: number;
  routineRunsInterrupted: number;
  routineRunsCancelled: number;
}

export interface AgentOutcomeProgressSummary {
  agentId: string;
  period: AgentOutcomeSummaryPeriod;
  timezone: string;
  windowStart: string;
  windowEnd: string;
  windowLabel: string;
  generatedAt: string;
  readOnly: true;
  counts: AgentOutcomeProgressSummaryCounts;
  completedOutcomes: AgentOutcomeSummaryOutcomeItem[];
  progressedOutcomes: AgentOutcomeSummaryOutcomeItem[];
  needsUserOutcomes: AgentOutcomeSummaryOutcomeItem[];
  routineActivity: AgentOutcomeSummaryRoutineItem[];
}

function isShortId(value: unknown): value is string {
  return isString(value) && value.length > 0 && value.length <= 128;
}

function isNullableShortId(value: unknown): value is string | null {
  return value === null || isShortId(value);
}

function isIdList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= AGENT_OUTCOME_LINK_LIMIT && value.every(isShortId);
}

export function isAgentOutcomeEvidence(value: unknown): value is AgentOutcomeEvidence {
  return (
    isDynamicRecord(value) &&
    isShortId(value.eventId) &&
    isOneOf(AGENT_OUTCOME_EVIDENCE_SOURCES, value.sourceType) &&
    isShortId(value.sourceId) &&
    isOneOf(AGENT_OUTCOME_EVIDENCE_STATUSES, value.status) &&
    isString(value.summary) &&
    value.summary.length <= AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT &&
    isString(value.occurredAt) &&
    value.occurredAt.length > 0 &&
    value.occurredAt.length <= 64
  );
}

export function isAgentOutcomeNeedsUser(value: unknown): value is AgentOutcomeNeedsUser {
  return (
    isDynamicRecord(value) &&
    isOneOf(AGENT_OUTCOME_NEEDS_USER_KINDS, value.kind) &&
    isNullableShortId(value.requestId) &&
    isNullableShortId(value.waitId) &&
    isNullableShortId(value.taskId) &&
    isNullableShortId(value.routineId) &&
    isString(value.summary) &&
    value.summary.length <= AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT &&
    isString(value.draftText) &&
    value.draftText.length <= AGENT_OUTCOME_AIM_LIMIT
  );
}

export function isAgentOutcome(value: unknown): value is AgentOutcome {
  return (
    isDynamicRecord(value) &&
    isShortId(value.id) &&
    isShortId(value.agentId) &&
    isString(value.title) &&
    value.title.length > 0 &&
    value.title.length <= AGENT_OUTCOME_TITLE_LIMIT &&
    isString(value.aim) &&
    value.aim.length > 0 &&
    value.aim.length <= AGENT_OUTCOME_AIM_LIMIT &&
    isNullableShortId(value.projectId) &&
    isOneOf(AGENT_OUTCOME_STATES, value.state) &&
    isNumber(value.revision) &&
    Number.isSafeInteger(value.revision) &&
    value.revision >= 1 &&
    isIdList(value.linkedTaskIds) &&
    isIdList(value.linkedRoutineIds) &&
    Array.isArray(value.recentEvidence) &&
    value.recentEvidence.length <= AGENT_OUTCOME_EVIDENCE_LIMIT &&
    value.recentEvidence.every(isAgentOutcomeEvidence) &&
    (value.needsUser === null || isAgentOutcomeNeedsUser(value.needsUser)) &&
    isOneOf(AGENT_OUTCOME_SOURCE_KINDS, value.sourceKind) &&
    isString(value.createdAt) &&
    value.createdAt.length > 0 &&
    value.createdAt.length <= 64 &&
    isString(value.updatedAt) &&
    value.updatedAt.length > 0 &&
    value.updatedAt.length <= 64 &&
    (value.completedAt === null || (isString(value.completedAt) && value.completedAt.length <= 64))
  );
}

export function isAgentOutcomeSuggestion(value: unknown): value is AgentOutcomeSuggestion {
  return (
    isDynamicRecord(value) &&
    isShortId(value.suggestionId) &&
    isString(value.title) &&
    value.title.length > 0 &&
    value.title.length <= AGENT_OUTCOME_TITLE_LIMIT &&
    isString(value.aim) &&
    value.aim.length > 0 &&
    value.aim.length <= AGENT_OUTCOME_AIM_LIMIT &&
    isNullableShortId(value.projectId) &&
    isIdList(value.linkedTaskIds) &&
    isIdList(value.linkedRoutineIds) &&
    isOneOf(AGENT_OUTCOME_SUGGESTION_SOURCES, value.sourceKind) &&
    isString(value.reason) &&
    value.reason.length <= AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT
  );
}

export function isAgentOutcomeProject(value: unknown): value is AgentOutcomeProject {
  return isDynamicRecord(value) && isShortId(value.id) && isString(value.name) && value.name.length <= 4_096;
}

export function isAgentOutcomesState(value: unknown): value is AgentOutcomesState {
  return (
    isDynamicRecord(value) &&
    isShortId(value.agentId) &&
    isNumber(value.limit) &&
    Number.isSafeInteger(value.limit) &&
    value.limit >= 1 &&
    isBoolean(value.writable) &&
    Array.isArray(value.projects) &&
    value.projects.length <= AGENT_OUTCOME_PROJECT_LIMIT &&
    value.projects.every(isAgentOutcomeProject) &&
    Array.isArray(value.outcomes) &&
    value.outcomes.length <= 128 &&
    value.outcomes.every(isAgentOutcome) &&
    Array.isArray(value.suggestions) &&
    value.suggestions.length <= AGENT_OUTCOME_SUGGESTION_LIMIT &&
    value.suggestions.every(isAgentOutcomeSuggestion)
  );
}

function isNonNegativeInt(value: unknown): value is number {
  return isNumber(value) && Number.isSafeInteger(value) && value >= 0;
}

export function isAgentOutcomeSummaryPeriod(value: unknown): value is AgentOutcomeSummaryPeriod {
  return isOneOf(AGENT_OUTCOME_SUMMARY_PERIODS, value);
}

export function isAgentOutcomeSummaryOutcomeItem(value: unknown): value is AgentOutcomeSummaryOutcomeItem {
  return (
    isDynamicRecord(value) &&
    isShortId(value.outcomeId) &&
    isString(value.title) &&
    value.title.length > 0 &&
    value.title.length <= AGENT_OUTCOME_TITLE_LIMIT &&
    isOneOf(AGENT_OUTCOME_STATES, value.state) &&
    isBoolean(value.completedInWindow) &&
    isNonNegativeInt(value.settledEvidenceCount) &&
    (value.latestSummary === null ||
      (isString(value.latestSummary) && value.latestSummary.length <= AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT)) &&
    (value.latestOccurredAt === null ||
      (isString(value.latestOccurredAt) && value.latestOccurredAt.length > 0 && value.latestOccurredAt.length <= 64))
  );
}

export function isAgentOutcomeSummaryRoutineItem(value: unknown): value is AgentOutcomeSummaryRoutineItem {
  return (
    isDynamicRecord(value) &&
    isShortId(value.routineId) &&
    isString(value.routineName) &&
    value.routineName.length > 0 &&
    value.routineName.length <= AGENT_OUTCOME_TITLE_LIMIT &&
    isNonNegativeInt(value.succeededCount) &&
    isNonNegativeInt(value.failedCount) &&
    isNonNegativeInt(value.interruptedCount) &&
    isNonNegativeInt(value.cancelledCount) &&
    isOneOf(AGENT_OUTCOME_SUMMARY_SETTLED_ROUTINE_STATUSES, value.latestStatus) &&
    isString(value.latestOccurredAt) &&
    value.latestOccurredAt.length > 0 &&
    value.latestOccurredAt.length <= 64 &&
    (value.latestError === null ||
      (isString(value.latestError) && value.latestError.length <= AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT))
  );
}

function isSummaryCounts(value: unknown): value is AgentOutcomeProgressSummaryCounts {
  return (
    isDynamicRecord(value) &&
    isNonNegativeInt(value.outcomesActive) &&
    isNonNegativeInt(value.outcomesNeedsUser) &&
    isNonNegativeInt(value.outcomesCompletedInWindow) &&
    isNonNegativeInt(value.evidenceSettledInWindow) &&
    isNonNegativeInt(value.routineRunsSucceeded) &&
    isNonNegativeInt(value.routineRunsFailed) &&
    isNonNegativeInt(value.routineRunsInterrupted) &&
    isNonNegativeInt(value.routineRunsCancelled)
  );
}

export function isAgentOutcomeProgressSummary(value: unknown): value is AgentOutcomeProgressSummary {
  return (
    isDynamicRecord(value) &&
    isShortId(value.agentId) &&
    isAgentOutcomeSummaryPeriod(value.period) &&
    isString(value.timezone) &&
    value.timezone.length > 0 &&
    value.timezone.length <= 128 &&
    isString(value.windowStart) &&
    value.windowStart.length > 0 &&
    value.windowStart.length <= 64 &&
    isString(value.windowEnd) &&
    value.windowEnd.length > 0 &&
    value.windowEnd.length <= 64 &&
    isString(value.windowLabel) &&
    value.windowLabel.length > 0 &&
    value.windowLabel.length <= 64 &&
    isString(value.generatedAt) &&
    value.generatedAt.length > 0 &&
    value.generatedAt.length <= 64 &&
    value.readOnly === true &&
    isSummaryCounts(value.counts) &&
    Array.isArray(value.completedOutcomes) &&
    value.completedOutcomes.length <= AGENT_OUTCOME_SUMMARY_ITEM_LIMIT &&
    value.completedOutcomes.every(isAgentOutcomeSummaryOutcomeItem) &&
    Array.isArray(value.progressedOutcomes) &&
    value.progressedOutcomes.length <= AGENT_OUTCOME_SUMMARY_ITEM_LIMIT &&
    value.progressedOutcomes.every(isAgentOutcomeSummaryOutcomeItem) &&
    Array.isArray(value.needsUserOutcomes) &&
    value.needsUserOutcomes.length <= AGENT_OUTCOME_SUMMARY_ITEM_LIMIT &&
    value.needsUserOutcomes.every(isAgentOutcomeSummaryOutcomeItem) &&
    Array.isArray(value.routineActivity) &&
    value.routineActivity.length <= AGENT_OUTCOME_SUMMARY_ROUTINE_LIMIT &&
    value.routineActivity.every(isAgentOutcomeSummaryRoutineItem)
  );
}
