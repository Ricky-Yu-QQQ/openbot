import {
  AGENT_OUTCOME_AIM_LIMIT,
  AGENT_OUTCOME_SUMMARY_PERIODS,
  AGENT_OUTCOME_TITLE_LIMIT,
  type AgentOutcome,
  type AgentOutcomeState,
  type AgentOutcomeSuggestion,
  type AgentOutcomeSummaryPeriod,
} from "@openbot/contracts/ipc";
import type { MobileTextKey } from "@openbot/i18n/mobile";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { router } from "expo-router";
import { Button, Typography } from "heroui-native";
import { useState } from "react";
import { TextInput, View } from "react-native";
import { useQueryScope } from "@/features/auth/context/mobile-session-context";
import { SettingsNote, SettingsRow, SettingsSection } from "@/features/settings/components/settings-content";
import {
  type MobileAgent,
  useMobileWorkspaceActions,
  useMobileWorkspaceSelector,
} from "@/features/workspace/context/mobile-workspace-context";
import { queryKeys } from "@/features/workspace/model/query-keys";
import { useText } from "@/shared/lib/text";

const STATE_LABEL: Record<AgentOutcomeState, MobileTextKey> = {
  active: "mobile.agent.info.outcomes.state.active",
  needs_user: "mobile.agent.info.outcomes.state.needs_user",
  paused: "mobile.agent.info.outcomes.state.paused",
  completed: "mobile.agent.info.outcomes.state.completed",
  archived: "mobile.agent.info.outcomes.state.archived",
};

const SUMMARY_PERIOD_LABEL: Record<AgentOutcomeSummaryPeriod, MobileTextKey> = {
  daily: "mobile.agent.info.outcomes.summaryPeriod.daily",
  weekly: "mobile.agent.info.outcomes.summaryPeriod.weekly",
  monthly: "mobile.agent.info.outcomes.summaryPeriod.monthly",
};

function mobileSummaryTimezone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

