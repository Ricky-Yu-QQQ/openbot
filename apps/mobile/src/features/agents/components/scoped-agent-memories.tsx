import type { ScopedAgentMemory, ScopedMemoryTarget } from "@openbot/contracts/ipc";
import { useQuery } from "@tanstack/react-query";
import { router } from "expo-router";
import { Button, Typography } from "heroui-native";
import { useState } from "react";
import { View } from "react-native";
import { useQueryScope } from "@/features/auth/context/mobile-session-context";
import { SettingsNote, SettingsRow, SettingsSection } from "@/features/settings/components/settings-content";
import { type MobileAgent, useMobileWorkspaceActions } from "@/features/workspace/context/mobile-workspace-context";
import { queryKeys } from "@/features/workspace/model/query-keys";
import { useText } from "@/shared/lib/text";
import { MemoryEditor } from "./agent-record-editor";

const SCOPES = ["agent", "user", "project"] as const;
export type MemoryScope = (typeof SCOPES)[number];
const LABELS = {
  agent: "mobile.agent.info.memory.scope.private",
  user: "mobile.agent.info.memory.scope.user",
  project: "mobile.agent.info.memory.scope.project",
} as const;

export function MemoryScopePicker({ scope, onChange }: { scope: MemoryScope; onChange: (scope: MemoryScope) => void }) {
  const { t } = useText();
  return (
    <View className="flex-row flex-wrap gap-2">
      {SCOPES.map((choice) => (
        <Button
          key={choice}
          size="sm"
          variant={scope === choice ? "secondary" : "ghost"}
          accessibilityState={{ selected: scope === choice }}
          onPress={() => onChange(choice)}
        >
          <Button.Label>{t(LABELS[choice])}</Button.Label>
        </Button>
      ))}
    </View>
  );
}

