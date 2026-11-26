import {
  AGENT_OUTCOME_AIM_LIMIT,
  AGENT_OUTCOME_SUMMARY_PERIODS,
  AGENT_OUTCOME_TITLE_LIMIT,
  type AgentOutcome,
  type AgentOutcomeEvidenceSource,
  type AgentOutcomeEvidenceStatus,
  type AgentOutcomeProgressSummary,
  type AgentOutcomeState,
  type AgentOutcomeSuggestion,
  type AgentOutcomeSummaryPeriod,
  type AgentOutcomesState,
} from "@openbot/contracts/ipc";
import type { AppTextKey } from "@openbot/i18n";
import {
  Button,
  Input,
  Plus,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Text,
  Textarea,
} from "@openbot/ui";
import { SettingsPanelContent, SettingsPanelHeader } from "@openbot/ui/components/SettingsPanel";
import { useText } from "@openbot/ui/text";
import { createEffect, createSignal, For, Show, untrack } from "solid-js";
import type { OutcomesPort } from "./outcomes-port";

const STATE_LABEL: Record<AgentOutcomeState, AppTextKey> = {
  active: "agentSettings.outcomes.state.active",
  needs_user: "agentSettings.outcomes.state.needs_user",
  paused: "agentSettings.outcomes.state.paused",
  completed: "agentSettings.outcomes.state.completed",
  archived: "agentSettings.outcomes.state.archived",
};

const EVIDENCE_SOURCE_LABEL: Record<AgentOutcomeEvidenceSource, AppTextKey> = {
  task: "agentSettings.outcomes.evidenceSource.task",
  routine: "agentSettings.outcomes.evidenceSource.routine",
  message: "agentSettings.outcomes.evidenceSource.message",
  wait: "agentSettings.outcomes.evidenceSource.wait",
};

const EVIDENCE_STATUS_LABEL: Record<AgentOutcomeEvidenceStatus, AppTextKey> = {
  completed: "agentSettings.outcomes.evidenceStatus.completed",
  failed: "agentSettings.outcomes.evidenceStatus.failed",
  interrupted: "agentSettings.outcomes.evidenceStatus.interrupted",
  delivered: "agentSettings.outcomes.evidenceStatus.delivered",
};

const SUMMARY_PERIOD_LABEL: Record<AgentOutcomeSummaryPeriod, AppTextKey> = {
  daily: "agentSettings.outcomes.summaryPeriod.daily",
  weekly: "agentSettings.outcomes.summaryPeriod.weekly",
  monthly: "agentSettings.outcomes.summaryPeriod.monthly",
};

interface AgentOutcomesSettingsProps {
  port: OutcomesPort;
  open: boolean;
  onBack: () => void;
  onClose: () => void;
  onCountChange: (count: number) => void;
  onOpenNeedsUser?: ((outcome: AgentOutcome) => void) | undefined;
}

