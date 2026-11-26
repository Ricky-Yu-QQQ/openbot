import { randomUUID } from "node:crypto";
import { AGENT_MEMORY_CONTEXT_BUDGET_BYTES } from "@openbot/contracts/agent-memory-context";
import { type AgentSummary, agentMemoryEnabled, type ConversationMessage } from "@openbot/contracts/ipc";
import { createOpenBotLogger } from "@openbot/logging";
import { Cause, Effect, Exit, Option, Queue, Result, Schedule, Scope } from "effect";
import { withTransaction } from "../database/sqlite-transaction";
import type { OpenBotDatabase } from "../openbot-database";
import type { UserBrowsingLog } from "../user-browsing-log";
import type { AgentMemories, MemoryReviewBase } from "./agent-memories";
import { backgroundModel } from "./background-model";
import type { DirectModelConfig } from "./direct-model-generation";
import { type DreamHistoryExcerpt, type DreamHistorySource, retrieveDreamHistory } from "./dream-history-retrieval";
import { MemoryDreamFailed, runDreamPass } from "./dream-runner";
import { normalizeLexicalText } from "./lexical-search";
import { memoryChangesMessage } from "./memory-changes-message";
import {
  budgetDreamExchanges,
  type DreamContext,
  type DreamOperation,
  type DreamScopedMemory,
  dreamBrowsingEvidence,
  selectDreamMemories,
  selectDreamScopedMemories,
} from "./memory-dream-prompt";
import { MemoryDreamStore, type StoredDreamEvidence } from "./memory-dream-store";
import type { MemoryReviewOptions } from "./memory-review";
import { GenerationUsageLimitError, hasNativeToollessIsolation } from "./profile-generation";

const logger = createOpenBotLogger("memory-dreams");
const DEBOUNCE_MS = 15_000;
const REFRESH_POLL_MS = 60 * 60_000;
const RETRY_DELAY_MS = 2_000;
const ATTEMPT_TIMEOUT_MS = 90_000;
const TEMPORAL_AGENTS_PER_POLL = 4;
const EVIDENCE_SIDE_CHARACTERS = 8_000;

export { MemoryDreamFailed };

export interface MemoryDreamsOptions
  extends Pick<
    MemoryReviewOptions,
    "profileClients" | "listAgents" | "models" | "createProfileClient" | "usageObserver" | "redact" | "stopping"
  > {
  database: OpenBotDatabase;
  memories: Pick<AgentMemories, "reviewBase" | "applyDream">;
  memoryChanged(agentId: string): void;
  appendSystemMessage(agentId: string, threadId: string | null, message: ConversationMessage): void;
  browsing?: Pick<UserBrowsingLog, "pending" | "reviewed" | "forgetAgent">;
  scopedMemories?(agent: AgentSummary): readonly DreamScopedMemory[];
  historySource?: DreamHistorySource;
  directModel?: () => DirectModelConfig | null;
  enabled?(): boolean;
  debounceMs?: number;
  retryDelayMs?: number;
  pollMs?: number;
  now?(): number;
}

export interface MemoryDreamTurn {
  agentId: string;
  threadId: string | null;
  turnId: string;
  messages: readonly ConversationMessage[];
  occurredAt?: number;
}

export class MemoryDreams {
  readonly #store: MemoryDreamStore;
  #scope = Scope.makeUnsafe();
  #queue: Queue.Queue<void> | null = null;
  #temporalPending = false;
  #pollWake = false;

  constructor(readonly options: MemoryDreamsOptions) {
    this.#store = new MemoryDreamStore(options.database);
  }

