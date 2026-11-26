import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  AGENT_PROVIDERS,
  type AgentEvent,
  CONVERSATION_MEMORY_CHANGES_ITEM_TYPE,
  type SkillConversationEvent,
  type SkillLearningMode,
} from "@openbot/contracts/ipc";
import { Effect } from "effect";
import type { MemoryReviewOperation } from "../src/backend/agent/memory-dream-prompt";
import type { LearnedSkillDraft, SkillLearner } from "../src/backend/agent/skill-learning";
import type { LocalSkillTools } from "../src/backend/agent/skill-tools";
import type { AgentBrowserHost } from "../src/backend/agent/turn-lifecycle";

const OUT = resolve(import.meta.dirname, "../.openbot-build/memory-review-e2e");
const root = await mkdtemp(join(tmpdir(), "openbot-memory-review-"));
const userData = join(root, "user-data");
const home = join(root, "home");
const fakeCodex = join(root, "codex");
const fakeLog = join(root, "codex.jsonl");
const controlPath = join(root, "control.json");
const dreamPath = join(root, "dream.json");
const REVIEW_MARKER = "You review completed chats for reusable skills.";
const PROPOSAL_MARKER = "<<OPENBOT_MEMORY_DREAM_PROPOSAL>>";
const VERIFICATION_MARKER = "<<OPENBOT_MEMORY_DREAM_VERIFICATION>>";
const WRITER_MARKER = "You keep the skills of the agent";
const writerPath = join(root, "writer.json");
const SECRET = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
const IDLE_MS = 1_500;
const DREAM_DEBOUNCE_MS = 750;
const LOCAL_SKILL_ID = "local-skill-00000000-0000-4000-8000-000000000001";
const REVIEW_SKILLS = [
  { skillId: LOCAL_SKILL_ID, name: "Release notes", description: "How the user wants release notes." },
  { skillId: "docs-style", name: "Docs style", description: "A Marketplace skill." },
];

process.env.HOME = home;
process.env.CODEX_HOME = join(home, ".codex");
process.env.OPENBOT_CODEX_PATH = fakeCodex;
mkdirSync(home, { recursive: true });

const { AgentService } = await import("../src/backend/agent-service");
const { AgentStore } = await import("../src/backend/agent-store");
const { runCauseEffect } = await import("../src/backend/effect-boundary");
const { MailboxStore } = await import("../src/backend/mailbox-store");
const { USER_BROWSING_RETENTION_MS, UserBrowsingLog } = await import("../src/backend/user-browsing-log");
const { OpenBotDatabase } = await import("../src/backend/openbot-database");

interface FakeCall {
  tool: "remember" | "search_memories" | "revise_skill";
  arguments: Record<string, string | number>;
}

const calls = (...items: FakeCall[]) => `<<CALLS${JSON.stringify(items)}CALLS>>`;

const FAKE_CODEX = `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.160.1\\n");
  process.exit(0);
}
const LOG = ${JSON.stringify(fakeLog)};
const CONTROL = ${JSON.stringify(controlPath)};
const DREAM = ${JSON.stringify(dreamPath)};
const config = { config: { mcp_servers: {} }, layers: [{ name: { type: "user", file: "/fake/.codex/config.toml", profile: null }, version: "1", config: { mcp_servers: {} } }] };
let buffer = "";
let threads = 0;
let turns = 0;
const waiting = new Map();
const sessionSettings = new Map();
process.stdout.on("error", (error) => {
  if (error.code === "EPIPE") process.exit(0);
  throw error;
});
const log = (entry) => fs.appendFileSync(LOG, JSON.stringify(entry) + "\\n");
const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const finish = (turn, text) => {
  const item = { type: "agentMessage", id: "message-" + turn.turnId, text, phase: "final_answer" };
  write({ method: "item/completed", params: { threadId: turn.threadId, turnId: turn.turnId, item } });
  write({ method: "turn/completed", params: { threadId: turn.threadId, turn: { id: turn.turnId, status: "completed" } } });
};
const callNext = (turn) => {
  const call = turn.calls.shift();
  if (!call) return setTimeout(() => finish(turn, "Done."), 5);
  const id = "tool-" + turn.turnId + "-" + turn.calls.length;
  waiting.set(id, turn);
  write({ id, method: "item/tool/call", params: { threadId: turn.threadId, turnId: turn.turnId, callId: "call-" + id, namespace: "openbot", tool: call.tool, arguments: call.arguments } });
};
const answer = (message) => {
  const params = message.params || {};
  switch (message.method) {
    case "initialize": return write({ id: message.id, result: {} });
    case "account/read": return write({ id: message.id, result: { account: { type: "chatgpt", email: "codex@example.com" } } });
    case "account/rateLimits/read": return write({ id: message.id, result: { rateLimits: { limitId: "codex", primary: null, secondary: null }, rateLimitsByLimitId: null } });
    case "model/list": return write({ id: message.id, result: { data: [
      { model: "gpt-6-luna", displayName: "GPT-6 Luna" },
      { model: "gpt-6-astra", displayName: "GPT-6 Astra" },
      { model: "gpt-6-unpriced", displayName: "GPT-6 Unpriced" },
    ] } });
    case "plugin/list": return write({ id: message.id, result: { marketplaces: [] } });
    case "config/read": return write({ id: message.id, result: config });
    case "config/batchWrite": return write({ id: message.id, result: {} });
    case "thread/name/set": return write({ id: message.id, result: {} });
    case "thread/start": {
      const threadId = "thread-" + process.pid + "-" + (++threads);
      sessionSettings.set(threadId, params);
      return write({ id: message.id, result: { thread: { id: threadId, turns: [] } } });
    }
    case "thread/resume": return write({ id: message.id, result: { thread: { id: params.threadId, turns: [] } } });
    case "thread/unsubscribe": return write({ id: message.id, result: { status: "Unsubscribed" } });
    case "thread/turns/list":
    case "thread/items/list": return write({ id: message.id, result: { data: [], nextCursor: null } });
    case "thread/read": return write({ id: message.id, result: { thread: { id: params.threadId, turns: [] } } });
    case "turn/start": {
      const turnId = "turn-" + process.pid + "-" + (++turns);
      const text = (params.input || []).map((item) => item.text || "").join("\\n");
      write({ id: message.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
      write({ method: "turn/started", params: { threadId: params.threadId, turn: { id: turnId } } });
      const turn = { threadId: params.threadId, turnId, calls: [] };
      const proposal = text.startsWith(${JSON.stringify(PROPOSAL_MARKER)});
      const verification = text.startsWith(${JSON.stringify(VERIFICATION_MARKER)});
      if (proposal || verification) {
        const dream = JSON.parse(fs.readFileSync(DREAM, "utf8"));
        const input = JSON.parse(text.split("<dream_input>\\n")[1].split("\\n</dream_input>")[0]);
        const settings = sessionSettings.get(params.threadId);
        log({
          method: proposal ? "proposal" : "verification",
          text,
          model: params.model,
          threadId: params.threadId,
          ephemeral: settings.ephemeral,
          tools: settings.dynamicTools,
        });
        const matches = !dream.match || JSON.stringify(input).includes(dream.match);
        const operations = matches ? dream.operations.map((operation) => ({
          ...operation,
          sourceEvidenceIds: (operation.sourceEvidenceIds || ["$latest"]).map((id) =>
            id === "$latest" ? (input.newEvidence.at(-1)?.id || "missing-turn") :
            id === "$browser" ? (input.browsingEvidence[0]?.id || "missing-browser-step") : id),
        })) : [];
        const output = proposal
          ? (matches && dream.invalidOutput ? dream.invalidOutput : JSON.stringify({operations}))
          : JSON.stringify(dream.verification);
        return setTimeout(() => finish(turn, output), (proposal ? dream.proposalDelayMs : dream.verificationDelayMs) || 5);
      }
      if (text.includes(${JSON.stringify(WRITER_MARKER)})) {
        log({ method: "writer", text, model: params.model });
        return setTimeout(() => finish(turn, JSON.parse(fs.readFileSync(${JSON.stringify(writerPath)}, "utf8")).answer), 5);
      }
      if (text.includes(${JSON.stringify(REVIEW_MARKER)})) {
        const control = JSON.parse(fs.readFileSync(CONTROL, "utf8"));
        log({ method: "review", text, model: params.model });
        return setTimeout(() => finish(turn, control.answer), control.delayMs || 5);
      }
      const named = /<<CALLS([\\s\\S]*?)CALLS>>/.exec(text.split("--- current message ---").at(-1));
      turn.calls = named ? JSON.parse(named[1]) : [];
      log({ method: "turn", text });
      return callNext(turn);
    }
    case "turn/interrupt": {
      write({ id: message.id, result: {} });
      return write({ method: "turn/completed", params: { threadId: params.threadId, turn: { id: params.turnId, status: "interrupted" } } });
    }
    default:
      return write({ id: message.id, error: { code: -32601, message: "Method not found: " + message.method } });
  }
};
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf("\\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line) {
      const message = JSON.parse(line);
      if (message.method && message.id !== undefined) answer(message);
      else if (!message.method && waiting.has(message.id)) {
        const turn = waiting.get(message.id);
        waiting.delete(message.id);
        log({ method: "toolResult", result: message.result });
        callNext(turn);
      }
    }
    newline = buffer.indexOf("\\n");
  }
});
`;