export function AgentOutcomesSettings(props: AgentOutcomesSettingsProps) {
  const { t, errorMessage } = useText();
  const [state, setState] = createSignal<AgentOutcomesState | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [busyId, setBusyId] = createSignal<string | null>(null);
  const [creating, setCreating] = createSignal(false);
  const [title, setTitle] = createSignal("");
  const [aim, setAim] = createSignal("");
  const [projectId, setProjectId] = createSignal<string>("");
  const [period, setPeriod] = createSignal<AgentOutcomeSummaryPeriod>("daily");
  const [summary, setSummary] = createSignal<AgentOutcomeProgressSummary | null>(null);

  function projectLabel(id: string): string {
    if (id === "") return t("agentSettings.outcomes.projectNone");
    return state()?.projects.find((project) => project.id === id)?.name ?? id;
  }

  function localSummaryTimezone(): string | undefined {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
    } catch {
      return undefined;
    }
  }

  function activeCount(snapshot: AgentOutcomesState | null): number {
    if (!snapshot) return 0;
    return snapshot.outcomes.filter((outcome) => outcome.state === "active" || outcome.state === "needs_user").length;
  }

  async function loadSummary(nextPeriod: AgentOutcomeSummaryPeriod): Promise<void> {
    try {
      const timezone = localSummaryTimezone();
      const nextSummary = await props.port.summarize({
        period: nextPeriod,
        ...(timezone ? { timezone } : {}),
      });
      setSummary(nextSummary);
    } catch {
      setSummary(null);
    }
  }

  async function load(showSpinner = true): Promise<void> {
    if (showSpinner) setLoading(true);
    setError(null);
    try {
      const [next] = await Promise.all([props.port.read(), loadSummary(untrack(period))]);
      setState(next);
      props.onCountChange(activeCount(next));
    } catch (caught) {
      setError(errorMessage(caught, t("agentSettings.outcomes.loadFailed")));
    } finally {
      if (showSpinner) setLoading(false);
    }
  }

  createEffect(
    () => [props.open, props.port] as const,
    ([open]) => {
      if (!open) return;
      void untrack(() => load(true));
      return props.port.subscribe(() => void load(false));
    },
  );

  createEffect(
    () => [props.open, props.port, period()] as const,
    ([open, , nextPeriod]) => {
      if (!open) return;
      void loadSummary(nextPeriod);
    },
  );

  async function createFromForm(): Promise<void> {
    if (!title().trim() || !aim().trim()) return;
    setBusyId("create");
    setError(null);
    try {
      await props.port.create({
        title: title().trim(),
        aim: aim().trim(),
        projectId: projectId() || null,
        sourceKind: "manual",
      });
      setTitle("");
      setAim("");
      setProjectId("");
      setCreating(false);
      await load(false);
    } catch (caught) {
      setError(errorMessage(caught, t("agentSettings.outcomes.saveFailed")));
    } finally {
      setBusyId(null);
    }
  }

  async function acceptSuggestion(suggestion: AgentOutcomeSuggestion): Promise<void> {
    setBusyId(suggestion.suggestionId);
    setError(null);
    try {
      await props.port.create({
        title: suggestion.title,
        aim: suggestion.aim,
        projectId: suggestion.projectId,
        linkedTaskIds: suggestion.linkedTaskIds,
        linkedRoutineIds: suggestion.linkedRoutineIds,
        sourceKind: suggestion.sourceKind,
      });
      await load(false);
    } catch (caught) {
      setError(errorMessage(caught, t("agentSettings.outcomes.saveFailed")));
    } finally {
      setBusyId(null);
    }
  }

  async function changeState(
    outcome: AgentOutcome,
    nextState: "active" | "paused" | "completed" | "archived",
  ): Promise<void> {
    setBusyId(outcome.id);
    setError(null);
    try {
      await props.port.update({
        outcomeId: outcome.id,
        expectedRevision: outcome.revision,
        state: nextState,
      });
      await load(false);
    } catch (caught) {
      setError(errorMessage(caught, t("agentSettings.outcomes.saveFailed")));
    } finally {
      setBusyId(null);
    }
  }

  async function removeOutcome(outcome: AgentOutcome): Promise<void> {
    setBusyId(outcome.id);
    setError(null);
    try {
      await props.port.remove({ outcomeId: outcome.id, expectedRevision: outcome.revision });
      await load(false);
    } catch (caught) {
      setError(errorMessage(caught, t("agentSettings.outcomes.saveFailed")));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <Show when={props.open}>
      <div class="settings-subpanel">
        <SettingsPanelHeader
          title={t("agentSettings.outcomes.title")}
          onBack={props.onBack}
          onClose={props.onClose}
          closeLabel={t("agentSettings.closeDetails")}
        />
        <SettingsPanelContent>
          <div class="agent-outcomes-panel">
            <Text variant="body-sm" tone="muted">
              {t("agentSettings.outcomes.description")}
            </Text>
            <Show when={state()}>
              {(snapshot) => (
                <div class="agent-outcomes-toolbar">
                  <Text variant="caption" tone="muted">
                    {t("agentSettings.outcomes.limit", {
                      used: activeCount(snapshot()),
                      limit: snapshot().limit,
                    })}
                  </Text>
                  <Show when={snapshot().writable && !creating()}>
                    <Button size="sm" variant="secondary" onClick={() => setCreating(true)}>
                      <Plus aria-hidden="true" />
                      {t("agentSettings.outcomes.create")}
                    </Button>
                  </Show>
                </div>
              )}
            </Show>

            <Show when={error()}>
              {(message) => (
                <Text variant="body-sm" tone="danger" role="alert">
                  {message()}
                </Text>
              )}
            </Show>

            <Show when={summary()}>
              {(currentSummary) => {
                const counts = () => currentSummary().counts;
                const totalRoutines = () =>
                  counts().routineRunsSucceeded +
                  counts().routineRunsFailed +
                  counts().routineRunsInterrupted +
                  counts().routineRunsCancelled;
                const hasItems = () =>
                  currentSummary().completedOutcomes.length > 0 ||
                  currentSummary().progressedOutcomes.length > 0 ||
                  currentSummary().routineActivity.length > 0;
                return (
                  <div class="agent-outcome-card agent-outcomes-summary">
                    <div class="agent-outcome-header">
                      <Text variant="label">{t("agentSettings.outcomes.summaryTitle")}</Text>
                      <div class="agent-outcomes-period-tabs">
                        <For each={AGENT_OUTCOME_SUMMARY_PERIODS}>
                          {(option) => (
                            <Button
                              size="sm"
                              variant={period() === option ? "secondary" : "ghost"}
                              onClick={() => setPeriod(option)}
                            >
                              {t(SUMMARY_PERIOD_LABEL[option])}
                            </Button>
                          )}
                        </For>
                      </div>
                    </div>
                    <Text variant="caption" tone="muted">
                      {t("agentSettings.outcomes.summaryWindow", {
                        label: currentSummary().windowLabel,
                        timezone: currentSummary().timezone,
                      })}
                    </Text>
                    <Text variant="caption" tone="muted">
                      {t("agentSettings.outcomes.summaryCounts", {
                        completed: counts().outcomesCompletedInWindow,
                        evidence: counts().evidenceSettledInWindow,
                        needsUser: counts().outcomesNeedsUser,
                        routines: totalRoutines(),
                      })}
                    </Text>
                    <Show
                      when={hasItems()}
                      fallback={
                        <Text variant="caption" tone="muted">
                          {t("agentSettings.outcomes.summaryEmpty")}
                        </Text>
                      }
                    >
                      <For each={currentSummary().completedOutcomes.slice(0, 3)}>
                        {(item) => (
                          <Text variant="caption" tone="success">
                            {item.title}
                          </Text>
                        )}
                      </For>
                      <For each={currentSummary().progressedOutcomes.slice(0, 3)}>
                        {(item) => (
                          <Text variant="caption" tone="muted">
                            {item.title}
                            {item.latestSummary ? `: ${item.latestSummary}` : ""}
                          </Text>
                        )}
                      </For>
                      <For each={currentSummary().routineActivity.slice(0, 3)}>
                        {(item) => (
                          <Text variant="caption" tone="muted">
                            {t("agentSettings.outcomes.summaryRoutineItem", {
                              name: item.routineName,
                              succeeded: item.succeededCount,
                              failed: item.failedCount,
                            })}
                          </Text>
                        )}
                      </For>
                    </Show>
                  </div>
                );
              }}
            </Show>

            <Show when={creating() && state()?.writable}>
              <div class="agent-outcomes-form">
                <Input
                  value={title()}
                  maxlength={AGENT_OUTCOME_TITLE_LIMIT}
                  placeholder={t("agentSettings.outcomes.titlePlaceholder")}
                  aria-label={t("agentSettings.outcomes.titleLabel")}
                  onInput={(event) => setTitle(event.currentTarget.value)}
                />
                <Textarea
                  value={aim()}
                  maxlength={AGENT_OUTCOME_AIM_LIMIT}
                  placeholder={t("agentSettings.outcomes.aimPlaceholder")}
                  aria-label={t("agentSettings.outcomes.aimLabel")}
                  onInput={(event) => setAim(event.currentTarget.value)}
                />
                <Show when={(state()?.projects.length ?? 0) > 0}>
                  <Select<string>
                    options={["", ...(state()?.projects.map((project) => project.id) ?? [])]}
                    value={projectId()}
                    onChange={(next) => setProjectId(next ?? "")}
                    placeholder={t("agentSettings.outcomes.projectNone")}
                    itemComponent={(selectProps) => (
                      <SelectItem item={selectProps.item}>{projectLabel(selectProps.item.rawValue)}</SelectItem>
                    )}
                  >
                    <SelectTrigger
                      size="sm"
                      class="agent-outcomes-project-select"
                      aria-label={t("agentSettings.outcomes.projectLabel")}
                    >
                      <SelectValue<string>>{(selected) => projectLabel(selected.selectedOption())}</SelectValue>
                    </SelectTrigger>
                    <SelectContent />
                  </Select>
                </Show>
                <div class="agent-outcomes-actions">
                  <Button
                    size="sm"
                    disabled={busyId() === "create" || !title().trim() || !aim().trim()}
                    onClick={() => void createFromForm()}
                  >
                    {t("agentSettings.outcomes.save")}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setCreating(false)}>
                    {t("agentSettings.outcomes.cancel")}
                  </Button>
                </div>
              </div>
            </Show>

            <Show when={state()?.writable && (state()?.suggestions.length ?? 0) > 0}>
              <div class="agent-outcomes-section">
                <Text variant="label-sm" tone="muted">
                  {t("agentSettings.outcomes.suggestionsTitle")}
                </Text>
                <For each={state()?.suggestions ?? []}>
                  {(suggestion) => (
                    <div class="agent-outcome-card agent-outcome-suggestion">
                      <div class="agent-outcome-header">
                        <Text variant="label">{suggestion.title}</Text>
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={busyId() === suggestion.suggestionId}
                          onClick={() => void acceptSuggestion(suggestion)}
                        >
                          {t("agentSettings.outcomes.trackSuggestion")}
                        </Button>
                      </div>
                      <Text variant="caption" tone="muted">
                        {suggestion.aim}
                      </Text>
                    </div>
                  )}
                </For>
              </div>
            </Show>

            <Show when={!loading() && (state()?.outcomes.length ?? 0) === 0}>
              <Text variant="body-sm" tone="muted">
                {t("agentSettings.outcomes.empty")}
              </Text>
            </Show>

            <div class="agent-outcomes-list">
              <For each={state()?.outcomes ?? []}>
                {(outcome) => (
                  <div class="agent-outcome-card">
                    <div class="agent-outcome-header">
                      <Text variant="label">{outcome.title}</Text>
                      <Text variant="caption" tone={outcome.state === "needs_user" ? "danger" : "muted"}>
                        {t(STATE_LABEL[outcome.state])}
                      </Text>
                    </div>
                    <Text variant="caption" tone="muted">
                      {outcome.aim}
                    </Text>
                    <Text variant="caption" tone="muted">
                      {t("agentSettings.outcomes.linksSummary", {
                        tasks: outcome.linkedTaskIds.length,
                        routines: outcome.linkedRoutineIds.length,
                      })}
                    </Text>
                    <Show when={outcome.needsUser}>
                      {(needsUser) => (
                        <div class="agent-outcome-needs-user">
                          <Text variant="caption">{needsUser().summary}</Text>
                          <Show when={props.onOpenNeedsUser}>
                            <Button size="sm" variant="secondary" onClick={() => props.onOpenNeedsUser?.(outcome)}>
                              {t("agentSettings.outcomes.needsUserRespond")}
                            </Button>
                          </Show>
                        </div>
                      )}
                    </Show>
                    <Show when={outcome.recentEvidence.length > 0}>
                      <div class="agent-outcome-evidence">
                        <Text variant="label-sm" tone="muted">
                          {t("agentSettings.outcomes.evidenceTitle")}
                        </Text>
                        <For each={outcome.recentEvidence.slice(0, 3)}>
                          {(evidence) => (
                            <Text variant="caption" tone="muted">
                              {t("agentSettings.outcomes.evidenceItem", {
                                source: t(EVIDENCE_SOURCE_LABEL[evidence.sourceType]),
                                status: t(EVIDENCE_STATUS_LABEL[evidence.status]),
                                summary: evidence.summary,
                              })}
                            </Text>
                          )}
                        </For>
                      </div>
                    </Show>
                    <Show when={state()?.writable}>
                      <div class="agent-outcomes-actions">
                        <Show when={outcome.state === "active" || outcome.state === "needs_user"}>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busyId() === outcome.id}
                            onClick={() => void changeState(outcome, "paused")}
                          >
                            {t("agentSettings.outcomes.pause")}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busyId() === outcome.id}
                            onClick={() => void changeState(outcome, "completed")}
                          >
                            {t("agentSettings.outcomes.complete")}
                          </Button>
                        </Show>
                        <Show when={outcome.state === "paused" || outcome.state === "completed"}>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busyId() === outcome.id}
                            onClick={() => void changeState(outcome, "active")}
                          >
                            {t("agentSettings.outcomes.resume")}
                          </Button>
                        </Show>
                        <Show when={outcome.state !== "archived"}>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busyId() === outcome.id}
                            onClick={() => void changeState(outcome, "archived")}
                          >
                            {t("agentSettings.outcomes.archive")}
                          </Button>
                        </Show>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busyId() === outcome.id}
                          onClick={() => void removeOutcome(outcome)}
                        >
                          {t("agentSettings.outcomes.delete")}
                        </Button>
                      </div>
                    </Show>
                  </div>
                )}
              </For>
            </div>
          </div>
        </SettingsPanelContent>
      </div>
    </Show>
  );
}