export function ScopedAgentMemories({
  agent,
  scope,
  projectId,
  recordId,
  available,
  list,
}: {
  agent: MobileAgent;
  scope: ScopedMemoryTarget["scope"];
  projectId?: string | undefined;
  recordId?: string | undefined;
  available: boolean;
  list?: boolean;
}) {
  const { t } = useText();
  const workspace = useMobileWorkspaceActions();
  const queryScope = useQueryScope();
  const queryKey = queryKeys.agentRecord(queryScope, agent.serverId, agent.id, "scoped-memories");
  const saved = useQuery({
    queryKey,
    enabled: available,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    queryFn: () => workspace.loadScopedMemories(agent.id, agent.serverId),
  });
  const [chosen, setChosen] = useState<string>();
  const [choosing, setChoosing] = useState(false);
  if (!available) return <SettingsNote>{t("mobile.agent.info.memories.reconnect")}</SettingsNote>;
  if (saved.isPending) return <SettingsNote>{t("mobile.agent.info.memories.loading")}</SettingsNote>;
  if (saved.isError)
    return (
      <View className="gap-2">
        <SettingsNote>{t("mobile.agent.info.memories.failed")}</SettingsNote>
        <Button variant="ghost" onPress={() => void saved.refetch()}>
          <Button.Label>{t("mobile.agent.info.memories.retry")}</Button.Label>
        </Button>
      </View>
    );
  const { projects, memories } = saved.data;
  const project = list
    ? (projects.find((entry) => entry.id === chosen) ?? projects[0])
    : projects.find((entry) => entry.id === projectId);
  const target: ScopedMemoryTarget | null =
    scope === "user" ? { scope } : project ? { scope, projectId: project.id } : null;
  const visible = memories.filter((memory) => memory.scope === target?.scope && memory.projectId === target?.projectId);
  const help = t(
    scope === "user" ? "mobile.agent.info.memory.scope.userHelp" : "mobile.agent.info.memory.scope.projectHelp",
  );
  if (!list) {
    const memory = recordId ? visible.find((entry) => entry.id === recordId) : undefined;
    if (!target || (recordId && !memory)) return <SettingsNote>{t("mobile.agent.info.memoryGone")}</SettingsNote>;
    return (
      <>
        <SettingsNote>{help}</SettingsNote>
        {memory && !memory.writable ? (
          <SettingsSection footer={t("mobile.agent.info.memory.scope.readOnly")}>
            <SettingsRow>
              <Typography.Paragraph>{memory.text}</Typography.Paragraph>
            </SettingsRow>
          </SettingsSection>
        ) : (
          <ScopedMemoryEditor
            key={memory?.id ?? target.projectId ?? target.scope}
            agent={agent}
            memory={memory}
            target={target}
            queryKey={queryKey}
          />
        )}
      </>
    );
  }

  const open = (memory?: ScopedAgentMemory) =>
    router.push({
      pathname: "/agent-info/[agentId]/memory",
      params: {
        agentId: agent.id,
        serverId: agent.serverId,
        memoryScope: scope,
        ...(target?.projectId ? { projectId: target.projectId } : {}),
        ...(memory ? { recordId: memory.id } : {}),
      },
    });
  return (
    <>
      <SettingsNote>{help}</SettingsNote>
      {scope === "project" && project ? (
        <SettingsSection>
          <SettingsRow
            value={project.name}
            expanded={choosing}
            disclosure={false}
            onPress={() => setChoosing((current) => !current)}
          >
            <Typography.Paragraph>{t("mobile.agent.info.memory.scope.folder")}</Typography.Paragraph>
          </SettingsRow>
          {choosing
            ? projects.map((entry) => (
                <SettingsRow
                  key={entry.id}
                  checked={entry.id === project.id}
                  disclosure={false}
                  onPress={() => {
                    setChosen(entry.id);
                    setChoosing(false);
                  }}
                >
                  <Typography.Paragraph>{entry.name}</Typography.Paragraph>
                </SettingsRow>
              ))
            : null}
        </SettingsSection>
      ) : null}
      <SettingsSection>
        {visible.length ? (
          visible.map((memory) => (
            <SettingsRow
              key={memory.id}
              supportingText={memory.writable ? undefined : t("mobile.agent.info.memory.scope.readOnly")}
              onPress={() => open(memory)}
            >
              <Typography.Paragraph numberOfLines={2}>{memory.text}</Typography.Paragraph>
            </SettingsRow>
          ))
        ) : (
          <SettingsRow>
            <Typography.Paragraph className="text-grouped-secondary">
              {t(target ? "mobile.agent.info.noMemories" : "mobile.agent.info.memory.scope.noProjects")}
            </Typography.Paragraph>
          </SettingsRow>
        )}
        {target ? (
          <SettingsRow onPress={() => open()}>
            <Typography.Paragraph>{t("mobile.agent.info.addMemory")}</Typography.Paragraph>
          </SettingsRow>
        ) : null}
      </SettingsSection>
    </>
  );
}

function ScopedMemoryEditor({
  agent,
  memory,
  target,
  queryKey,
}: {
  agent: MobileAgent;
  memory?: ScopedAgentMemory | undefined;
  target: ScopedMemoryTarget;
  queryKey: ReturnType<typeof queryKeys.agentRecord>;
}) {
  const { t } = useText();
  const workspace = useMobileWorkspaceActions();
  const [original] = useState(memory);
  return (
    <MemoryEditor
      agent={agent}
      available
      memory={original && { ...original, origin: "manual", sourceTurnId: null, createdAt: original.updatedAt }}
      port={{
        queryKey,
        closeAfterSave: true,
        deleteBody: t("mobile.agent.info.memory.scope.removeHelp"),
        save: async (text) => {
          if (original) {
            await workspace.updateScopedMemory(
              { agentId: agent.id, memoryId: original.id, expectedRevision: original.revision, text },
              agent.serverId,
            );
          } else {
            await workspace.createScopedMemory({ agentId: agent.id, text, ...target }, agent.serverId);
          }
        },
        delete: (id) =>
          original
            ? workspace.deleteScopedMemory(
                { agentId: agent.id, memoryId: id, expectedRevision: original.revision },
                agent.serverId,
              )
            : Promise.resolve(),
      }}
    />
  );
}
