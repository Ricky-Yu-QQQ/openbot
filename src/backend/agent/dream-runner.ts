import type { AgentModelOption, AgentSummary } from "@openbot/contracts/ipc";
import { redactSecrets } from "@openbot/logging";
import { Effect, Schema } from "effect";
import { extractJsonObject } from "../structured-output";
import type { AgentMemories, MemoryReviewBase } from "./agent-memories";
import { backgroundModel, withBackgroundEffort } from "./background-model";
import {
  type DirectModelConfig,
  type DirectModelGenerationError,
  type DirectModelMessage,
  generateDirectModelText,
} from "./direct-model-generation";
import {
  type DreamHistoryExcerpt,
  type DreamHistorySource,
  readDreamHistoryThread,
  retrieveDreamHistory,
} from "./dream-history-retrieval";
import { compareLexicalScores, normalizeLexicalText, scoreLexicalText, tokenizeLexicalQuery } from "./lexical-search";
import {
  DreamApproval,
  type DreamContext,
  type DreamOperation,
  DreamProposal,
  dreamProposalPrompt,
  dreamVerificationPrompt,
  validDreamOperations,
} from "./memory-dream-prompt";
import type { MemoryReviewOptions } from "./memory-review";
import { GenerationUsageLimitError, generateTextWithoutTools, hasNativeToollessIsolation } from "./profile-generation";
import { promptJson } from "./side-question";

const MAX_RETRIEVAL_STEPS = 3;
const MAX_COLLECTED_HISTORY = 8;
const MAX_RECALLED_MEMORIES = 8;

export class MemoryDreamFailed extends Schema.TaggedError<MemoryDreamFailed>()("MemoryDreamFailed", {
  reason: Schema.Literals(["invalid-output", "rejected", "deferred", "unsupported-provider"]),
}) {}

const DreamRetrievalAction = Schema.decodeUnknownEffect(
  Schema.Union([
    Schema.Struct({
      action: Schema.Literal("search_history"),
      query: Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
    }),
    Schema.Struct({
      action: Schema.Literal("read_history"),
      threadId: Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(128)),
    }),
    Schema.Struct({
      action: Schema.Literal("recall_memory"),
      query: Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
    }),
  ]),
  { onExcessProperty: "error" },
);

export interface DreamRunResult {
  readonly operations: readonly DreamOperation[];
  readonly historyEvidence: readonly DreamHistoryExcerpt[];
}

export interface DreamRunnerOptions
  extends Pick<MemoryReviewOptions, "profileClients" | "models" | "createProfileClient" | "usageObserver" | "redact"> {
  readonly agent: AgentSummary;
  readonly base: MemoryReviewBase;
  readonly context: DreamContext;
  readonly initialHistory: readonly DreamHistoryExcerpt[];
  readonly historySource?: DreamHistorySource;
  readonly directConfig: DirectModelConfig | null;
  readonly model: AgentModelOption | null;
  readonly eligible: () => boolean;
  readonly checkEvidence: () => Effect.Effect<void, MemoryDreamFailed>;
}

export const runDreamPass = Effect.fn("DreamRunner.runPass")(function* (
  options: DreamRunnerOptions,
): Effect.fn.Return<DreamRunResult, MemoryDreamFailed | GenerationUsageLimitError> {
  if (options.directConfig !== null) {
    return yield* runDirectDreamPass(options, options.directConfig);
  }
  return yield* runProviderDreamPass(options);
});