const report: {
  checks: { name: string; passed: boolean; detail?: unknown }[];
  passed: boolean;
  checkedAt?: string;
  error?: string;
} = { checks: [], passed: false };

const unused = () => Effect.die(new Error("Not used by this check."));
const LOCAL_SKILL_TOOLS: LocalSkillTools = {
  create: unused,
  revise: () =>
    Effect.succeed({
      id: LOCAL_SKILL_ID,
      slug: "release-notes",
      name: "Release notes",
      description: "How the user wants release notes.",
      category: "other",
      creatorName: "",
      version: 2,
      installs: 0,
      featured: false,
      iconUrl: null,
      updatedAt: new Date().toISOString(),
      versionId: `${LOCAL_SKILL_ID}:2`,
      bundleSha256: "0".repeat(64),
      files: ["SKILL.md"],
      instructions: "How the user wants release notes.",
    }),
  list: unused,
  get: unused,
  install: unused,
  listInstalled: unused,
  setEnabled: unused,
  uninstall: unused,
};

const LEARNED_SKILL_ID = "local-skill-00000000-0000-4000-8000-000000000002";
const learned: { agentId: string; draft: LearnedSkillDraft }[] = [];
let saveFails = false;
let localSkillInstructions = "Write release notes as a short list.";
const SKILL_LEARNER: SkillLearner = {
  read: (skillId) =>
    skillId === LOCAL_SKILL_ID
      ? Effect.succeed({
          description: "How the user wants release notes.",
          instructions: localSkillInstructions,
          revision: 1,
        })
      : Effect.fail(new Error("No such skill.")),
  save: (agentId, draft) =>
    saveFails
      ? Effect.fail(new Error("The install failed."))
      : Effect.sync((): SkillConversationEvent => {
          learned.push({ agentId, draft });
          return draft.action === "create"
            ? { action: "created", skillId: LEARNED_SKILL_ID, revision: 1, skillName: draft.name }
            : { action: "revised", skillId: draft.skillId, revision: 2, skillName: "Release notes" };
        }),
};

const browser: AgentBrowserHost = {
  listTabs: () => [],
  toolCanUseTab: () => false,
  beginTakeover: unused,
  endTakeover: () => {},
  resolveUploadTarget: unused,
  handleDynamicTool: unused,
  userControlTabFor: () => null,
  awaitUserControlRelease: unused,
  onChanged: () => () => {},
  onControlChanged: () => () => {},
  onDocumentChanged: () => () => {},
  clearControls: () => {},
  endControl: () => {},
  close: () => Effect.void,
  clearAgentSession: () => Effect.void,
  shareTab: () => undefined,
  unshareThread: () => undefined,
  agentTab: () => null,
};

async function waitFor<T>(label: string, read: () => T | null | undefined | false, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
    await new Promise((done) => setTimeout(done, 25));
  }
}

interface ProviderLogEntry {
  method: string;
  text: string;
  model: string;
  result: unknown;
  threadId?: string;
  ephemeral?: boolean;
  tools?: unknown[];
}

