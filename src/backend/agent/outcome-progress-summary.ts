import {
  AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT,
  AGENT_OUTCOME_SUMMARY_ITEM_LIMIT,
  AGENT_OUTCOME_SUMMARY_ROUTINE_LIMIT,
  type AgentOutcome,
  type AgentOutcomeProgressSummary,
  type AgentOutcomeSummaryInput,
  type AgentOutcomeSummaryOutcomeItem,
  type AgentOutcomeSummaryPeriod,
  type AgentOutcomeSummaryRoutineItem,
  type AgentOutcomeSummaryRoutineStatus,
} from "@openbot/contracts/ipc";
import type { DynamicRecord } from "@openbot/contracts/runtime-values";
import { sourceText } from "@openbot/i18n/source";
import { redactText } from "@openbot/logging";
import { databaseRows, optionalStringColumn, requiredStringColumn } from "../database/database-rows";
import type { OpenBotDatabase } from "../openbot-database";
import { AgentOutcomeError } from "./agent-outcome-store";
import type { AgentOutcomes } from "./agent-outcomes";

interface CivilDate {
  year: number;
  month: number;
  day: number;
}

export interface SummaryWindow {
  period: AgentOutcomeSummaryPeriod;
  timezone: string;
  windowStart: string;
  windowEnd: string;
  windowLabel: string;
}

const YMD_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u;

const PART_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function dateTimeFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = PART_FORMATTERS.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    if (PART_FORMATTERS.size >= 64) PART_FORMATTERS.clear();
    PART_FORMATTERS.set(timeZone, formatter);
  }
  return formatter;
}

function isValidTimezone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function resolveSummaryTimezone(requested: string | undefined, fallback: () => string): string {
  if (requested !== undefined) {
    const trimmed = requested.trim();
    if (!trimmed || trimmed.length > 128 || !isValidTimezone(trimmed)) {
      throw new AgentOutcomeError({ code: "invalid", message: sourceText("error.backend.outcomeInvalid") });
    }
    return trimmed;
  }
  const fallbackZone = fallback().trim();
  if (fallbackZone && isValidTimezone(fallbackZone)) return fallbackZone;
  return "UTC";
}

function civilPartsAtInstant(
  instantMs: number,
  timeZone: string,
): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const parts = dateTimeFormatter(timeZone).formatToParts(new Date(instantMs));
  const numberOf = (type: Intl.DateTimeFormatPartTypes): number => {
    const raw = parts.find((part) => part.type === type)?.value ?? "0";
    return Number.parseInt(raw, 10);
  };
  const rawHour = numberOf("hour");
  return {
    year: numberOf("year"),
    month: numberOf("month"),
    day: numberOf("day"),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: numberOf("minute"),
    second: numberOf("second"),
  };
}

function zonedMidnightUtcMs(civil: CivilDate, timeZone: string): number {
  const targetAsUtc = Date.UTC(civil.year, civil.month - 1, civil.day, 0, 0, 0, 0);
  let guess = targetAsUtc;
  for (let pass = 0; pass < 4; pass += 1) {
    const actual = civilPartsAtInstant(guess, timeZone);
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      actual.second,
      0,
    );
    const delta = targetAsUtc - actualAsUtc;
    if (delta === 0) break;
    guess += delta;
  }
  return guess;
}

function addCivilDays(civil: CivilDate, days: number): CivilDate {
  const date = new Date(Date.UTC(civil.year, civil.month - 1, civil.day + days));
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

function formatYmd(civil: CivilDate): string {
  return `${String(civil.year).padStart(4, "0")}-${String(civil.month).padStart(2, "0")}-${String(civil.day).padStart(2, "0")}`;
}

function formatYm(civil: CivilDate): string {
  return `${String(civil.year).padStart(4, "0")}-${String(civil.month).padStart(2, "0")}`;
}

function parseReferenceCivilDate(reference: Date | string | undefined, timeZone: string): CivilDate {
  if (reference instanceof Date) {
    if (Number.isNaN(reference.getTime())) {
      throw new AgentOutcomeError({ code: "invalid", message: sourceText("error.backend.outcomeInvalid") });
    }
    const parts = civilPartsAtInstant(reference.getTime(), timeZone);
    return { year: parts.year, month: parts.month, day: parts.day };
  }
  if (typeof reference === "string") {
    const trimmed = reference.trim();
    const ymdMatch = YMD_PATTERN.exec(trimmed);
    if (ymdMatch) {
      const year = Number.parseInt(ymdMatch[1] ?? "0", 10);
      const month = Number.parseInt(ymdMatch[2] ?? "0", 10);
      const day = Number.parseInt(ymdMatch[3] ?? "0", 10);
      const check = new Date(Date.UTC(year, month - 1, day));
      if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) {
        throw new AgentOutcomeError({ code: "invalid", message: sourceText("error.backend.outcomeInvalid") });
      }
      return { year, month, day };
    }
    const parsedMs = Date.parse(trimmed);
    if (Number.isNaN(parsedMs)) {
      throw new AgentOutcomeError({ code: "invalid", message: sourceText("error.backend.outcomeInvalid") });
    }
    const parts = civilPartsAtInstant(parsedMs, timeZone);
    return { year: parts.year, month: parts.month, day: parts.day };
  }
  const nowParts = civilPartsAtInstant(Date.now(), timeZone);
  return { year: nowParts.year, month: nowParts.month, day: nowParts.day };
}