const runDirectDreamPass = Effect.fn("DreamRunner.runDirect")(function* (
  options: DreamRunnerOptions,
  config: DirectModelConfig,
): Effect.fn.Return<DreamRunResult, MemoryDreamFailed | GenerationUsageLimitError> {
  const collectedHistory = [...options.initialHistory];
  const seenExcerpts = new Map<string, DreamHistoryExcerpt>(
    collectedHistory.map((item) => [`${item.threadId}:${item.messageId}`, item]),
  );
  const excludeTexts = new Set(
    options.context.newEvidence.flatMap((entry) => [
      normalizeLexicalText(entry.user),
      normalizeLexicalText(entry.assistant),
    ]),
  );
  let enrichedContext: DreamContext = options.context;

  const mergeExcerpts = (nextItems: readonly DreamHistoryExcerpt[]) => {
    const returned: DreamHistoryExcerpt[] = [];
    let added = false;
    for (const item of nextItems) {
      const key = `${item.threadId}:${item.messageId}`;
      const existing = seenExcerpts.get(key);
      if (existing) {
        returned.push(existing);
        continue;
      }
      if (collectedHistory.length >= MAX_COLLECTED_HISTORY) continue;
      seenExcerpts.set(key, item);
      collectedHistory.push(item);
      returned.push(item);
      added = true;
    }
    if (added) {
      enrichedContext = {
        ...enrichedContext,
        historyEvidence: collectedHistory.map(({ id, occurredAt, author, text }) => ({
          id,
          occurredAt,
          author,
          text,
        })),
      };
    }
    return returned;
  };

  const messages: DirectModelMessage[] = [
    {
      role: "system",
      content: "Return strict JSON only. Follow Dream rules and bounded retrieval limits.",
    },
    {
      role: "user",
      content: directProposalPrompt(enrichedContext, options.historySource !== undefined),
    },
  ];

  let proposedOperations: readonly DreamOperation[] | null = null;
  for (let step = 0; step <= MAX_RETRIEVAL_STEPS; step += 1) {
    yield* options.checkEvidence();
    const answer = yield* callDirectModel(config, messages, options.eligible, options.redact);
    const parsed = yield* Effect.try(() => extractJsonObject(answer)).pipe(
      Effect.mapError(() => new MemoryDreamFailed({ reason: "invalid-output" })),
    );
    const retrieval = yield* DreamRetrievalAction(parsed).pipe(Effect.option);
    if (retrieval._tag === "Some") {
      if (step >= MAX_RETRIEVAL_STEPS || !options.historySource) {
        return yield* new MemoryDreamFailed({ reason: "invalid-output" });
      }
      const action = retrieval.value;
      let payload: unknown;
      if (action.action === "search_history") {
        const found = retrieveDreamHistory({
          agent: options.agent,
          source: options.historySource,
          queryText: action.query,
          excludeTexts,
          redact: options.redact,
          maxExcerpts: 4,
        });
        const merged = mergeExcerpts(found);
        payload = {
          action: "search_history",
          excerpts: merged.map(({ id, occurredAt, author, text }) => ({ id, occurredAt, author, text })),
        };
      } else if (action.action === "read_history") {
        const read = readDreamHistoryThread({
          agent: options.agent,
          source: options.historySource,
          threadId: action.threadId,
          redact: options.redact,
          limit: 6,
        });
        const merged = mergeExcerpts(read);
        payload = {
          action: "read_history",
          excerpts: merged.map(({ id, occurredAt, author, text }) => ({ id, occurredAt, author, text })),
        };
      } else {
        payload = {
          action: "recall_memory",
          memories: recallMemoryEntries(
            options.base,
            enrichedContext.scopedMemories ?? [],
            action.query,
            options.redact,
          ),
        };
      }
      messages.push({ role: "assistant", content: answer });
      messages.push({ role: "user", content: promptJson(payload) });
      continue;
    }

    const { operations } = yield* DreamProposal(parsed).pipe(
      Effect.mapError(() => new MemoryDreamFailed({ reason: "invalid-output" })),
    );
    if (!validDreamOperations(operations, enrichedContext, options.redact)) {
      return yield* new MemoryDreamFailed({ reason: "invalid-output" });
    }
    proposedOperations = operations;
    break;
  }

  if (proposedOperations === null) {
    return yield* new MemoryDreamFailed({ reason: "invalid-output" });
  }
  if (proposedOperations.length === 0) {
    return { operations: [], historyEvidence: collectedHistory };
  }

  yield* options.checkEvidence();
  const verificationText = yield* callDirectModel(
    config,
    [
      { role: "system", content: "Return strict JSON only." },
      { role: "user", content: dreamVerificationPrompt(enrichedContext, proposedOperations) },
    ],
    options.eligible,
    options.redact,
  );
  yield* Effect.try(() => extractJsonObject(verificationText)).pipe(
    Effect.andThen(DreamApproval),
    Effect.mapError(() => new MemoryDreamFailed({ reason: "rejected" })),
  );
  return { operations: proposedOperations, historyEvidence: collectedHistory };
});

