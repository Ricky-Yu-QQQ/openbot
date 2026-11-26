import { type ConversationMemoryChange, countConversationMemoryChanges } from "@openbot/contracts/ipc";
import type { AgentProfile } from "@openbot/ui/data";
import type { AgentStepsTrace } from "@openbot/ui/features/conversation/AgentSteps";
import { useText } from "@openbot/ui/text";
import { currentDevicePlatform } from "../../send-shortcut-preference";
import type { createTurnSteps } from "./turn-steps";

const MEMORY_ACTION_KEY = {
  saved: "chat.steps.saved",
  updated: "chat.steps.updated",
  forgotten: "chat.steps.forgotten",
  notChanged: "chat.steps.notChanged",
} as const;

export function useTurnTrace(deps: {
  turnSteps: ReturnType<typeof createTurnSteps>;
  agentName: () => string | undefined;
  agents: () => readonly Pick<AgentProfile, "id" | "name">[];
}): (messageId: string | undefined, agentName?: string) => AgentStepsTrace {
  const { t, format, sourceText } = useText();
  const keyboard = currentDevicePlatform() === "darwin" ? "mac" : "pc";
  const nameOf = (id: string) =>
    deps.agents().find((candidate) => candidate.id === id)?.name ?? t("chat.message.agentFallback");
  const formatMemorySummary = (changes: readonly ConversationMemoryChange[]) => {
    const counts = countConversationMemoryChanges(changes);
    const formatted = format.list(
      [
        counts.saved ? t("chat.steps.memorySaved", { count: counts.saved }) : null,
        counts.updated ? t("chat.steps.memoryUpdated", { count: counts.updated }) : null,
        counts.forgotten ? t("chat.steps.memoryForgotten", { count: counts.forgotten }) : null,
        counts.notChanged ? t("chat.steps.memoryNotChanged", { count: counts.notChanged }) : null,
      ].filter((part): part is string => part !== null),
    );
    return t("chat.steps.memory", { changes: formatted });
  };
  const formatMemoryItem = (change: ConversationMemoryChange) => {
    const action = t(MEMORY_ACTION_KEY[change.action]);
    if (change.previousText) return `${action}: ${change.previousText} -> ${change.text}`;
    return `${action}: ${change.text}`;
  };
  return (messageId, agentName) => ({
    spans: () =>
      deps.turnSteps.traceAbove(messageId, {
        agent: agentName ?? deps.agentName() ?? t("chat.message.agentFallback"),
        thinking: t("chat.trace.step.thinking"),
        answer: t("chat.trace.step.answer"),
        progress: sourceText,
        message: (agents) => t("chat.trace.step.message", { agents }),
        subagent: (title) => t("chat.trace.step.subagent", { title }),
        reply: t("chat.trace.step.reply"),
        agentNames: (ids) => format.list(ids.map(nameOf)),
        memorySummary: formatMemorySummary,
        memoryItem: formatMemoryItem,
      }),
    keyboard,
  });
}