export function computeSummaryWindow(
  period: AgentOutcomeSummaryPeriod,
  timeZone: string,
  reference?: Date | string,
): SummaryWindow {
  const civil = parseReferenceCivilDate(reference, timeZone);
  if (period === "daily") {
    const next = addCivilDays(civil, 1);
    return {
      period,
      timezone: timeZone,
      windowStart: new Date(zonedMidnightUtcMs(civil, timeZone)).toISOString(),
      windowEnd: new Date(zonedMidnightUtcMs(next, timeZone)).toISOString(),
      windowLabel: formatYmd(civil),
    };
  }
  if (period === "weekly") {
    const utcDay = new Date(Date.UTC(civil.year, civil.month - 1, civil.day)).getUTCDay();
    const isoWeekday = ((utcDay + 6) % 7) + 1;
    const monday = addCivilDays(civil, -(isoWeekday - 1));
    const sunday = addCivilDays(monday, 6);
    const nextMonday = addCivilDays(monday, 7);
    return {
      period,
      timezone: timeZone,
      windowStart: new Date(zonedMidnightUtcMs(monday, timeZone)).toISOString(),
      windowEnd: new Date(zonedMidnightUtcMs(nextMonday, timeZone)).toISOString(),
      windowLabel: `${formatYmd(monday)}..${formatYmd(sunday)}`,
    };
  }
  const monthStart: CivilDate = { year: civil.year, month: civil.month, day: 1 };
  const nextMonthStart: CivilDate =
    civil.month === 12
      ? { year: civil.year + 1, month: 1, day: 1 }
      : { year: civil.year, month: civil.month + 1, day: 1 };
  return {
    period,
    timezone: timeZone,
    windowStart: new Date(zonedMidnightUtcMs(monthStart, timeZone)).toISOString(),
    windowEnd: new Date(zonedMidnightUtcMs(nextMonthStart, timeZone)).toISOString(),
    windowLabel: formatYm(monthStart),
  };
}

function sanitizeSummaryText(text: string, limit: number): string {
  const cleaned = redactText(text).replace(/\s+/gu, " ").trim();
  if (cleaned.length <= limit) return cleaned;
  return `${cleaned.slice(0, limit - 1)}…`;
}

function toOutcomeSummaryItem(
  outcome: AgentOutcome,
  windowStart: string,
  windowEnd: string,
): AgentOutcomeSummaryOutcomeItem {
  const evidenceInWindow = outcome.recentEvidence
    .filter((entry) => entry.occurredAt >= windowStart && entry.occurredAt < windowEnd)
    .sort(
      (left, right) => right.occurredAt.localeCompare(left.occurredAt) || left.eventId.localeCompare(right.eventId),
    );
  const latest = evidenceInWindow[0] ?? null;
  const fallbackSummary = outcome.needsUser?.summary ?? outcome.recentEvidence[0]?.summary ?? outcome.aim;
  return {
    outcomeId: outcome.id,
    title: sanitizeSummaryText(outcome.title, 120),
    state: outcome.state,
    completedInWindow:
      outcome.completedAt !== null && outcome.completedAt >= windowStart && outcome.completedAt < windowEnd,
    settledEvidenceCount: evidenceInWindow.length,
    latestSummary: latest
      ? sanitizeSummaryText(latest.summary, AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT)
      : fallbackSummary
        ? sanitizeSummaryText(fallbackSummary, AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT)
        : null,
    latestOccurredAt: latest?.occurredAt ?? outcome.completedAt ?? outcome.updatedAt,
  };
}

function asSettledRoutineStatus(value: string): AgentOutcomeSummaryRoutineStatus | null {
  if (value === "succeeded" || value === "failed" || value === "interrupted" || value === "cancelled") return value;
  return null;
}