const runProviderDreamPass = Effect.fn("DreamRunner.runProvider")(function* (
  options: DreamRunnerOptions,
): Effect.fn.Return<DreamRunResult, MemoryDreamFailed | GenerationUsageLimitError> {
  if (!hasNativeToollessIsolation({ provider: options.agent.provider })) {
    return yield* new MemoryDreamFailed({ reason: "unsupported-provider" });
  }
  const model = options.model;
  if (!model || !options.eligible() || !options.profileClients.hasSpare()) {
    return yield* new MemoryDreamFailed({ reason: "deferred" });
  }

  const generateToolless = Effect.fnUntraced(function* (prompt: string) {
    if (!options.eligible() || !options.profileClients.hasSpare()) {
      return yield* new MemoryDreamFailed({ reason: "deferred" });
    }
    const client = yield* Effect.try(() => options.createProfileClient(options.agent)).pipe(
      Effect.mapError(() => new MemoryDreamFailed({ reason: "deferred" })),
    );
    if (!hasNativeToollessIsolation(client)) {
      return yield* new MemoryDreamFailed({ reason: "unsupported-provider" });
    }
    return yield* options.profileClients
      .run(client, (cancelled) =>
        generateTextWithoutTools(
          client,
          withBackgroundEffort(model),
          prompt,
          cancelled,
          options.usageObserver(options.agent, model),
        ),
      )
      .pipe(
        Effect.mapError((error) =>
          error instanceof GenerationUsageLimitError ? error : new MemoryDreamFailed({ reason: "invalid-output" }),
        ),
      );
  });

  yield* options.checkEvidence();
  const answer = yield* generateToolless(dreamProposalPrompt(options.context));
  const { operations } = yield* Effect.try(() => extractJsonObject(answer)).pipe(
    Effect.andThen(DreamProposal),
    Effect.mapError(() => new MemoryDreamFailed({ reason: "invalid-output" })),
  );
  if (!validDreamOperations(operations, options.context, options.redact)) {
    return yield* new MemoryDreamFailed({ reason: "invalid-output" });
  }
  if (operations.length === 0) {
    return { operations: [], historyEvidence: options.initialHistory };
  }
  yield* options.checkEvidence();
  const review = yield* generateToolless(dreamVerificationPrompt(options.context, operations));
  yield* Effect.try(() => extractJsonObject(review)).pipe(
    Effect.andThen(DreamApproval),
    Effect.mapError(() => new MemoryDreamFailed({ reason: "rejected" })),
  );
  return { operations, historyEvidence: options.initialHistory };
});

function callDirectModel(
  config: DirectModelConfig,
  messages: readonly DirectModelMessage[],
  eligible: () => boolean,
  redact: (text: string) => string,
): Effect.Effect<string, MemoryDreamFailed | GenerationUsageLimitError> {
  return generateDirectModelText(config, messages, {
    cancelled: () => !eligible(),
    jsonObject: true,
    redact,
  }).pipe(
    Effect.mapError((error: DirectModelGenerationError) => {
      if (error.reason === "rate-limit") {
        return new GenerationUsageLimitError({ resetsAt: null, cause: error });
      }
      if (error.reason === "cancelled") {
        return new MemoryDreamFailed({ reason: "deferred" });
      }
      return new MemoryDreamFailed({ reason: "invalid-output" });
    }),
  );
}

function directProposalPrompt(context: DreamContext, retrievalEnabled: boolean): string {
  const base = dreamProposalPrompt(context);
  if (!retrievalEnabled) return base;
  const lines = base.split("\n");
  const insertAt = lines.indexOf("<dream_input>");
  const hint =
    'Before returning operations, you may optionally request up to 3 read-only lookups as JSON: {"action":"search_history","query":"..."}, {"action":"read_history","threadId":"..."}, or {"action":"recall_memory","query":"..."}. Otherwise return {"operations":[...]}.';
  if (insertAt < 0) return `${base}\n${hint}`;
  lines.splice(insertAt, 0, hint);
  return lines.join("\n");
}

function recallMemoryEntries(
  base: MemoryReviewBase,
  scopedMemories: NonNullable<DreamContext["scopedMemories"]>,
  query: string,
  redact: (text: string) => string,
) {
  const tokens = tokenizeLexicalQuery(query);
  if (tokens.matchTokens.length === 0) return [];
  const privateMatches = base.memories
    .map(({ memory, inclusion }) => {
      const text = redact(redactSecrets(memory.text));
      return {
        entry: { scope: "private" as const, id: memory.id, inclusion, text },
        score: scoreLexicalText(text, tokens),
      };
    })
    .filter(({ score }) => score.matched);
  const scopedMatches = scopedMemories
    .map((memory) => {
      const text = redact(redactSecrets(memory.text));
      return {
        entry: {
          scope: memory.scope,
          ...(memory.projectName ? { projectName: redact(redactSecrets(memory.projectName)) } : {}),
          text,
        },
        score: scoreLexicalText(text, tokens),
      };
    })
    .filter(({ score }) => score.matched);
  return [...privateMatches, ...scopedMatches]
    .sort((left, right) => compareLexicalScores(left.score, right.score))
    .slice(0, MAX_RECALLED_MEMORIES)
    .map(({ entry }) => entry);
}

export { type AgentMemories, backgroundModel };
