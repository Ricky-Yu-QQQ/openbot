import { randomUUID } from "node:crypto";
import type { AgentSummary, ConversationMessage } from "@openbot/contracts/ipc";
import { redactSecrets } from "@openbot/logging";
import type { OpenBotDatabase } from "../openbot-database";
import { compareLexicalScores, normalizeLexicalText, scoreLexicalText, tokenizeLexicalQuery } from "./lexical-search";

export interface DreamHistoryExcerpt {
  readonly id: string;
  readonly threadId: string;
  readonly messageId: string;
  readonly occurredAt: number;
  readonly author: "user" | "assistant";
  readonly text: string;
}

export interface DreamHistorySource {
  eligibleThreadIds(agent: AgentSummary): readonly string[];
  readThread(agentId: string, threadId: string, limit: number): readonly ConversationMessage[];
  stillExists(agentId: string, threadId: string, messageId: string): boolean;
}

const DEFAULT_MAX_EXCERPTS = 4;
const DEFAULT_MAX_CHARS = 1_200;
const DEFAULT_MAX_THREADS = 6;
const DEFAULT_MESSAGES_PER_THREAD = 40;
const DEFAULT_READ_LIMIT = 6;

export function createDatabaseDreamHistorySource(
  database: OpenBotDatabase,
  sideThreadIds: (agentId: string, limit: number) => readonly string[],
): DreamHistorySource {
  return {
    eligibleThreadIds: (agent) => [
      ...new Set(
        [agent.threadId, ...sideThreadIds(agent.id, DEFAULT_MAX_THREADS)].filter((id): id is string => Boolean(id)),
      ),
    ],
    readThread: (agentId, threadId, limit) => {
      try {
        return database
          .readAgentHistory(agentId, threadId, { acrossResets: false, limit })
          .messages.map((entry) => entry.message)
          .filter(eligibleDreamHistoryMessage)
          .reverse();
      } catch {
        return [];
      }
    },
    stillExists: (agentId, threadId, messageId) => {
      try {
        return (
          database.readAgentHistory(agentId, threadId, {
            messageId,
            acrossResets: false,
            limit: 1,
          }).messages.length === 1
        );
      } catch {
        return false;
      }
    },
  };
}

export function retrieveDreamHistory(options: {
  agent: AgentSummary;
  source: DreamHistorySource;
  queryText: string;
  excludeTexts?: ReadonlySet<string>;
  redact(text: string): string;
  maxExcerpts?: number;
  maxCharsPerExcerpt?: number;
  maxThreads?: number;
  messagesPerThread?: number;
}): DreamHistoryExcerpt[] {
  const tokens = tokenizeLexicalQuery(options.queryText);
  if (tokens.matchTokens.length === 0) return [];
  const maxThreads = options.maxThreads ?? DEFAULT_MAX_THREADS;
  const messagesPerThread = options.messagesPerThread ?? DEFAULT_MESSAGES_PER_THREAD;
  const maxExcerpts = options.maxExcerpts ?? DEFAULT_MAX_EXCERPTS;
  const maxChars = options.maxCharsPerExcerpt ?? DEFAULT_MAX_CHARS;

  const threadIds = options.source.eligibleThreadIds(options.agent).slice(0, maxThreads);
  const candidates: Array<{
    excerpt: DreamHistoryExcerpt;
    score: ReturnType<typeof scoreLexicalText>;
  }> = [];
  const seenKeys = new Set<string>();

  for (const threadId of threadIds) {
    for (const message of options.source.readThread(options.agent.id, threadId, messagesPerThread)) {
      const redacted = options.redact(redactSecrets(message.text)).trim();
      if (!redacted) continue;
      const normalized = normalizeLexicalText(redacted);
      if (options.excludeTexts?.has(normalized)) continue;
      const dedupeKey = `${threadId}:${message.id}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      const score = scoreLexicalText(redacted, tokens);
      if (!score.matched) continue;
      const parsedTime = Date.parse(message.createdAt);
      candidates.push({
        score,
        excerpt: {
          id: `hist:${randomUUID()}`,
          threadId,
          messageId: message.id,
          occurredAt: Number.isFinite(parsedTime) ? Math.floor(parsedTime) : 0,
          author: message.author === "user" ? "user" : "assistant",
          text: boundExcerpt(redacted, maxChars),
        },
      });
    }
  }

  return candidates
    .sort(
      (left, right) =>
        compareLexicalScores(left.score, right.score) ||
        right.excerpt.occurredAt - left.excerpt.occurredAt ||
        left.excerpt.messageId.localeCompare(right.excerpt.messageId),
    )
    .slice(0, maxExcerpts)
    .map((candidate) => candidate.excerpt);
}

export function readDreamHistoryThread(options: {
  agent: AgentSummary;
  source: DreamHistorySource;
  threadId: string;
  redact(text: string): string;
  limit?: number;
  maxCharsPerExcerpt?: number;
}): DreamHistoryExcerpt[] {
  if (!options.source.eligibleThreadIds(options.agent).includes(options.threadId)) return [];
  const limit = options.limit ?? DEFAULT_READ_LIMIT;
  const maxChars = options.maxCharsPerExcerpt ?? DEFAULT_MAX_CHARS;
  const excerpts: DreamHistoryExcerpt[] = [];
  for (const message of options.source.readThread(options.agent.id, options.threadId, limit)) {
    const redacted = options.redact(redactSecrets(message.text)).trim();
    if (!redacted) continue;
    const parsedTime = Date.parse(message.createdAt);
    excerpts.push({
      id: `hist:${randomUUID()}`,
      threadId: options.threadId,
      messageId: message.id,
      occurredAt: Number.isFinite(parsedTime) ? Math.floor(parsedTime) : 0,
      author: message.author === "user" ? "user" : "assistant",
      text: boundExcerpt(redacted, maxChars),
    });
  }
  return excerpts;
}

function eligibleDreamHistoryMessage(message: ConversationMessage): boolean {
  if (message.author === "user") return message.source === undefined || message.source === "user";
  return (
    message.author === "assistant" &&
    !message.senderAgentId &&
    (message.itemType === undefined || message.itemType === "agentMessage" || message.itemType === "final_answer")
  );
}

function boundExcerpt(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = "\n[...middle omitted...]\n";
  if (maxChars <= marker.length + 2) return text.slice(0, Math.max(0, maxChars));
  const half = Math.floor((maxChars - marker.length) / 2);
  return `${text.slice(0, half)}${marker}${text.slice(-half)}`;
}