  readonly start = Effect.fn("MemoryDreams.start")(function* (this: MemoryDreams) {
    if (this.#queue) return;
    const queue = yield* Queue.sliding<void>(1);
    if (this.#queue) return;
    this.#queue = queue;
    this.#temporalPending = true;
    this.#pollWake = true;
    yield* Queue.offer(queue, undefined);
    yield* Effect.forkIn(Effect.forever(this.#run(queue)), this.#scope);
    yield* Effect.sleep(this.options.pollMs ?? REFRESH_POLL_MS).pipe(
      Effect.andThen(
        Effect.sync(() => {
          this.#temporalPending = true;
          this.#pollWake = true;
        }),
      ),
      Effect.andThen(Queue.offer(queue, undefined)),
      Effect.forever,
      Effect.forkIn(this.#scope),
    );
  }).bind(this);

  readonly record = Effect.fn("MemoryDreams.record")(function* (this: MemoryDreams, turn: MemoryDreamTurn) {
    if (!this.#eligible(turn.agentId)) return;
    const userMessages = turn.messages.filter(humanMessage);
    const user = boundEvidence(this.options.redact(userMessages.map((message) => message.text).join("\n")));
    if (!user) return;
    const assistant = boundEvidence(
      this.options.redact(
        turn.messages
          .filter(answerMessage)
          .map((message) => message.text)
          .join("\n"),
      ),
    );
    const occurredAt = turn.occurredAt ?? Date.parse(userMessages[0]?.createdAt ?? "");
    yield* Effect.try(() =>
      this.#store.record(turn.agentId, turn.turnId, {
        threadId: turn.threadId,
        occurredAt: Number.isFinite(occurredAt) && occurredAt >= 0 ? Math.floor(occurredAt) : this.#now(),
        user,
        assistant,
      }),
    ).pipe(Effect.catch(() => Effect.sync(() => logger.warn("Could not save evidence for memory review."))));
    yield* this.#wake();
  }).bind(this);

  readonly forgetThread = Effect.fn("MemoryDreams.forgetThread")(function* (
    this: MemoryDreams,
    agentId: string,
    threadId: string | null,
  ) {
    yield* Effect.try(() => this.#store.forgetThread(agentId, threadId));
  }).bind(this);

  readonly forgetAgent = Effect.fn("MemoryDreams.forgetAgent")(function* (this: MemoryDreams, agentId: string) {
    yield* Effect.try(() => this.#store.forgetAgent(agentId));
    yield* this.options.browsing?.forgetAgent(agentId) ?? Effect.void;
  }).bind(this);

  readonly dispose = Effect.fn("MemoryDreams.dispose")(function* (this: MemoryDreams) {
    this.#queue = null;
    yield* Scope.close(this.#scope, Exit.void);
    this.#scope = Scope.makeUnsafe();
  }).bind(this);

  readonly #run = Effect.fn("MemoryDreams.run")(function* (this: MemoryDreams, queue: Queue.Queue<void>) {
    yield* Queue.take(queue);
    const delay = this.options.debounceMs ?? DEBOUNCE_MS;
    while (!this.#pollWake && Option.isSome(yield* Queue.take(queue).pipe(Effect.timeoutOption(delay)))) {}
    const temporal = this.#temporalPending;
    this.#temporalPending = false;
    this.#pollWake = false;
    yield* this.#sweep(temporal).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause)
          : Effect.sync(() => logger.warn("Could not complete a memory review pass.")),
      ),
    );
  }).bind(this);

  readonly #sweep = Effect.fn("MemoryDreams.sweep")(function* (this: MemoryDreams, temporal: boolean) {
    if (!this.#enabled()) return;
    const agents = this.options.listAgents().filter(agentMemoryEnabled);
    const byId = new Map(agents.map((agent) => [agent.id, agent]));
    const pending = new Map<string, boolean>();
    const ids = yield* Effect.try(() => this.#store.pendingAgents());
    for (const id of ids) if (byId.has(id)) pending.set(id, false);
    if (temporal) {
      let count = 0;
      for (const agent of agents) {
        if (count >= TEMPORAL_AGENTS_PER_POLL) break;
        if (
          yield* Effect.try(
            () =>
              this.#store.temporalDue(agent.id, this.#now()) &&
              this.options.memories.reviewBase(agent.id).memories.length > 0,
          )
        ) {
          pending.set(agent.id, true);
          count += 1;
        }
      }
    }
    for (const [id, refresh] of pending) {
      if (!this.#enabled()) return;
      const agent = byId.get(id);
      if (agent) yield* this.#review(agent, refresh);
    }
  }).bind(this);

  readonly #review = Effect.fn("MemoryDreams.review")(function* (
    this: MemoryDreams,
    agent: AgentSummary,
    temporal: boolean,
  ) {
    const options = this.options;
    const directConfig = options.directModel?.() ?? null;
    if (directConfig === null) {
      if (!hasNativeToollessIsolation({ provider: agent.provider })) return;
      if (!options.profileClients.hasSpare()) return yield* this.#reschedule(temporal);
    }
    const model = directConfig
      ? null
      : backgroundModel(agent, yield* options.models(agent).pipe(Effect.orElseSucceed(() => [])));
    if (!directConfig && !model) return;
    if (!this.#eligible(agent.id)) return;
    const entries = yield* Effect.try(() => this.#store.evidence(agent.id));
    const base = yield* Effect.try(() => options.memories.reviewBase(agent.id));
    if (entries.length === 0 && (!temporal || base.memories.length === 0)) return;
    const now = this.#now();
    const browsing = yield* options.browsing?.pending(agent.id) ?? Effect.succeed([]);
    const budgetedExchanges = budgetDreamExchanges(
      entries.map(({ id, occurredAt, user, assistant }) => ({ id, occurredAt, user, assistant })),
      options.redact,
    );
    const browsingEvidence = dreamBrowsingEvidence(browsing, options.redact);
    const queryText = [
      ...budgetedExchanges.flatMap((entry) => [entry.user, entry.assistant]),
      ...browsingEvidence.map((step) => `${step.site} ${step.path}`),
    ].join("\n");
    const currentMemories = selectDreamMemories(base, queryText, options.redact);
    const scopedMemories = selectDreamScopedMemories(options.scopedMemories?.(agent) ?? [], queryText, options.redact);
    const initialHistory = options.historySource
      ? retrieveDreamHistory({
          agent,
          source: options.historySource,
          queryText,
          excludeTexts: new Set(
            budgetedExchanges.flatMap((entry) => [
              normalizeLexicalText(entry.user),
              normalizeLexicalText(entry.assistant),
            ]),
          ),
          redact: options.redact,
          maxExcerpts: 4,
        })
      : [];
    const context: DreamContext = {
      today: new Date(now).toISOString().slice(0, 10),
      currentMemories,
      ...(scopedMemories.length > 0 ? { scopedMemories } : {}),
      newEvidence: budgetedExchanges,
      ...(initialHistory.length > 0
        ? {
            historyEvidence: initialHistory.map(({ id, occurredAt, author, text }) => ({
              id,
              occurredAt,
              author,
              text,
            })),
          }
        : {}),
      browsingEvidence,
      budget: {
        memoryCount: base.memories.length,
        memoryLimit: base.limit,
        essentialBytes: base.essentialBytes,
        essentialLimitBytes: AGENT_MEMORY_CONTEXT_BUDGET_BYTES,
      },
      allowClock: temporal,
    };
    const result = yield* runDreamPass({
      agent,
      base,
      context,
      initialHistory,
      ...(options.historySource ? { historySource: options.historySource } : {}),
      directConfig,
      model,
      profileClients: options.profileClients,
      models: options.models,
      createProfileClient: options.createProfileClient,
      usageObserver: options.usageObserver,
      redact: options.redact,
      eligible: () => this.#eligible(agent.id),
      checkEvidence: () => this.#checkEvidence(agent.id, entries),
    }).pipe(
      Effect.timeout(ATTEMPT_TIMEOUT_MS),
      Effect.retry({
        times: 2,
        schedule: Schedule.exponential(options.retryDelayMs ?? RETRY_DELAY_MS),
        while: (failure) =>
          !(failure instanceof GenerationUsageLimitError) &&
          !(
            failure instanceof MemoryDreamFailed &&
            (failure.reason === "deferred" || failure.reason === "unsupported-provider")
          ),
      }),
      Effect.result,
    );
    if (!this.#eligible(agent.id)) return;
    if (Result.isFailure(result)) {
      const failure = result.failure;
      if (failure instanceof GenerationUsageLimitError) return;
      if (failure instanceof MemoryDreamFailed && failure.reason === "unsupported-provider") return;
      if (failure instanceof MemoryDreamFailed && failure.reason === "deferred")
        return yield* this.#reschedule(temporal);
      logger.debug("A memory review produced no accepted proposal.", {
        reason: failure instanceof MemoryDreamFailed ? failure.reason : "generation-failed",
      });
    }
    const proposal = Result.isSuccess(result) ? result.success.operations : [];
    const historyEvidence = Result.isSuccess(result) ? result.success.historyEvidence : initialHistory;
    const commit = yield* Effect.try(() =>
      this.#finish(agent.id, entries, base, proposal, historyEvidence, now, temporal),
    );
    if (commit.outcome === "stale") return yield* this.#reschedule(temporal);
    if (commit.changed)
      yield* Effect.try(() => options.memoryChanged(agent.id)).pipe(
        Effect.catch(() => Effect.sync(() => logger.warn("Could not publish the updated memories."))),
      );
    const lastStep = browsing.at(-1);
    if (lastStep) yield* options.browsing?.reviewed(agent.id, lastStep.at) ?? Effect.void;
    const { message, target } = commit;
    if (message && target)
      yield* Effect.try(() => options.appendSystemMessage(agent.id, target.threadId, message)).pipe(
        Effect.catch(() => Effect.sync(() => logger.warn("Could not show the accepted memory changes."))),
      );
  }).bind(this);

  readonly #checkEvidence = Effect.fn("MemoryDreams.checkEvidence")(function* (
    this: MemoryDreams,
    agentId: string,
    evidence: readonly StoredDreamEvidence[],
  ) {
    if (
      !(yield* Effect.try({
        try: () => this.#store.stillPending(agentId, evidence),
        catch: () => new MemoryDreamFailed({ reason: "deferred" }),
      }))
    )
      return yield* new MemoryDreamFailed({ reason: "deferred" });
  }).bind(this);

  #finish(
    agentId: string,
    entries: readonly StoredDreamEvidence[],
    base: MemoryReviewBase,
    proposal: readonly DreamOperation[],
    historyEvidence: readonly DreamHistoryExcerpt[],
    now: number,
    temporal: boolean,
  ) {
    return withTransaction(this.options.database.connection, () => {
      if (!this.#store.stillPending(agentId, entries)) return { outcome: "stale" } as const;
      const cited = new Set(proposal.flatMap((operation) => operation.sourceEvidenceIds));
      const historySource = this.options.historySource;
      if (historySource) {
        for (const item of historyEvidence) {
          if (cited.has(item.id) && !historySource.stillExists(agentId, item.threadId, item.messageId)) {
            return { outcome: "stale" } as const;
          }
        }
      }
      const turnId = `memory-dream-${randomUUID()}`;
      const { outcome, changes } =
        proposal.length === 0
          ? { outcome: "committed" as const, changes: [] }
          : this.options.memories.applyDream(
              agentId,
              base,
              proposal.map(({ sourceEvidenceIds: _evidence, ...operation }) => operation),
              turnId,
            );
      if (outcome === "stale") return { outcome } as const;
      this.#store.finish(
        agentId,
        entries,
        temporal || (outcome === "committed" && proposal.length > 0) ? now : undefined,
      );
      const target =
        entries.findLast(({ id }) => cited.has(id)) ??
        (cited.size > 0 && historyEvidence.some(({ id }) => cited.has(id)) ? entries.at(-1) : undefined);
      const message =
        outcome === "committed" && target ? memoryChangesMessage(turnId, changes, this.options.redact) : null;
      return { outcome, message, target, changed: outcome === "committed" && changes.length > 0 };
    });
  }

  #enabled(): boolean {
    return !this.options.stopping() && (this.options.enabled?.() ?? true);
  }

  #eligible(agentId: string): boolean {
    if (!this.#enabled()) return false;
    const agent = this.options.listAgents().find(({ id }) => id === agentId);
    return !!agent && agentMemoryEnabled(agent);
  }

  #now(): number {
    return this.options.now?.() ?? Date.now();
  }

  #reschedule(temporal: boolean): Effect.Effect<void> {
    this.#temporalPending ||= temporal;
    return this.#wake();
  }

  #wake(): Effect.Effect<void> {
    return this.#queue ? Queue.offer(this.#queue, undefined).pipe(Effect.asVoid) : Effect.void;
  }
}

function boundEvidence(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= EVIDENCE_SIDE_CHARACTERS) return trimmed;
  const half = EVIDENCE_SIDE_CHARACTERS / 2;
  return `${trimmed.slice(0, half)}\n[...middle omitted...]\n${trimmed.slice(-half)}`;
}

function humanMessage(message: ConversationMessage): boolean {
  return message.author === "user" && (message.source === undefined || message.source === "user");
}

function answerMessage(message: ConversationMessage): boolean {
  return (
    message.author === "assistant" &&
    !message.senderAgentId &&
    (message.itemType === undefined || message.itemType === "agentMessage" || message.itemType === "final_answer")
  );
}