export function AgentOutcomes({ agent, available }: { agent: MobileAgent; available: boolean }) {
  const { t, errorMessage } = useText();
  const workspace = useMobileWorkspaceActions();
  const supportsOutcomes = useMobileWorkspaceSelector((state) => state.supportsAgentOutcomes(agent.serverId));
  const queryScope = useQueryScope();
  const queryClient = useQueryClient();
  const queryKey = queryKeys.agentRecord(queryScope, agent.serverId, agent.id, "outcomes");
  const [period, setPeriod] = useState<AgentOutcomeSummaryPeriod>("daily");
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [aim, setAim] = useState("");
  const [mutationError, setMutationError] = useState<string | null>(null);

  const outcomesQuery = useQuery({
    enabled: available && supportsOutcomes,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    queryKey,
    queryFn: () => workspace.loadAgentOutcomes(agent.id, agent.serverId),
  });

  const summaryQuery = useQuery({
    enabled: available && supportsOutcomes,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    queryKey: [...queryKey, "summary", period],
    queryFn: () => {
      const timezone = mobileSummaryTimezone();
      return workspace.loadAgentOutcomeSummary(
        { agentId: agent.id, period, ...(timezone ? { timezone } : {}) },
        agent.serverId,
      );
    },
  });

  const createMutation = useMutation({
    mutationFn: (input: {
      title: string;
      aim: string;
      linkedTaskIds?: string[];
      linkedRoutineIds?: string[];
      sourceKind?: "manual" | "suggested_work" | "dream";
    }) => workspace.createAgentOutcome({ agentId: agent.id, ...input }, agent.serverId),
    onSuccess: () => {
      setMutationError(null);
      setTitle("");
      setAim("");
      setCreating(false);
      void queryClient.invalidateQueries({ queryKey });
    },
    onError: (caught) => {
      setMutationError(errorMessage(caught, t("mobile.agent.info.outcomes.failed")));
    },
  });

  const updateMutation = useMutation({
    mutationFn: (input: { outcome: AgentOutcome; state: "active" | "paused" | "completed" | "archived" }) =>
      workspace.updateAgentOutcome(
        {
          agentId: agent.id,
          outcomeId: input.outcome.id,
          expectedRevision: input.outcome.revision,
          state: input.state,
        },
        agent.serverId,
      ),
    onSuccess: () => {
      setMutationError(null);
      void queryClient.invalidateQueries({ queryKey });
    },
    onError: (caught) => {
      setMutationError(errorMessage(caught, t("mobile.agent.info.outcomes.failed")));
    },
  });

  if (!supportsOutcomes || outcomesQuery.data === null) {
    return (
      <SettingsSection title={t("mobile.agent.info.outcomes.title")}>
        <SettingsRow>
          <Typography.Paragraph>{t("mobile.agent.info.outcomes.unsupported")}</Typography.Paragraph>
        </SettingsRow>
      </SettingsSection>
    );
  }

  if (!available) {
    return (
      <SettingsSection title={t("mobile.agent.info.outcomes.title")}>
        <SettingsRow>
          <Typography.Paragraph>{t("mobile.agent.info.outcomes.reconnect")}</Typography.Paragraph>
        </SettingsRow>
      </SettingsSection>
    );
  }

  if (outcomesQuery.isPending) {
    return (
      <SettingsSection title={t("mobile.agent.info.outcomes.title")}>
        <SettingsRow>
          <Typography.Paragraph>{t("mobile.agent.info.outcomes.loading")}</Typography.Paragraph>
        </SettingsRow>
      </SettingsSection>
    );
  }

  if (outcomesQuery.isError || !outcomesQuery.data) {
    return (
      <SettingsSection title={t("mobile.agent.info.outcomes.title")}>
        <SettingsRow>
          <View className="gap-2">
            <Typography.Paragraph accessibilityRole="alert">
              {t("mobile.agent.info.outcomes.failed")}
            </Typography.Paragraph>
            <Button variant="ghost" onPress={() => void outcomesQuery.refetch()}>
              <Button.Label>{t("mobile.agent.info.outcomes.retry")}</Button.Label>
            </Button>
          </View>
        </SettingsRow>
      </SettingsSection>
    );
  }

  const snapshot = outcomesQuery.data;
  const summary = summaryQuery.data ?? null;
  const routineTotal = summary
    ? summary.counts.routineRunsSucceeded +
      summary.counts.routineRunsFailed +
      summary.counts.routineRunsInterrupted +
      summary.counts.routineRunsCancelled
    : 0;

  function acceptSuggestion(suggestion: AgentOutcomeSuggestion) {
    createMutation.mutate({
      title: suggestion.title,
      aim: suggestion.aim,
      linkedTaskIds: suggestion.linkedTaskIds,
      linkedRoutineIds: suggestion.linkedRoutineIds,
      sourceKind: suggestion.sourceKind,
    });
  }

  return (
    <View className="gap-4">
      {mutationError ? <SettingsNote>{mutationError}</SettingsNote> : null}

      {summary ? (
        <SettingsSection title={t("mobile.agent.info.outcomes.summaryTitle")}>
          <SettingsRow>
            <View className="gap-2">
              <View className="flex-row flex-wrap gap-2">
                {AGENT_OUTCOME_SUMMARY_PERIODS.map((option) => (
                  <Button
                    key={option}
                    size="sm"
                    variant={period === option ? "secondary" : "ghost"}
                    onPress={() => setPeriod(option)}
                  >
                    <Button.Label>{t(SUMMARY_PERIOD_LABEL[option])}</Button.Label>
                  </Button>
                ))}
              </View>
              <Typography.Paragraph className="text-grouped-secondary">
                {t("mobile.agent.info.outcomes.summaryWindow", {
                  label: summary.windowLabel,
                  timezone: summary.timezone,
                })}
              </Typography.Paragraph>
              <Typography.Paragraph className="text-grouped-secondary">
                {t("mobile.agent.info.outcomes.summaryCounts", {
                  completed: summary.counts.outcomesCompletedInWindow,
                  evidence: summary.counts.evidenceSettledInWindow,
                  needsUser: summary.counts.outcomesNeedsUser,
                  routines: routineTotal,
                })}
              </Typography.Paragraph>
              {summary.completedOutcomes.length === 0 &&
              summary.progressedOutcomes.length === 0 &&
              summary.routineActivity.length === 0 ? (
                <Typography.Paragraph className="text-grouped-secondary">
                  {t("mobile.agent.info.outcomes.summaryEmpty")}
                </Typography.Paragraph>
              ) : (
                <>
                  {summary.completedOutcomes.slice(0, 3).map((item) => (
                    <Typography.Paragraph key={item.outcomeId}>{item.title}</Typography.Paragraph>
                  ))}
                  {summary.progressedOutcomes.slice(0, 3).map((item) => (
                    <Typography.Paragraph key={item.outcomeId} className="text-grouped-secondary">
                      {item.title}
                      {item.latestSummary ? `: ${item.latestSummary}` : ""}
                    </Typography.Paragraph>
                  ))}
                </>
              )}
            </View>
          </SettingsRow>
        </SettingsSection>
      ) : null}

      {snapshot.writable ? (
        <SettingsSection>
          {!creating ? (
            <SettingsRow onPress={() => setCreating(true)}>
              <Typography.Paragraph>{t("mobile.agent.info.outcomes.create")}</Typography.Paragraph>
            </SettingsRow>
          ) : (
            <SettingsRow>
              <View className="w-full gap-3">
                <TextInput
                  value={title}
                  onChangeText={setTitle}
                  maxLength={AGENT_OUTCOME_TITLE_LIMIT}
                  placeholder={t("mobile.agent.info.outcomes.titlePlaceholder")}
                  className="rounded-lg border border-divider px-3 py-2 text-foreground"
                />
                <TextInput
                  value={aim}
                  onChangeText={setAim}
                  maxLength={AGENT_OUTCOME_AIM_LIMIT}
                  placeholder={t("mobile.agent.info.outcomes.aimPlaceholder")}
                  multiline
                  className="min-h-20 rounded-lg border border-divider px-3 py-2 text-foreground"
                />
                <Button
                  isDisabled={createMutation.isPending || !title.trim() || !aim.trim()}
                  onPress={() => createMutation.mutate({ title: title.trim(), aim: aim.trim(), sourceKind: "manual" })}
                >
                  <Button.Label>{t("mobile.agent.info.outcomes.save")}</Button.Label>
                </Button>
              </View>
            </SettingsRow>
          )}
        </SettingsSection>
      ) : null}

      {snapshot.writable && snapshot.suggestions.length > 0 ? (
        <SettingsSection title={t("mobile.agent.info.outcomes.suggestionsTitle")}>
          {snapshot.suggestions.map((suggestion) => (
            <SettingsRow
              key={suggestion.suggestionId}
              supportingText={suggestion.aim}
              trailing={
                <Button
                  size="sm"
                  variant="secondary"
                  isDisabled={createMutation.isPending}
                  onPress={() => acceptSuggestion(suggestion)}
                >
                  <Button.Label>{t("mobile.agent.info.outcomes.track")}</Button.Label>
                </Button>
              }
            >
              <Typography.Paragraph>{suggestion.title}</Typography.Paragraph>
            </SettingsRow>
          ))}
        </SettingsSection>
      ) : null}

      <SettingsSection title={t("mobile.agent.info.outcomes.title")}>
        {snapshot.outcomes.length === 0 ? (
          <SettingsRow>
            <Typography.Paragraph className="text-grouped-secondary">
              {t("mobile.agent.info.outcomes.empty")}
            </Typography.Paragraph>
          </SettingsRow>
        ) : (
          snapshot.outcomes.map((outcome) => (
            <SettingsRow key={outcome.id} supportingText={outcome.aim}>
              <View className="gap-2">
                <View className="flex-row items-center justify-between gap-2">
                  <Typography.Paragraph className="flex-1">{outcome.title}</Typography.Paragraph>
                  <Typography.Paragraph className="text-grouped-secondary">
                    {t(STATE_LABEL[outcome.state])}
                  </Typography.Paragraph>
                </View>
                {outcome.needsUser ? (
                  <View className="gap-2">
                    <Typography.Paragraph>{outcome.needsUser.summary}</Typography.Paragraph>
                    <Button
                      size="sm"
                      variant="secondary"
                      onPress={() =>
                        router.push({
                          pathname: "/chat/[agentId]",
                          params: { agentId: agent.id, serverId: agent.serverId },
                        })
                      }
                    >
                      <Button.Label>{t("mobile.agent.info.outcomes.respond")}</Button.Label>
                    </Button>
                  </View>
                ) : null}
                {outcome.recentEvidence[0] ? (
                  <Typography.Paragraph className="text-grouped-secondary">
                    {outcome.recentEvidence[0].summary}
                  </Typography.Paragraph>
                ) : null}
                {snapshot.writable ? (
                  <View className="flex-row flex-wrap gap-2">
                    {outcome.state === "active" || outcome.state === "needs_user" ? (
                      <>
                        <Button
                          size="sm"
                          variant="ghost"
                          isDisabled={updateMutation.isPending}
                          onPress={() => updateMutation.mutate({ outcome, state: "paused" })}
                        >
                          <Button.Label>{t("mobile.agent.info.outcomes.pause")}</Button.Label>
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          isDisabled={updateMutation.isPending}
                          onPress={() => updateMutation.mutate({ outcome, state: "completed" })}
                        >
                          <Button.Label>{t("mobile.agent.info.outcomes.complete")}</Button.Label>
                        </Button>
                      </>
                    ) : outcome.state === "paused" || outcome.state === "completed" ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        isDisabled={updateMutation.isPending}
                        onPress={() => updateMutation.mutate({ outcome, state: "active" })}
                      >
                        <Button.Label>{t("mobile.agent.info.outcomes.resume")}</Button.Label>
                      </Button>
                    ) : null}
                    {outcome.state !== "archived" ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        isDisabled={updateMutation.isPending}
                        onPress={() => updateMutation.mutate({ outcome, state: "archived" })}
                      >
                        <Button.Label>{t("mobile.agent.info.outcomes.archive")}</Button.Label>
                      </Button>
                    ) : null}
                  </View>
                ) : null}
              </View>
            </SettingsRow>
          ))
        )}
      </SettingsSection>
    </View>
  );
}