function logged(method: string): ProviderLogEntry[] {
  let text = "";
  try {
    text = readFileSync(fakeLog, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .slice(0, -1)
    .filter(Boolean)
    .map((line): ProviderLogEntry => JSON.parse(line))
    .filter((entry) => entry.method === method);
}

function writers(): string[] {
  return logged("writer").map((entry) => entry.text);
}

function writer(answer: unknown) {
  writeFileSync(writerPath, JSON.stringify({ answer: typeof answer === "string" ? answer : JSON.stringify(answer) }));
}

function reviews(): string[] {
  return logged("review").map((entry) => entry.text);
}

function control(answer: unknown, delayMs = 5) {
  writeFileSync(
    controlPath,
    JSON.stringify({ answer: typeof answer === "string" ? answer : JSON.stringify(answer), delayMs }),
  );
}

interface DreamFixture {
  operations?: (MemoryReviewOperation & { sourceEvidenceIds?: string[] })[];
  verification?: { approved: boolean; extra?: boolean };
  match?: string;
  invalidOutput?: string;
  proposalDelayMs?: number;
  verificationDelayMs?: number;
}

function dream(fixture: DreamFixture = {}) {
  writeFileSync(dreamPath, JSON.stringify({ operations: [], verification: { approved: true }, ...fixture }));
}

interface DreamInput {
  newEvidence: { id: string; occurredAt: number; user: string; assistant: string }[];
  currentMemories: { id: string; text: string; explicit: boolean; site?: string }[];
  browsingEvidence: { id: string; site: string }[];
  allowClock: boolean;
}

function dreamInput(entry: ProviderLogEntry): DreamInput {
  const json = entry.text.split("<dream_input>\n")[1]?.split("\n</dream_input>")[0];
  assert.ok(json, "The dream has context.");
  return JSON.parse(json);
}

function proposals(phrase: string) {
  return logged("proposal").filter((entry) => entry.text.includes(phrase));
}

function verifications(phrase: string) {
  return logged("verification").filter((entry) => entry.text.includes(phrase));
}

async function check(name: string, run: () => Promise<unknown>) {
  const detail = await run();
  report.checks.push({ name, passed: true, detail });
}

await writeFile(fakeCodex, FAKE_CODEX, { mode: 0o755 });
dream();
control({ operations: [] });
writer("Not JSON.");
let reviewInterval = 20;
let skillLearningMode: SkillLearningMode = "ask";
let skillsFull = false;
const events: AgentEvent[] = [];
const browsingFile = join(userData, "openbot-browsing-steps-v1.json");
let browsingNow = Date.now();
const userBrowsing = new UserBrowsingLog(browsingFile, () => browsingNow);

function open() {
  const database = new OpenBotDatabase(userData);
  const store = new AgentStore(userData, home, database);
  const mailbox = new MailboxStore(userData, store.sharedRoot, store.database);
  const service = new AgentService({
    store,
    mailbox,
    browser,
    preferredProvider: "codex",
    memoryReviewIdleMs: IDLE_MS,
    memoryReviewInterval: () => reviewInterval,
    memoryDreamDebounceMs: DREAM_DEBOUNCE_MS,
    memoryDreamRetryDelayMs: 20,
    reviewSkills: () => Effect.succeed(REVIEW_SKILLS),
    reviewSkillsFull: () => Effect.succeed(skillsFull),
    localSkillTools: () => LOCAL_SKILL_TOOLS,
    skillLearning: () => skillLearningMode,
    skillLearner: () => SKILL_LEARNER,
    userBrowsing,
    offProviders: AGENT_PROVIDERS.filter((provider) => provider !== "codex"),
  });
  service.on("event", (event) => events.push(event));
  return { database, store, mailbox, service };
}
let { database, store, mailbox, service } = open();
async function restart(edit?: () => void) {
  await runCauseEffect(service.stop());
  database.close();
  edit?.();
  ({ database, store, mailbox, service } = open());
  await runCauseEffect(service.initialize());
}

const ended = (status: string | undefined) =>
  status === "completed" || status === "failed" || status === "interrupted" || status === "cancelled";

async function createAgent(name: string, model?: string) {
  const agent = await runCauseEffect(
    service.createAgent({
      name,
      description: "Checks the background memory review.",
      avatarSeed: name.toLowerCase().replace(/[^a-z0-9]+/gu, "-"),
      avatarHue: null,
      ...(model ? { provider: "codex" as const, model } : {}),
      initialMessage: "Hello.",
    }),
  );
  await waitFor(`${name}'s first turn`, () =>
    service.listQueue(agent.id).deliveries.every((delivery) => ended(delivery.status)),
  );
  return agent;
}

async function send(agentId: string, text: string, taskId?: string) {
  const receipt = await runCauseEffect(
    service.sendMessage({ agentId, text, attachmentDraftIds: [], ...(taskId ? { taskId } : {}) }),
  );
  const deliveryId = receipt.deliveries[0]?.id;
  assert.ok(deliveryId, "The message has a delivery.");
  const status = await waitFor(`"${text}" to end`, () => {
    const value = mailbox.getDelivery(deliveryId)?.delivery.status;
    return ended(value) ? value : null;
  });
  assert.equal(status, "completed", `"${text}" completes.`);
}

async function startTask(agentId: string, text: string) {
  const since = events.length;
  const task = await runCauseEffect(service.startTask({ agentId, text }));
  await waitFor(`"${text}" to end`, () =>
    events.slice(since).some((event) => event.type === "thread-turn-completed" && event.taskId === task.id),
  );
  assert.ok(
    service.readTask(agentId, task.id).messages.some((message) => message.text === "Done."),
    `"${text}" has its answer.`,
  );
  return task;
}

async function chat(agentId: string, count: number, prefix: string) {
  for (let index = 1; index <= count; index += 1) await send(agentId, `${prefix} message ${index}.`);
}

async function reviewed(count: number) {
  await waitFor(`review ${count}`, () => reviews().length >= count);
  assert.equal(reviews().length, count, "No other review started.");
}

function memoryLines(agentId: string, sideThreadId?: string) {
  const threadId = sideThreadId ?? store.list().find((agent) => agent.id === agentId)?.threadId ?? null;
  return database
    .readConversation(agentId, threadId)
    .messages.filter(
      (message) =>
        message.itemType === CONVERSATION_MEMORY_CHANGES_ITEM_TYPE && message.turnId?.startsWith("memory-dream-"),
    );
}

function suggestionLines(agentId: string) {
  const threadId = store.list().find((agent) => agent.id === agentId)?.threadId ?? null;
  return database
    .readConversation(agentId, threadId)
    .messages.filter((message) => message.itemType?.startsWith("skill-suggestion:"));
}

function learnedLines(agentId: string) {
  const threadId = store.list().find((agent) => agent.id === agentId)?.threadId ?? null;
  return database
    .readConversation(agentId, threadId)
    .messages.filter(
      (message) => message.itemType?.startsWith("skill-event:") && message.turnId?.startsWith("memory-review-"),
    );
}

function turnPrompt(text: string) {
  return logged("turn").find((entry) => entry.text.includes(text))?.text ?? "";
}

function pendingEvidence(agentId: string): number {
  return Number(
    database.connection
      .prepare("SELECT COUNT(*) AS count FROM agent_memory_dream_evidence WHERE agent_id = ?")
      .get(agentId)?.count,
  );
}

function errorsFor(agentId: string, since: number) {
  return events.slice(since).filter((event) => event.type === "error" && event.agentId === agentId);
}

const settle = () => new Promise((done) => setTimeout(done, 200));
const pause = () => new Promise((done) => setTimeout(done, IDLE_MS + 500));

try {
  await runCauseEffect(service.initialize());

  skillLearningMode = "off";
  const first = await createAgent("Dreamer");
  await check("after the quiet window, the two sessions use the same twelve bounded exchanges", async () => {
    const fact = "The user prefers green tea.";
    dream({
      match: "Batch 13 confirmed",
      operations: [{ type: "add", text: fact, inclusion: "essential" }],
    });
    await send(first.id, "Batch 1 is too old.");
    await send(first.id, `Batch 2 protects my key ${SECRET}.`);
    for (let index = 3; index < 13; index += 1) await send(first.id, `Batch ${index}.`);
    await send(first.id, `Batch 13 confirmed ${"x".repeat(9_000)} I always drink green tea.`);
    assert.equal(proposals("Batch 13 confirmed").length, 0, "The quiet window has not ended.");
    await waitFor("a proposal", () => proposals("Batch 13 confirmed")[0]);
    const proposal = proposals("Batch 13 confirmed")[0];
    assert.ok(proposal);
    const input = dreamInput(proposal);
    assert.equal(input.newEvidence.length, 12);
    assert.match(input.newEvidence[0]?.user ?? "", /^Batch 2/u);
    assert.match(input.newEvidence.at(-1)?.user ?? "", /middle omitted.*green tea\./su);
    assert.equal(input.newEvidence.at(-1)?.assistant, "Done.");
    assert.ok(!proposal.text.includes(SECRET), "The proposal has no secret.");
    assert.ok(input.newEvidence.every(({ id }) => /^[0-9a-f-]{36}$/u.test(id)));
    await waitFor("an independent verification", () => verifications("Batch 13 confirmed")[0]);
    const verification = verifications("Batch 13 confirmed")[0];
    assert.ok(verification);
    assert.notEqual(proposal.threadId, verification.threadId);
    assert.equal(proposal.ephemeral, true);
    assert.equal(verification.ephemeral, true);
    assert.deepEqual(proposal.tools, []);
    assert.deepEqual(verification.tools, []);
    assert.ok(dreamInput(verification).newEvidence.length < input.newEvidence.length);
    assert.deepEqual(dreamInput(verification).newEvidence, [input.newEvidence.at(-1)]);
    await waitFor("one committed change card", () => memoryLines(first.id)[0]);
    assert.equal(service.listMemories(first.id).find((entry) => entry.text === fact)?.origin, "automatic");
    assert.equal(memoryLines(first.id).length, 1);
    assert.equal(reviews().length, 0, "Skill learning is off.");
    return { evidenceCount: input.newEvidence.length };
  });

  await check("bad JSON, unknown evidence and rejected approval retry without writing", async () => {
    const before = service.listMemories(first.id).length;
    const add = {
      type: "add",
      text: "A fact never accepted.",
      inclusion: "searchable",
    } satisfies MemoryReviewOperation;
    const cases: { phrase: string; fixture: DreamFixture; verifies: number }[] = [
      { phrase: "Malformed dream proposal.", fixture: { invalidOutput: "No JSON." }, verifies: 0 },
      {
        phrase: "Invented dream evidence.",
        fixture: { operations: [{ ...add, sourceEvidenceIds: ["invented"] }] },
        verifies: 0,
      },
      {
        phrase: "Verifier refuses the batch.",
        fixture: { operations: [add], verification: { approved: false } },
        verifies: 3,
      },
      {
        phrase: "Verifier returns an extra field.",
        fixture: { operations: [add], verification: { approved: true, extra: true } },
        verifies: 3,
      },
    ];
    for (const { phrase, fixture, verifies } of cases) {
      dream({ match: phrase, ...fixture });
      await send(first.id, phrase);
      await waitFor("three attempts", () => proposals(phrase).length === 3);
      await waitFor("the batch to be consumed", () => pendingEvidence(first.id) === 0);
      assert.equal(verifications(phrase).length, verifies);
      assert.equal(service.listMemories(first.id).length, before);
    }
    assert.equal(memoryLines(first.id).length, 1, "The rejected batches have no card.");
    dream();
    return { cases: cases.length };
  });

  await check("an empty proposal skips review and the smaller priced model is used", async () => {
    dream();
    const large = await createAgent("Large", "gpt-6-astra");
    await send(large.id, "Dream on a cheaper model.");
    const unpriced = await createAgent("Unpriced", "gpt-6-unpriced");
    await send(unpriced.id, "Dream on an unpriced model.");
    const a = await waitFor("the large agent's proposal", () => proposals("Dream on a cheaper model.")[0]);
    const b = await waitFor("the unpriced agent's proposal", () => proposals("Dream on an unpriced model.")[0]);
    await waitFor(
      "both empty batches to be consumed",
      () => pendingEvidence(large.id) + pendingEvidence(unpriced.id) === 0,
    );
    assert.deepEqual([a.model, b.model], ["gpt-6-luna", "gpt-6-unpriced"]);
    assert.equal(verifications("Dream on a cheaper model.").length, 0);
    assert.equal(verifications("Dream on an unpriced model.").length, 0);
    return { models: [a.model, b.model] };
  });

  await check("a protected target rejects the whole batch and a forgotten fact cannot return", async () => {
    const manual = service.createMemory({ agentId: first.id, text: "My cat is called Miso." });
    const explicitText = "The user's dog is named Rex.";
    await send(first.id, `Save my dog’s name. ${calls({ tool: "remember", arguments: { text: explicitText } })}`);
    const explicit = service.listMemories(first.id).find((entry) => entry.text === explicitText);
    assert.ok(explicit);
    const add = {
      type: "add",
      text: "The user hikes weekly.",
      inclusion: "searchable",
    } satisfies MemoryReviewOperation;
    const protectedCases = [
      { phrase: "Attempt to remove a direct memory.", target: explicit.id },
      { phrase: "Attempt to remove a manual memory.", target: manual.id },
    ];
    for (const { phrase, target } of protectedCases) {
      dream({
        match: phrase,
        operations: [add, { type: "forget", memoryId: target }],
      });
      await send(first.id, phrase);
      await waitFor(
        "the protected batch to finish",
        () => proposals(phrase).length === 3 && pendingEvidence(first.id) === 0,
      );
      const latest = proposals(phrase).at(-1);
      assert.ok(latest);
      assert.equal(dreamInput(latest).currentMemories.find((entry) => entry.id === target)?.explicit, true);
      assert.equal(verifications(phrase).length, 0);
      assert.ok(!service.listMemories(first.id).some((entry) => entry.text === add.text));
      assert.ok(service.listMemories(first.id).some((entry) => entry.id === target));
    }
    const tea = service.listMemories(first.id).find((entry) => entry.text === "The user prefers green tea.");
    assert.ok(tea);
    service.deleteMemory({ agentId: first.id, memoryId: tea.id });
    const phrase = "Talk about a tea memory that was deleted.";
    dream({
      match: phrase,
      operations: [{ type: "add", text: "THE USER   PREFERS GREEN TEA.", inclusion: "essential" }],
    });
    await send(first.id, phrase);
    await waitFor(
      "the tombstoned proposal to finish",
      () => verifications(phrase).length === 1 && pendingEvidence(first.id) === 0,
    );
    assert.ok(!service.listMemories(first.id).some((entry) => /green\s+tea/iu.test(entry.text)));
    assert.equal(memoryLines(first.id).length, 1);
    dream();
    return { protected: protectedCases.length };
  });

  await check("a concurrent edit retries against the new snapshot with the same evidence", async () => {
    const phrase = "This exchange will race a manual edit.";
    const fact = "The user enjoys rowing.";
    dream({
      match: phrase,
      verificationDelayMs: 450,
      operations: [{ type: "add", text: fact, inclusion: "searchable" }],
    });
    await send(first.id, phrase);
    const verification = await waitFor("the first verification", () => verifications(phrase)[0]);
    service.createMemory({ agentId: first.id, text: "The user added a private note during verification." });
    const second = await waitFor("a proposal against the fresh snapshot", () => proposals(phrase)[1]);
    assert.deepEqual(dreamInput(second).newEvidence, dreamInput(verification).newEvidence);
    assert.ok(second.text.includes("The user added a private note during verification."));
    await waitFor("the fact after the retry", () =>
      service.listMemories(first.id).find((entry) => entry.text === fact),
    );
    assert.equal(service.listMemories(first.id).filter((entry) => entry.text === fact).length, 1);
    await waitFor("the second change card", () => memoryLines(first.id).length === 2);
    dream();
    return { retries: proposals(phrase).length };
  });

  await check("closed side threads keep evidence and show changes in that thread", async () => {
    const agent = await createAgent("Tasks");
    const phrase = "I keep project notes in Obsidian.";
    const fact = "The user keeps project notes in Obsidian.";
    dream({
      match: phrase,
      operations: [{ type: "add", text: fact, inclusion: "searchable" }],
    });
    const task = await startTask(agent.id, phrase);
    await runCauseEffect(service.closeTask({ agentId: agent.id, taskId: task.id }));
    await waitFor("the side thread memory card", () => memoryLines(agent.id, task.threadId).length === 1);
    assert.equal(memoryLines(agent.id).length, 0);
    assert.ok(service.listMemories(agent.id).some((entry) => entry.text === fact));
    dream();
    return { thread: task.threadId };
  });

  await check("deleting a side thread or agent during verification cancels its writes", async () => {
    const agent = await createAgent("Delete evidence");
    const phrase = "Remember this from a deleted side thread.";
    const fact = "The user's side-thread secret was forgotten.";
    dream({
      match: phrase,
      verificationDelayMs: 500,
      operations: [{ type: "add", text: fact, inclusion: "searchable" }],
    });
    const task = await startTask(agent.id, phrase);
    await waitFor("side-thread verification", () => verifications(phrase)[0]);
    await runCauseEffect(service.deleteTask({ agentId: agent.id, taskId: task.id }));
    await waitFor("the side evidence to be deleted", () => pendingEvidence(agent.id) === 0);
    const deleting = await createAgent("Delete agent");
    const otherPhrase = "Remember this from a deleted agent.";
    dream({
      match: otherPhrase,
      verificationDelayMs: 500,
      operations: [{ type: "add", text: fact, inclusion: "searchable" }],
    });
    const since = events.length;
    await send(deleting.id, otherPhrase);
    await waitFor("agent verification", () => verifications(otherPhrase)[0]);
    await runCauseEffect(service.deleteAgent(deleting.id));
    assert.equal(pendingEvidence(deleting.id), 0);
    assert.ok(!service.listMemories(agent.id).some((entry) => entry.text === fact));
    assert.equal(errorsFor(deleting.id, since).length, 0);
    dream();
    return { deletedAgent: deleting.id };
  });

  await check("a stop preserves pending evidence for one review after restart", async () => {
    const agent = await createAgent("Durable");
    const phrase = "This exchange is durable across a stop.";
    const fact = "The user uses Fedora for testing.";
    const fixture: DreamFixture = { match: phrase, operations: [{ type: "add", text: fact, inclusion: "searchable" }] };
    dream({ ...fixture, verificationDelayMs: 5_000 });
    await send(agent.id, phrase);
    const before = await waitFor("the pending verification", () => verifications(phrase)[0]);
    const firstProposal = proposals(phrase)[0];
    assert.ok(firstProposal);
    assert.deepEqual(dreamInput(before).newEvidence, [dreamInput(firstProposal).newEvidence.at(-1)]);
    await restart(() => dream(fixture));
    const after = await waitFor("the second proposal", () => proposals(phrase)[1]);
    assert.deepEqual(dreamInput(after).newEvidence, dreamInput(firstProposal).newEvidence);
    await waitFor("the commit after restart", () => memoryLines(agent.id).length === 1);
    assert.equal(service.listMemories(agent.id).filter((entry) => entry.text === fact).length, 1);
    assert.equal(pendingEvidence(agent.id), 0);
    dream();
    return { stableIds: dreamInput(after).newEvidence.length };
  });

  await check("a temporal-only review may update a dated fact without a chat card", async () => {
    const agent = await createAgent("Clock");
    const phrase = "I have a rehearsal planned for January 2.";
    const fact = "The user planned a rehearsal for 2000-01-02.";
    const replaced = "A rehearsal was planned for 2000-01-02. It is unknown whether it happened.";
    dream({
      match: phrase,
      operations: [{ type: "add", text: fact, inclusion: "searchable" }],
    });
    await send(agent.id, phrase);
    const original = await waitFor("the original dated fact", () =>
      service.listMemories(agent.id).find((entry) => entry.text === fact),
    );
    await waitFor("the original card", () => memoryLines(agent.id).length === 1);
    database.connection
      .prepare("UPDATE agent_memory_dream_state SET next_refresh_at = 0 WHERE agent_id = ?")
      .run(agent.id);
    await restart(() =>
      dream({
        match: fact,
        operations: [{ type: "update", memoryId: original.id, text: replaced, sourceEvidenceIds: ["clock"] }],
      }),
    );
    const temporal = await waitFor("a clock-only proposal", () =>
      proposals(fact).find((entry) => dreamInput(entry).allowClock),
    );
    assert.deepEqual(dreamInput(temporal).newEvidence, []);
    await waitFor("the temporal change", () => service.listMemories(agent.id).find((entry) => entry.text === replaced));
    assert.equal(memoryLines(agent.id).length, 1);
    dream();
    return { temporal: true };
  });

  await check("the server switch stops background memory and skill review", async () => {
    reviewInterval = 0;
    skillLearningMode = "ask";
    const off = await createAgent("Quiet");
    const phrase = "Switch off avoids a dream.";
    dream({ match: phrase, operations: [{ type: "add", text: "Never saved.", inclusion: "searchable" }] });
    const before = logged("proposal").length;
    await send(off.id, phrase);
    await pause();
    await runCauseEffect(service.clearAgentContext(off.id));
    assert.equal(proposals(phrase).length, 0);
    assert.equal(pendingEvidence(off.id), 0);
    assert.equal(service.listMemories(off.id).length, 0);
    assert.equal(suggestionLines(off.id).length, 0);
    reviewInterval = 20;
    dream();
    return { proposals: before };
  });

  await check("memory search finds another form of a word", async () => {
    const searcher = await createAgent("Searcher");
    const fact = "The bakery closes on Tuesdays.";
    await send(searcher.id, `Save it. ${calls({ tool: "remember", arguments: { text: fact } })}`);
    await send(searcher.id, `Find it. ${calls({ tool: "search_memories", arguments: { query: "closing day" } })}`);
    const result = JSON.stringify(logged("toolResult").at(-1)?.result ?? null);
    assert.ok(result.includes(fact), "The search finds the memory.");
    return { result: result.slice(0, 200) };
  });

  await check("skill learning keeps its configured turn count", async () => {
    const before = reviews().length;
    const counter = await createAgent("Counter");
    await chat(counter.id, 18, "Counter");
    await settle();
    assert.equal(reviews().length, before);
    await send(counter.id, "Counter twentieth turn.");
    await reviewed(before + 1);
    const prompt = reviews().at(-1) ?? "";
    assert.ok(prompt.includes("Counter twentieth turn."));
    assert.ok(!prompt.includes("<memories>"));
    return { review: before + 1 };
  });

  await check("after a restart, a review reads only the messages after its saved cursor", async () => {
    await restart();
    reviewInterval = 3;
    control({ operations: [] });
    const count = reviews().length;
    const saved = await createAgent("Saved");
    await chat(saved.id, 2, "Saved old");
    await reviewed(count + 1);
    const unsaved = await createAgent("Unsaved");
    await chat(unsaved.id, 2, "Unsaved old");
    await reviewed(count + 2);
    const cursors = join(userData, "memory-review-cursors.json");
    const stored = await waitFor("the saved cursors", () => {
      try {
        const value = JSON.parse(readFileSync(cursors, "utf8"));
        const ids = value.cursors.map((cursor: { agentId: string }) => cursor.agentId);
        return ids.includes(saved.id) && ids.includes(unsaved.id) && value;
      } catch {
        return null;
      }
    });
    await restart(() =>
      writeFileSync(
        cursors,
        JSON.stringify({
          ...stored,
          cursors: stored.cursors.filter((cursor: { agentId: string }) => cursor.agentId !== unsaved.id),
        }),
      ),
    );
    const before = reviews().length;
    await chat(saved.id, 3, "Saved new");
    await reviewed(before + 1);
    await chat(unsaved.id, 3, "Unsaved new");
    await reviewed(before + 2);
    const [withCursor = "", withoutCursor = ""] = reviews().slice(before);
    assert.ok(withCursor.includes("Saved new message 3."), "The review reads the new messages.");
    assert.ok(!withCursor.includes("Saved old message"), "A saved cursor skips the reviewed messages.");
    assert.ok(withoutCursor.includes("Unsaved old message 1."), "No cursor reads the latest messages again.");
    return { withCursorCharacters: withCursor.length, withoutCursorCharacters: withoutCursor.length };
  });

  const learner = await createAgent("Learner");
  const question =
    "I learned that a Worker deploy must wait for the D1 migration. Should I save it as the skill Cloudflare Worker deploys?";
  await check("a review asks once to save a skill, and the next message brings the question", async () => {
    const count = reviews().length;
    control({
      operations: [],
      skill: { action: "create", signal: "technique", name: "Cloudflare Worker deploys", message: question },
    });
    await chat(learner.id, 2, "Learner deploy");
    await reviewed(count + 1);
    const line = await waitFor("the skill question", () => suggestionLines(learner.id)[0]);
    assert.equal(line.itemType, "skill-suggestion:create");
    assert.equal(line.text, question);
    assert.equal(line.skillSuggestion?.name, "Cloudflare Worker deploys", "The card has the skill name.");
    assert.equal(memoryLines(learner.id).length, 0, "No memory line shows.");
    const prompt = reviews().at(-1) ?? "";
    assert.ok(prompt.includes(`"id":"${LOCAL_SKILL_ID}"`), "The prompt lists the local skill.");
    assert.ok(/"name":"Release notes"[^}]*"canUpdate":true/.test(prompt), "A local skill can take an update.");
    assert.ok(/"name":"Docs style"[^}]*"canUpdate":false/.test(prompt), "A Marketplace skill cannot.");
    assert.ok(prompt.includes("<work_steps>"), "The prompt has the work steps.");
    assert.ok(prompt.includes("<earlier_skill_questions>\n[]\n"), "No question came before.");
    control({ operations: [] });
    await send(learner.id, "Yes, save it.");
    const agreed = turnPrompt("Yes, save it.");
    assert.ok(agreed.includes("--- suggestion ---"), "The answer brings the question.");
    assert.ok(agreed.includes(question), "The question is in the agent's input.");
    assert.ok(agreed.includes("create_skill"), "The note names the tool.");
    assert.ok(!agreed.includes("<reviewed_chat>"), "The provider still has the chat, so the note does not repeat it.");
    await send(learner.id, "Thanks.");
    assert.ok(!turnPrompt("Thanks.").includes("--- suggestion ---"), "A later message has no note.");
    await send(learner.id, "One more thing.");
    await reviewed(count + 2);
    assert.ok((reviews().at(-1) ?? "").includes(question), "A later review sees the earlier question.");
    assert.equal(suggestionLines(learner.id).length, 1, "The empty answer asks nothing.");
    return { agreedCharacters: agreed.length };
  });

  await check("invalid skill suggestions and memory operations in the skill response are ignored", async () => {
    const answers = [
      {
        text: "The user deploys on Fridays.",
        skill: {
          action: "update",
          signal: "technique",
          skillId: "docs-style",
          name: "Docs style",
          message: "Add it to Docs style?",
        },
      },
      {
        text: "The user deploys from main.",
        skill: {
          action: "update",
          signal: "technique",
          skillId: "local-skill-00000000-0000-4000-8000-000000000009",
          name: "Gone",
          message: "Add it to Gone?",
        },
      },
      {
        text: "The user reads release notes.",
        skill: { action: "create", signal: "technique", name: "release notes", message: "Save it as release notes?" },
      },
      { text: "The user tags releases.", skill: { action: "delete", name: "Bad", message: "Delete it?" } },
      {
        text: "The user reads feeds.",
        skill: {
          action: "update",
          skillId: LOCAL_SKILL_ID,
          name: "Release notes",
          message: "Not applicable: the skill was not used in this chat. Skip.",
        },
      },
      {
        text: "The user reads feeds daily.",
        skill: {
          action: "update",
          skillId: LOCAL_SKILL_ID,
          signal: "none",
          name: "Release notes",
          message: "Nothing to add to Release notes. Skip.",
        },
      },
    ];
    for (const answer of answers) {
      const count = reviews().length;
      control({ operations: [{ type: "add", text: answer.text, inclusion: "searchable" }], skill: answer.skill });
      await chat(learner.id, 3, `Learner ${answer.text}`);
      await reviewed(count + 1);
      assert.ok(!service.listMemories(learner.id).some((memory) => memory.text === answer.text));
    }
    await settle();
    assert.equal(suggestionLines(learner.id).length, 1, "No other question shows.");
    return { dropped: answers.length };
  });

  await check("an agent with the most skills gets no question to save a new skill", async () => {
    const before = suggestionLines(learner.id).length;
    const count = reviews().length;
    skillsFull = true;
    const text = "The user ships on Mondays.";
    control({
      operations: [{ type: "add", text, inclusion: "searchable" }],
      skill: { action: "create", signal: "technique", name: "Monday shipping", message: "Save it as a skill?" },
    });
    await chat(learner.id, 3, "Learner full");
    await reviewed(count + 1);
    skillsFull = false;
    await settle();
    assert.equal(suggestionLines(learner.id).length, before, "No question to save a new skill shows.");
    assert.ok((reviews().at(-1) ?? "").includes('Never use "create"'), "The review prompt says no new skill fits.");
    return { suggestions: before };
  });

  await check("after a clear, the answer to a skill question brings the cleared chat", async () => {
    control({ operations: [] });
    const before = reviews().length;
    const clearer = await createAgent("Clearer");
    await chat(clearer.id, 2, "Clearer table");
    await reviewed(before + 1);
    await send(clearer.id, "Clearer table message 3.");
    const count = reviews().length;
    control({
      operations: [],
      skill: {
        action: "create",
        signal: "technique",
        name: "CSV tables",
        message: "Should I save the table method as the skill CSV tables?",
      },
    });
    await runCauseEffect(service.clearAgentContext(clearer.id));
    await reviewed(count + 1);
    await waitFor("the skill question after the clear", () => suggestionLines(clearer.id)[0]);
    control({ operations: [] });
    await send(clearer.id, "Yes, save the table method.");
    const agreed = turnPrompt("Yes, save the table method.");
    assert.ok(agreed.includes("--- suggestion ---"), "The answer brings the question.");
    assert.ok(agreed.includes("<reviewed_chat>"), "The note repeats the cleared chat.");
    assert.ok(agreed.includes("Clearer table message 1."), "The first message of the cleared chat is in it.");
    assert.ok(agreed.includes("Clearer table message 3."), "The last message of the cleared chat is in it.");
    assert.ok(!agreed.includes("Learner deploy"), "No other agent's chat is in it.");
    return { agreedCharacters: agreed.length };
  });

  await check("an update question names the skill from the library, not the model's name", async () => {
    const updater = await createAgent("Updater");
    const count = reviews().length;
    control({
      operations: [],
      skill: {
        action: "update",
        signal: "technique",
        skillId: LOCAL_SKILL_ID,
        name: "Notes",
        message: "Add the tag rule to Release notes?",
      },
    });
    await chat(updater.id, 2, "Updater notes");
    await reviewed(count + 1);
    const line = await waitFor("the update question", () => suggestionLines(updater.id)[0]);
    assert.equal(line.itemType, `skill-suggestion:update:${LOCAL_SKILL_ID}`);
    assert.equal(line.skillSuggestion?.name, "Release notes", "The card names the library skill.");
    control({ operations: [] });
    return { name: line.skillSuggestion?.name };
  });

  await check("no update question for a skill that the agent revised in the reviewed turns", async () => {
    const reviser = await createAgent("Reviser");
    const count = reviews().length;
    control({
      operations: [],
      skill: {
        action: "update",
        signal: "technique",
        skillId: LOCAL_SKILL_ID,
        name: "Release notes",
        message: "Add the tag rule to Release notes?",
      },
    });
    await send(
      reviser.id,
      `Fix the tag rule. ${calls({ tool: "revise_skill", arguments: { skillId: LOCAL_SKILL_ID, expectedRevision: 1, sourcePath: "notes" } })}`,
    );
    await chat(reviser.id, 1, "Reviser notes");
    await reviewed(count + 1);
    await settle();
    const threadId = store.list().find((agent) => agent.id === reviser.id)?.threadId ?? null;
    const revised = database
      .readConversation(reviser.id, threadId)
      .messages.filter((message) => message.itemType === `skill-event:revised:${LOCAL_SKILL_ID}:2`);
    assert.equal(revised.length, 1, "The chat shows the revised skill.");
    assert.equal(suggestionLines(reviser.id).length, 0, "The review does not ask to change it again.");
    control({ operations: [] });
    return { revisedLines: revised.length };
  });

  const WORKER_SKILL = {
    description: "Deploys a Cloudflare Worker after its D1 migration.",
    instructions: "1. Run the D1 migration.\n2. Deploy the Worker.",
  };
  await check("ask first: Save writes the skill in the background, with no agent turn", async () => {
    const asker = await createAgent("Asker");
    let count = reviews().length;
    const lesson = "Should I save the D1 step before a Worker deploy as the skill Worker deploys?";
    control({
      operations: [],
      skill: { action: "create", signal: "technique", name: "Worker deploys", message: lesson },
    });
    await send(asker.id, `My deploy token is ${SECRET}.`);
    await chat(asker.id, 1, "Asker deploy");
    await reviewed(count + 1);
    const question = await waitFor("the skill question", () => suggestionLines(asker.id)[0]);
    control({ operations: [] });
    const turns = logged("turn").length;
    const writes = writers().length;
    const saves = learned.length;
    writer(WORKER_SKILL);
    const save = (messageId: string) => runCauseEffect(service.saveSkillSuggestion({ agentId: asker.id, messageId }));
    const [first, second] = await Promise.all([save(question.id), save(question.id)]);
    assert.deepEqual([first, second], [{ saved: true }, { saved: true }], "Both presses report the save.");
    const line = await waitFor("the saved skill line", () => learnedLines(asker.id)[0]);
    assert.equal(line.itemType, `skill-event:created:${LEARNED_SKILL_ID}:1`);
    assert.equal(writers().length, writes + 1, "One writer ran for two presses.");
    assert.equal(learned.length, saves + 1, "The skill was saved once.");
    assert.deepEqual(learned.at(-1), {
      agentId: asker.id,
      draft: { action: "create", name: "Worker deploys", ...WORKER_SKILL },
    });
    assert.equal(logged("turn").length, turns, "No agent turn ran.");
    const prompt = writers().at(-1) ?? "";
    assert.ok(prompt.includes(JSON.stringify(lesson)), "The writer reads the question.");
    assert.ok(prompt.includes("Asker deploy message 1."), "The writer reads the chat.");
    assert.ok(!prompt.includes(SECRET), "The writer prompt has no secret.");
    assert.deepEqual(await save(question.id), { saved: true }, "A later press sees the saved skill.");
    assert.equal(writers().length, writes + 1, "A later press writes nothing.");
    assert.deepEqual(await save("message-gone"), { saved: false }, "A message that is not there saves nothing.");
    await send(asker.id, "Thanks.");
    assert.ok(!turnPrompt("Thanks.").includes("--- suggestion ---"), "The next message brings no question.");

    count = reviews().length;
    control({
      operations: [],
      skill: {
        action: "update",
        signal: "technique",
        skillId: LOCAL_SKILL_ID,
        name: "Notes",
        message: "Tag each release before the notes?",
      },
    });
    await chat(asker.id, 2, "Asker notes");
    await reviewed(count + 1);
    const update = await waitFor("the update question", () => suggestionLines(asker.id)[1]);
    control({ operations: [] });
    const revised = {
      description: "How the user wants release notes.",
      instructions: "Write release notes as a short list.\nTag each release first.",
    };
    writer(revised);
    const turnsBeforeUpdate = logged("turn").length;
    assert.deepEqual(await save(update.id), { saved: true });
    const revisedLine = await waitFor("the revised skill line", () => learnedLines(asker.id)[1]);
    assert.equal(revisedLine.itemType, `skill-event:revised:${LOCAL_SKILL_ID}:2`);
    assert.deepEqual(learned.at(-1)?.draft, {
      action: "update",
      skillId: LOCAL_SKILL_ID,
      expectedRevision: 1,
      ...revised,
    });
    assert.ok((writers().at(-1) ?? "").includes("<current_skill>"), "The writer reads the current skill.");
    assert.equal(logged("turn").length, turnsBeforeUpdate, "No agent turn ran for the update.");

    count = reviews().length;
    control({
      operations: [],
      skill: { action: "create", signal: "technique", name: "Invoice export", message: "Save the invoice export?" },
    });
    await chat(asker.id, 3, "Asker invoice");
    await reviewed(count + 1);
    const failing = await waitFor("the third question", () => suggestionLines(asker.id)[2]);
    control({ operations: [] });
    writer("Not JSON.");
    assert.deepEqual(await save(failing.id), { saved: false }, "A bad writer answer lets the card send the yes.");
    assert.equal(learnedLines(asker.id).length, 2, "No saved skill line shows.");
    await send(asker.id, "Yes, save it.");
    assert.ok(turnPrompt("Yes, save it.").includes("--- suggestion ---"), "The yes still brings the question.");
    return { writerCharacters: prompt.length };
  });

  await check("automatic: a review saves the skill it learns and shows it, with no question", async () => {
    skillLearningMode = "automatic";
    const auto = await createAgent("Automatic");
    const count = reviews().length;
    const writes = writers().length;
    const lesson = "A Worker deploy must wait for the D1 migration.";
    writer(WORKER_SKILL);
    control({
      operations: [],
      skill: { action: "create", signal: "technique", name: "Worker deploys", message: lesson },
    });
    await send(auto.id, `My deploy token is ${SECRET}.`);
    await chat(auto.id, 1, "Automatic deploy");
    await reviewed(count + 1);
    const line = await waitFor("the saved skill line", () => learnedLines(auto.id)[0]);
    assert.equal(line.itemType, `skill-event:created:${LEARNED_SKILL_ID}:1`);
    assert.equal(line.text, "Worker deploys");
    assert.equal(suggestionLines(auto.id).length, 0, "No question shows.");
    assert.deepEqual(learned.at(-1), {
      agentId: auto.id,
      draft: { action: "create", name: "Worker deploys", ...WORKER_SKILL },
    });
    assert.ok(
      (reviews().at(-1) ?? "").includes("First decide whether to save a skill."),
      "The review saves, not asks.",
    );
    assert.equal(writers().length, writes + 1, "One writer ran.");
    const prompt = writers().at(-1) ?? "";
    assert.ok(prompt.includes(JSON.stringify(lesson)), "The writer reads the lesson.");
    assert.ok(prompt.includes("Automatic deploy message 1."), "The writer reads the chat.");
    assert.ok(!prompt.includes(SECRET), "The writer prompt has no secret.");
    assert.ok(!prompt.includes("<current_skill>"), "A new skill has no current text.");
    control({ operations: [] });
    await send(auto.id, "Thanks.");
    assert.ok(!turnPrompt("Thanks.").includes("--- suggestion ---"), "The next message brings no question.");
    await chat(auto.id, 2, "Automatic later");
    await reviewed(count + 2);
    const later = reviews().at(-1) ?? "";
    assert.ok(
      later.includes("Saved a change to the skill") && later.includes("Worker deploys"),
      "A later review sees it.",
    );
    return { writerCharacters: prompt.length };
  });

  await check("automatic: a review revises a local skill from its current text", async () => {
    const improver = await createAgent("Improver");
    const count = reviews().length;
    const revised = {
      description: "How the user wants release notes.",
      instructions: "Write release notes as a short list.\nTag each release first.",
    };
    writer(revised);
    control({
      operations: [],
      skill: {
        action: "update",
        signal: "technique",
        skillId: LOCAL_SKILL_ID,
        name: "Notes",
        message: "Tag each release before the notes.",
      },
    });
    await chat(improver.id, 2, "Improver notes");
    await reviewed(count + 1);
    const line = await waitFor("the revised skill line", () => learnedLines(improver.id)[0]);
    assert.equal(line.itemType, `skill-event:revised:${LOCAL_SKILL_ID}:2`);
    assert.equal(line.text, "Release notes", "The line names the library skill.");
    assert.deepEqual(learned.at(-1)?.draft, {
      action: "update",
      skillId: LOCAL_SKILL_ID,
      expectedRevision: 1,
      ...revised,
    });
    const prompt = writers().at(-1) ?? "";
    assert.ok(prompt.includes("<current_skill>"), "The writer reads the current skill.");
    assert.ok(prompt.includes("Write release notes as a short list."), "It has the current instructions.");
    control({ operations: [] });
    return { writerCharacters: prompt.length };
  });

  await check("automatic: the next lesson revises a skill that an earlier review saved in the same chat", async () => {
    const improver = store.list().find((agent) => agent.name === "Improver");
    assert.ok(improver, "The agent of the last check is there.");
    const count = reviews().length;
    writer({ description: "How the user wants release notes.", instructions: "Write release notes as a short list." });
    control({
      operations: [],
      skill: {
        action: "update",
        signal: "technique",
        skillId: LOCAL_SKILL_ID,
        name: "Notes",
        message: "Link each issue in the notes.",
      },
    });
    await chat(improver.id, 3, "Improver links");
    await reviewed(count + 1);
    const lines = await waitFor("the second revised skill line", () => {
      const all = learnedLines(improver.id);
      return all.length === 2 ? all : undefined;
    });
    assert.equal(suggestionLines(improver.id).length, 0, "No question shows.");
    control({ operations: [] });
    return { revisedLines: lines.length };
  });

  await check("automatic: when the writer or the save fails, the review asks the user instead", async () => {
    const fallback = await createAgent("Fallback");
    const saves = learned.length;
    let count = reviews().length;
    writer("Not JSON.");
    control({
      operations: [],
      skill: {
        action: "create",
        signal: "technique",
        name: "Invoice export",
        message: "Should I save the invoice export as a skill?",
      },
    });
    await chat(fallback.id, 2, "Fallback invoice");
    await reviewed(count + 1);
    const first = await waitFor("the question after a bad writer answer", () => suggestionLines(fallback.id)[0]);
    assert.equal(first.itemType, "skill-suggestion:create");
    count = reviews().length;
    writer(WORKER_SKILL);
    saveFails = true;
    control({
      operations: [],
      skill: {
        action: "create",
        signal: "technique",
        name: "Invoice reminders",
        message: "Should I save the reminders as a skill?",
      },
    });
    await chat(fallback.id, 3, "Fallback reminder");
    await reviewed(count + 1);
    const second = await waitFor("the question after a failed save", () => suggestionLines(fallback.id)[1]);
    saveFails = false;
    assert.equal(second.skillSuggestion?.name, "Invoice reminders");
    assert.equal(learnedLines(fallback.id).length, 0, "No saved skill shows.");
    assert.equal(learned.length, saves, "Nothing was saved.");
    control({ operations: [] });
    return { questions: suggestionLines(fallback.id).length };
  });

  await check(
    "automatic: a revision that drops text or letters, or a skill too long to rewrite, asks the user",
    async () => {
      const keeper = await createAgent("Guarded");
      const saves = learned.length;
      const turkish =
        "Kullanıcının düzeltmelerini uygula. Sürüm notlarını kısa bir liste olarak yaz. Önce etiketi oluştur.\n".repeat(
          10,
        );
      localSkillInstructions = turkish;
      try {
        const ask = async (index: number, label: string) => {
          const count = reviews().length;
          control({
            operations: [],
            skill: {
              action: "update",
              signal: "technique",
              skillId: LOCAL_SKILL_ID,
              name: "Notes",
              message: `Change the notes (${label})?`,
            },
          });
          await chat(keeper.id, index, `Guarded ${label}`);
          await reviewed(count + 1);
          return waitFor(`the question after ${label}`, () => suggestionLines(keeper.id)[index - 2]);
        };
        const ascii = turkish
          .replace(/ı/gu, "i")
          .replace(/ü/gu, "u")
          .replace(/ş/gu, "s")
          .replace(/ğ/gu, "g")
          .replace(/ö/gu, "o")
          .replace(/Ö/gu, "O");
        writer({ description: "How the user wants release notes.", instructions: `${ascii}\nEtiketi kontrol et.` });
        await ask(2, "ASCII letters");
        writer({ description: "How the user wants release notes.", instructions: "Kısa liste yaz." });
        await ask(3, "a summary");
        localSkillInstructions = "Write release notes as a short list.\n".repeat(400);
        const writes = writers().length;
        await ask(4, "a long skill");
        assert.equal(writers().length, writes, "No writer runs for a skill that is too long to rewrite.");
        assert.equal(learnedLines(keeper.id).length, 0, "No saved skill shows.");
        assert.equal(learned.length, saves, "Nothing was saved.");
        return { questions: suggestionLines(keeper.id).length };
      } finally {
        localSkillInstructions = "Write release notes as a short list.";
        control({ operations: [] });
      }
    },
  );

  await check("disabling skill learning leaves evidence-based memory review active", async () => {
    skillLearningMode = "off";
    const quiet = await createAgent("Quiet skill learner");
    const count = reviews().length;
    const writes = writers().length;
    const phrase = "I export invoices on Mondays.";
    const fact = "The user exports invoices on Mondays.";
    dream({ match: phrase, operations: [{ type: "add", text: fact, inclusion: "searchable" }] });
    await send(quiet.id, phrase);
    await waitFor("the reviewed memory", () => service.listMemories(quiet.id).find((memory) => memory.text === fact));
    assert.equal(reviews().length, count, "No skill review ran.");
    assert.equal(suggestionLines(quiet.id).length, 0);
    assert.equal(learnedLines(quiet.id).length, 0);
    assert.equal(writers().length, writes, "No skill writer ran.");
    dream();
    return { memories: service.listMemories(quiet.id).length };
  });

  await check("a turn in which the agent saves a memory stays in the review that looks for skills", async () => {
    skillLearningMode = "automatic";
    const saver = await createAgent("Saver");
    const count = reviews().length;
    control({ operations: [] });
    await send(
      saver.id,
      `Run the D1 step before the deploy. ${calls({ tool: "remember", arguments: { text: "The user deploys Workers." } })}`,
    );
    await chat(saver.id, 3, "Saver");
    await reviewed(count + 1);
    assert.ok(
      (reviews().at(-1) ?? "").includes("Run the D1 step before the deploy."),
      "The review reads the turn with the memory save.",
    );
    return { reviews: reviews().length };
  });

  await check("the memory review preserves site scope", async () => {
    skillLearningMode = "off";
    const agent = await createAgent("Browsing");
    const phrase = "Site memories evidence.";
    const fact = "The Continue button is below the cookie banner.";
    dream({
      match: phrase,
      operations: [
        { type: "add", text: fact, inclusion: "searchable", site: "https://www.Example.com/login" },
        { type: "add", text: "The status page lists outages first.", inclusion: "searchable", site: "not a host" },
        { type: "add", text: "Reports are due on Fridays.", inclusion: "searchable", site: null },
      ],
    });
    await send(
      agent.id,
      `Log in to example.com. ${calls({ tool: "remember", arguments: { text: "Docs search is in the top bar.", site: "docs.example.org" } })}`,
    );
    await send(agent.id, phrase);
    const memories = await waitFor("the site memories", () => {
      const list = service.listMemories(agent.id);
      return list.length === 4 ? list : null;
    });
    const site = (text: string) => memories.find((memory) => memory.text === text)?.site;
    assert.equal(site(fact), "example.com");
    assert.equal(site("The status page lists outages first."), undefined, "A bad site is omitted.");
    assert.equal(site("Reports are due on Fridays."), undefined, "A null site gives a general memory.");
    assert.equal(site("Docs search is in the top bar."), "docs.example.org");
    const proposal = proposals(phrase)[0];
    assert.ok(proposal && dreamInput(proposal).currentMemories.some(({ site }) => site === "docs.example.org"));
    dream();
    return { memories: memories.length };
  });

  await check("browser steps are cited, redacted and consumed", async () => {
    const agent = await createAgent("Browser evidence");
    browsingNow = Date.now() - USER_BROWSING_RETENTION_MS - 24 * 60 * 60 * 1000;
    await Effect.runPromise(userBrowsing.record(agent.id, { kind: "page", host: "old.example", path: "/gone" }));
    browsingNow = Date.now();
    const steps = [
      { kind: "page", host: "shop.example", path: "/cart", title: "Your cart" },
      { kind: "click", host: "shop.example", path: "/cart", role: "button", name: "Proceed to checkout" },
      { kind: "click", host: "shop.example", path: "/checkout", role: "textbox", name: `Code ${SECRET}` },
    ] as const;
    for (const step of steps) await Effect.runPromise(userBrowsing.record(agent.id, step));
    const reloaded = new UserBrowsingLog(browsingFile);
    const pendingBefore = await Effect.runPromise(reloaded.pending(agent.id));
    assert.deepEqual(
      pendingBefore.map((step) => step.host),
      ["shop.example", "shop.example", "shop.example"],
    );
    assert.ok(!readFileSync(browsingFile, "utf8").includes("old.example"));
    const phrase = "Record how shop checkout works.";
    dream({
      match: phrase,
      operations: [
        {
          type: "add",
          text: "Shop checkout: Proceed to checkout is on the cart page.",
          inclusion: "searchable",
          site: "shop.example",
          sourceEvidenceIds: ["$browser"],
        },
      ],
    });
    await send(agent.id, phrase);
    const prompt = await waitFor("the proposal with browser evidence", () => proposals(phrase)[0]);
    assert.ok(dreamInput(prompt).browsingEvidence.every((step) => step.site === "shop.example"));
    assert.ok(prompt.text.includes("Proceed to checkout"));
    assert.ok(prompt.text.includes("/cart"));
    assert.ok(!prompt.text.includes(SECRET));
    assert.ok(!prompt.text.includes("old.example"));
    const memory = await waitFor("the site memory from browsing", () =>
      service.listMemories(agent.id).find((entry) => entry.site === "shop.example"),
    );
    assert.equal(memory.text, "Shop checkout: Proceed to checkout is on the cart page.");
    await waitFor(
      "the browser step file to remove cited steps",
      () => !readFileSync(browsingFile, "utf8").includes("shop.example"),
    );
    assert.equal((await Effect.runPromise(userBrowsing.pending(agent.id))).length, 0);
    await Effect.runPromise(userBrowsing.clear());
    dream();
    return { steps: pendingBefore.length };
  });

  report.passed = true;
} catch (error) {
  report.error = error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.exitCode = 1;
} finally {
  await runCauseEffect(service.stop()).catch(() => {});
  report.checkedAt = new Date().toISOString();
  database.close();
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  await rm(root, { recursive: true, force: true });
  for (const entry of report.checks) process.stdout.write(`PASS ${entry.name}\n`);
  process.stdout.write(`${report.passed ? "PASS" : "FAIL"} ${join(OUT, "report.json")}\n`);
  if (report.error) process.stdout.write(`${report.error}\n`);
}