interface SettledRoutineAccumulator {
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

function summarizeRoutineRuns(rows: readonly DynamicRecord[]): {
  totals: {
    succeeded: number;
    failed: number;
    interrupted: number;
    cancelled: number;
  };
  items: AgentOutcomeSummaryRoutineItem[];
} {
  const totals = { succeeded: 0, failed: 0, interrupted: 0, cancelled: 0 };
  const grouped = new Map<string, SettledRoutineAccumulator>();
  for (const row of rows) {
    const routineId = requiredStringColumn(row, "routine_id");
    const routineName = sanitizeSummaryText(requiredStringColumn(row, "routine_name"), 120);
    const status = asSettledRoutineStatus(requiredStringColumn(row, "status"));
    if (!status) continue;
    const occurredAt = requiredStringColumn(row, "updated_at");
    const rawError = optionalStringColumn(row, "error");
    const error = rawError ? sanitizeSummaryText(rawError, AGENT_OUTCOME_EVIDENCE_SUMMARY_LIMIT) : null;
    if (status === "succeeded") totals.succeeded += 1;
    else if (status === "failed") totals.failed += 1;
    else if (status === "interrupted") totals.interrupted += 1;
    else totals.cancelled += 1;

    const existing = grouped.get(routineId);
    if (!existing) {
      grouped.set(routineId, {
        routineId,
        routineName: routineName || routineId,
        succeededCount: status === "succeeded" ? 1 : 0,
        failedCount: status === "failed" ? 1 : 0,
        interruptedCount: status === "interrupted" ? 1 : 0,
        cancelledCount: status === "cancelled" ? 1 : 0,
        latestStatus: status,
        latestOccurredAt: occurredAt,
        latestError: error,
      });
      continue;
    }
    if (status === "succeeded") existing.succeededCount += 1;
    else if (status === "failed") existing.failedCount += 1;
    else if (status === "interrupted") existing.interruptedCount += 1;
    else existing.cancelledCount += 1;
  }
  const items: AgentOutcomeSummaryRoutineItem[] = [...grouped.values()]
    .sort((left, right) => right.latestOccurredAt.localeCompare(left.latestOccurredAt))
    .slice(0, AGENT_OUTCOME_SUMMARY_ROUTINE_LIMIT);
  return { totals, items };
}

export function buildOutcomeProgressSummary(
  deps: {
    outcomes: AgentOutcomes;
    database: OpenBotDatabase;
    defaultTimezone: () => string;
    now?: () => Date;
  },
  input: AgentOutcomeSummaryInput,
): AgentOutcomeProgressSummary {
  const timezone = resolveSummaryTimezone(input.timezone, deps.defaultTimezone);
  const now = (deps.now ?? (() => new Date()))();
  const window = computeSummaryWindow(input.period, timezone, input.referenceDate ?? now);
  const snapshot = deps.outcomes.list(input.agentId, false);
  const items = snapshot.outcomes.map((outcome) => toOutcomeSummaryItem(outcome, window.windowStart, window.windowEnd));

  const completedOutcomes = items
    .filter((item) => item.completedInWindow)
    .sort((left, right) => (right.latestOccurredAt ?? "").localeCompare(left.latestOccurredAt ?? ""))
    .slice(0, AGENT_OUTCOME_SUMMARY_ITEM_LIMIT);
  const completedIds = new Set(completedOutcomes.map((item) => item.outcomeId));

  const progressedOutcomes = items
    .filter((item) => !completedIds.has(item.outcomeId) && item.settledEvidenceCount > 0)
    .sort((left, right) => (right.latestOccurredAt ?? "").localeCompare(left.latestOccurredAt ?? ""))
    .slice(0, AGENT_OUTCOME_SUMMARY_ITEM_LIMIT);

  const needsUserOutcomes = items
    .filter((item) => item.state === "needs_user")
    .sort((left, right) => (right.latestOccurredAt ?? "").localeCompare(left.latestOccurredAt ?? ""))
    .slice(0, AGENT_OUTCOME_SUMMARY_ITEM_LIMIT);

  const routineRows = databaseRows(
    deps.database.connection
      .prepare(
        `SELECT run_id, routine_id, routine_name, status, error, updated_at
         FROM projection_routine_runs
         WHERE agent_id = ?
           AND status IN ('succeeded', 'failed', 'interrupted', 'cancelled')
           AND updated_at >= ?
           AND updated_at < ?
         ORDER BY updated_at DESC, run_id ASC`,
      )
      .all(input.agentId, window.windowStart, window.windowEnd),
  );
  const routines = summarizeRoutineRuns(routineRows);

  const evidenceSettledInWindow = items.reduce((sum, item) => sum + item.settledEvidenceCount, 0);
  const outcomesActive = snapshot.outcomes.filter(
    (outcome) => outcome.state === "active" || outcome.state === "needs_user",
  ).length;
  const outcomesNeedsUser = snapshot.outcomes.filter((outcome) => outcome.state === "needs_user").length;

  return {
    agentId: input.agentId,
    period: window.period,
    timezone: window.timezone,
    windowStart: window.windowStart,
    windowEnd: window.windowEnd,
    windowLabel: window.windowLabel,
    generatedAt: now.toISOString(),
    readOnly: true,
    counts: {
      outcomesActive,
      outcomesNeedsUser,
      outcomesCompletedInWindow: completedOutcomes.length,
      evidenceSettledInWindow,
      routineRunsSucceeded: routines.totals.succeeded,
      routineRunsFailed: routines.totals.failed,
      routineRunsInterrupted: routines.totals.interrupted,
      routineRunsCancelled: routines.totals.cancelled,
    },
    completedOutcomes,
    progressedOutcomes,
    needsUserOutcomes,
    routineActivity: routines.items,
  };
}
