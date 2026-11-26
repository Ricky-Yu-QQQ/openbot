import { isDynamicRecord } from "@openbot/contracts/runtime-values";
import { redactSecrets } from "@openbot/logging";
import { Effect, Schema } from "effect";

export interface DirectModelConfig {
  readonly endpointUrl: string;
  readonly model: string;
  readonly apiKey?: string | null;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxTokens?: number;
  readonly fetch?: typeof globalThis.fetch;
}

export interface DirectModelMessage {
  readonly role: "system" | "user" | "assistant";
  readonly content: string;
}

export class DirectModelGenerationError extends Schema.TaggedError<DirectModelGenerationError>()(
  "DirectModelGenerationError",
  {
    reason: Schema.Literals(["http", "timeout", "cancelled", "invalid-response", "rate-limit"]),
    status: Schema.optional(Schema.Number),
    message: Schema.String,
  },
) {}

const DEFAULT_TIMEOUT_MS = 45_000;
const MAX_ERROR_BODY_CHARS = 400;

export const generateDirectModelText = Effect.fn("DirectModel.generateText")(function* (
  config: DirectModelConfig,
  messages: readonly DirectModelMessage[],
  options?: {
    cancelled?: () => boolean;
    jsonObject?: boolean;
    redact?: (text: string) => string;
  },
): Effect.fn.Return<string, DirectModelGenerationError> {
  if (options?.cancelled?.()) {
    return yield* new DirectModelGenerationError({
      reason: "cancelled",
      message: "Direct model generation was cancelled.",
    });
  }
  const redact = (text: string) => {
    const safe = redactSecrets(text);
    return options?.redact ? options.redact(safe) : safe;
  };
  const fetchImpl = config.fetch ?? globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return yield* Effect.tryPromise({
    try: async (signal) => {
      const controller = new AbortController();
      let timedOut = false;
      let cancelledByCaller = false;
      const onParentAbort = () => controller.abort();
      signal.addEventListener("abort", onParentAbort, { once: true });
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      const cancelPoll = options?.cancelled
        ? setInterval(() => {
            if (options.cancelled?.()) {
              cancelledByCaller = true;
              controller.abort();
            }
          }, 100)
        : null;

      try {
        const headers: Record<string, string> = {
          ...config.headers,
          "content-type": "application/json",
          ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
        };
        const response = await fetchImpl(config.endpointUrl, {
          method: "POST",
          headers,
          signal: controller.signal,
          body: JSON.stringify({
            model: config.model,
            messages,
            temperature: 0,
            ...(config.maxTokens !== undefined ? { max_tokens: config.maxTokens } : {}),
            ...(options?.jsonObject ? { response_format: { type: "json_object" } } : {}),
          }),
        });
        const rawBody = await response.text();
        if (response.status === 429) {
          throw new DirectModelGenerationError({
            reason: "rate-limit",
            status: 429,
            message: redact(rawBody).slice(0, MAX_ERROR_BODY_CHARS) || "Direct model rate limited.",
          });
        }
        if (!response.ok) {
          throw new DirectModelGenerationError({
            reason: "http",
            status: response.status,
            message:
              redact(rawBody).slice(0, MAX_ERROR_BODY_CHARS) ||
              `Direct model request failed with status ${response.status}.`,
          });
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody);
        } catch {
          throw new DirectModelGenerationError({
            reason: "invalid-response",
            message: "Direct model returned non-JSON response.",
          });
        }
        const text = extractChoiceText(parsed);
        if (text === null) {
          throw new DirectModelGenerationError({
            reason: "invalid-response",
            message: "Direct model response did not contain message content.",
          });
        }
        return text;
      } catch (error) {
        if (error instanceof DirectModelGenerationError) throw error;
        if (cancelledByCaller || options?.cancelled?.() || signal.aborted) {
          throw new DirectModelGenerationError({
            reason: "cancelled",
            message: "Direct model generation was cancelled.",
          });
        }
        if (timedOut) {
          throw new DirectModelGenerationError({
            reason: "timeout",
            message: `Direct model generation timed out after ${timeoutMs}ms.`,
          });
        }
        throw new DirectModelGenerationError({
          reason: "http",
          message: redact(error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_BODY_CHARS),
        });
      } finally {
        clearTimeout(timeoutTimer);
        if (cancelPoll !== null) clearInterval(cancelPoll);
        signal.removeEventListener("abort", onParentAbort);
      }
    },
    catch: (error) =>
      error instanceof DirectModelGenerationError
        ? error
        : new DirectModelGenerationError({
            reason: "http",
            message: redact(error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR_BODY_CHARS),
          }),
  });
});

export function directModelConfigFromEnv(env: NodeJS.ProcessEnv = process.env): DirectModelConfig | null {
  const endpointUrl = env.OPENBOT_DREAM_MODEL_URL?.trim() ?? "";
  const model = env.OPENBOT_DREAM_MODEL?.trim() ?? "";
  if (!endpointUrl || !model) return null;
  const apiKey = env.OPENBOT_DREAM_API_KEY?.trim() || null;
  return {
    endpointUrl,
    model,
    ...(apiKey ? { apiKey } : {}),
  };
}

function extractChoiceText(payload: unknown): string | null {
  if (!isDynamicRecord(payload) || !Array.isArray(payload.choices) || payload.choices.length === 0) return null;
  const first = payload.choices[0];
  if (!isDynamicRecord(first) || !isDynamicRecord(first.message)) return null;
  const content = first.message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts = content
      .filter(
        (part): part is { type: string; text: string } =>
          isDynamicRecord(part) && part.type === "text" && typeof part.text === "string",
      )
      .map((part) => part.text);
    return parts.length > 0 ? parts.join("") : null;
  }
  return null;
}
