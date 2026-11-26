import type { TextValue } from "../../text";

export function formatTurnMetricDuration(ms: number, format: TextValue["format"]): string {
  const seconds = Math.max(0, ms) / 1_000;
  if (ms > 0 && ms < 100) {
    return format.number(Math.max(1, Math.round(ms)), {
      style: "unit",
      unit: "millisecond",
      unitDisplay: "narrow",
    });
  }
  if (seconds < 60) {
    const digits = seconds < 10 ? 1 : 0;
    return format.number(seconds, {
      style: "unit",
      unit: "second",
      unitDisplay: "narrow",
      maximumFractionDigits: digits,
    });
  }
  const total = Math.round(seconds);
  const minutes = format.number(Math.floor(total / 60), { style: "unit", unit: "minute", unitDisplay: "narrow" });
  const rest = format.number(total % 60, { style: "unit", unit: "second", unitDisplay: "narrow" });
  return `${minutes} ${rest}`;
}

export function formatTurnMetricRate(rate: number, format: TextValue["format"]): string {
  return format.number(rate, {
    minimumFractionDigits: 0,
    maximumFractionDigits: rate < 10 ? 1 : 0,
  });
}
