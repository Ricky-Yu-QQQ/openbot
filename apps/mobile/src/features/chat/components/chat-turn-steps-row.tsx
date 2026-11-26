import Brain from "lucide-react-native/icons/brain";
import type { ColorValue } from "react-native";
import { type MobileText, useText } from "@/shared/lib/text";
import type { TurnStepsSummary } from "../model/turn-thinking";
import { ACTIVITY_ICON_SIZE, ChatActivityLine } from "./chat-activity-line";

export function turnDuration(seconds: number, { t, format }: Pick<MobileText, "t" | "format">): string {
  const total = Math.max(0, Math.round(seconds));
  if (total < 60) return t("mobile.chat.thinking.seconds", { seconds: format.number(total) });
  return t("mobile.chat.thinking.minutes", {
    minutes: format.number(Math.floor(total / 60)),
    seconds: String(total % 60).padStart(2, "0"),
  });
}

export function formatTurnMetricDuration(ms: number, text: Pick<MobileText, "t" | "format">): string {
  if (ms > 0 && ms < 100) {
    return text.t("mobile.chat.thinking.ms", { ms: text.format.number(Math.max(1, Math.round(ms))) });
  }
  const seconds = Math.max(0, ms) / 1_000;
  if (seconds < 60) {
    const digits = seconds < 10 ? 1 : 0;
    return text.t("mobile.chat.thinking.seconds", {
      seconds: text.format.number(seconds, { maximumFractionDigits: digits }),
    });
  }
  return turnDuration(seconds, text);
}

export function formatTurnTokenRate(rate: number, estimated: boolean, text: Pick<MobileText, "t" | "format">): string {
  const formatted = text.format.number(rate, {
    minimumFractionDigits: 0,
    maximumFractionDigits: rate < 10 ? 1 : 0,
  });
  return text.t(estimated ? "mobile.chat.thinking.estimatedSpeed" : "mobile.chat.thinking.tokensPerSecond", {
    rate: formatted,
  });
}

export function ChatTurnStepsRow({
  summary,
  muted,
  onPress,
}: {
  summary: TurnStepsSummary;
  muted: ColorValue;
  onPress: (() => void) | undefined;
}) {
  const text = useText();
  const steps = summary.steps > 0 ? text.t("mobile.chat.thinking.steps", { count: summary.steps }) : null;
  const duration = summary.seconds === null ? null : turnDuration(summary.seconds, text);
  const speed =
    summary.tokensPerSecond !== undefined && summary.tokensPerSecond !== null
      ? formatTurnTokenRate(summary.tokensPerSecond, false, text)
      : summary.firstTokenMs !== undefined && summary.firstTokenMs !== null
        ? text.t("mobile.chat.thinking.ttftInline", { duration: formatTurnMetricDuration(summary.firstTokenMs, text) })
        : null;
  const metaParts = [duration === null ? null : steps, speed].filter((part): part is string => part !== null);
  const meta = metaParts.length > 0 ? metaParts.join(" · ") : undefined;
  const label = duration !== null ? text.t("mobile.chat.thinking.titleDone", { duration }) : (steps ?? speed ?? "");
  const accessibilityLabel =
    duration !== null
      ? steps
        ? text.t("mobile.chat.thinking.summary", { duration, steps })
        : text.t("mobile.chat.thinking.titleDone", { duration })
      : (steps ?? speed ?? "");
  return (
    <ChatActivityLine
      icon={<Brain size={ACTIVITY_ICON_SIZE} color={muted} />}
      label={label}
      meta={meta}
      accessibilityLabel={speed ? `${accessibilityLabel} · ${speed}` : accessibilityLabel}
      accessibilityHint={onPress ? text.t("mobile.chat.thinking.openHint") : undefined}
      onPress={onPress}
    />
  );
}
