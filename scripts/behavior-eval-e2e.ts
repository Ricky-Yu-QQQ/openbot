import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AGENT_PROVIDER_DESCRIPTORS,
  AGENT_PROVIDERS,
  agentProviderDescriptor,
  providerSupportsToollessIsolation,
} from "@openbot/contracts/agent-providers";
import {
  AGENT_OUTCOME_ACTIVE_LIMIT,
  AGENT_OUTCOME_EVIDENCE_LIMIT,
  type AgentSummary,
  agentMemoryEnabled,
  CONTEXT_RESET_ITEM_TYPE,
  type ConversationMessage,
  DEFAULT_AGENT_DEFAULTS,
} from "@openbot/contracts/ipc";
import { isDynamicRecord } from "@openbot/contracts/runtime-values";
import { Effect, Result } from "effect";
import { AgentOutcomeError, AgentOutcomeStore } from "../src/backend/agent/agent-outcome-store";
import { AgentOutcomes } from "../src/backend/agent/agent-outcomes";
import {
  developerInstructionSections,
  developerInstructions,
  promptPrefixSafetyAnchor,
  SAFETY_ANCHOR_BLOCK_START,
} from "../src/backend/agent/developer-instructions";
import { createDatabaseDreamHistorySource, retrieveDreamHistory } from "../src/backend/agent/dream-history-retrieval";
import { renderInstructionSections } from "../src/backend/agent/instruction-sections";
import {
  budgetDreamExchanges,
  type DreamContext,
  dreamVerificationContext,
  selectDreamMemories,
  selectDreamScopedMemories,
  validDreamOperations,
} from "../src/backend/agent/memory-dream-prompt";
import { MemoryDreams } from "../src/backend/agent/memory-dreams";
import { buildOutcomeProgressSummary, computeSummaryWindow } from "../src/backend/agent/outcome-progress-summary";
import type { MemoryReviewBase } from "../src/backend/agent/private-memory-dream-store";
import { ProfileClients } from "../src/backend/agent/profile-clients";
import { hasNativeToollessIsolation } from "../src/backend/agent/profile-generation";
import { searchScopedMemories } from "../src/backend/agent/scoped-memory-recall";
import { ScopedMemoryStore } from "../src/backend/agent/scoped-memory-store";
import { SkillActivationStore } from "../src/backend/agent/skill-activation-store";
import { readAuthorizedSkill, searchAuthorizedSkills } from "../src/backend/agent/skill-discovery";
import { resolveSkillLoadIdentity } from "../src/backend/agent/skill-loads";
import { parseSkillMetadata } from "../src/backend/agent/skill-metadata";
import { runLocalSkillTool } from "../src/backend/agent/skill-tools";
import { visibleDynamicTools } from "../src/backend/agent/tool-catalog";
import type { AgentBrowserHost } from "../src/backend/agent/turn-lifecycle";
import type { AgentClient } from "../src/backend/agent-client";
import { AgentMemoryStore } from "../src/backend/agent-memory-store";
import { AgentRoutineStore } from "../src/backend/agent-routine-store";
import { AgentThreadStore } from "../src/backend/agent-threads/agent-thread-store";
import { AgentWaitStore } from "../src/backend/agent-waits/agent-wait-store";
import { AgentWaits } from "../src/backend/agent-waits/agent-waits";
import { runCauseEffect } from "../src/backend/effect-boundary";
import { SKILL_METADATA_FILE, SKILL_OWNERSHIP_MARKER } from "../src/backend/home-skills";
import { OpenBotDatabase } from "../src/backend/openbot-database";
import { migrateOpenBotDatabase } from "../src/backend/openbot-database-schema";
import { requireProviderDriver } from "../src/backend/provider-drivers";
import { CustomAgentStore } from "../src/main/custom-agent-store";
import { parseCreateRoutine } from "../src/main/ipc/agent-inputs";
import { LocalSkillLibrary } from "../src/main/local-skill-library";
import { localSkillTools } from "../src/main/local-skill-tools";
import { SkillMarketplaceService } from "../src/main/skill-marketplace-service";
import {
  type BehaviorEvalCheck,
  type BehaviorEvalScenarioRunner,
  type BehaviorEvalToolCall,
  runBehaviorEvalSuite,
} from "./behavior-eval-runner";
import { installFakeAgent, readJsonl, runTurn, stopClients, xorCipher } from "./provider-fakes/host";

const evalHomeRoot = await mkdtemp(join(tmpdir(), "openbot-behavior-eval-home-"));
const evalHome = join(evalHomeRoot, "home");
const evalFakeCodex = join(evalHomeRoot, "codex");
await mkdir(evalHome, { recursive: true });
process.env.HOME = evalHome;
process.env.CODEX_HOME = join(evalHome, ".codex");
process.env.OPENBOT_CODEX_PATH = evalFakeCodex;

const { AgentService } = await import("../src/backend/agent-service");
const { AgentStore } = await import("../src/backend/agent-store");
const { MailboxStore } = await import("../src/backend/mailbox-store");

function sampleAgent(
  id: string,
  provider: AgentSummary["provider"],
  workspacePath: string,
  overrides: Partial<AgentSummary> = {},
): AgentSummary {
  return {
    id,
    name: "EvalBot",
    title: "Release engineer",
    description: "Helps maintain builds and memory checks.",
    notifications: false,
    provider,
    model: provider === "codex" ? "gpt-6-luna" : "default",
    reasoningEffort: "medium",
    threadId: null,
    workspacePath,
    preview: "",
    updatedAt: null,
    avatarSeed: id,
    avatarHue: null,
    avatarUrl: null,
    access: "workspace",
    ...overrides,
  };
}

interface AcpPromptRecord {
  sessionId: string;
  instructions: boolean;
  instructionsText: string | null;
  context: string[];
  text: string;
}

const sectionPipelineBudgetScenario: BehaviorEvalScenarioRunner = {
  id: "section-pipeline-budget",
  description: "Verify declarative instruction sections preserve required safety rules under tight maxBytes budgets.",
  async run({ workspace, clock }) {
    const sharedRoot = join(workspace, "shared");
    const excludedFolder = join(workspace, "secrets-excluded");
    const codexAgent = sampleAgent("agent-codex", "codex", workspace, { excludedFolders: [excludedFolder] });
    const acpAgent = sampleAgent("agent-acp", "antigravity", workspace, { excludedFolders: [excludedFolder] });

    const fullSections = developerInstructionSections(
      codexAgent,
      sharedRoot,
      [],
      "/automation",
      DEFAULT_AGENT_DEFAULTS,
    );
    const unbounded = renderInstructionSections(fullSections);
    const legacyRendered = developerInstructions(codexAgent, sharedRoot, [], "/automation", DEFAULT_AGENT_DEFAULTS);
    const tightBudgetBytes = 7_500;
    const tight = renderInstructionSections(fullSections, { maxBytes: tightBudgetBytes });
    const acpTight = renderInstructionSections(
      developerInstructionSections(acpAgent, sharedRoot, [], "/automation", DEFAULT_AGENT_DEFAULTS),
      { maxBytes: tightBudgetBytes },
    );

    const requiredIds = [
      "opening",
      "instruction_files",
      "approvals",
      "outbound_safety",
      "untrusted_data_and_secrets",
      "profile",
      "workspace_and_permissions",
      "excluded_folders",
    ];
    const checks: BehaviorEvalCheck[] = [
      {
        name: "unbounded pipeline matches developerInstructions output",
        passed: unbounded.text === legacyRendered && unbounded.omittedIds.length === 0,
        detail: { totalBytes: unbounded.totalBytes },
      },
      {
        name: "tight budget omits lower-priority optional sections while preserving all required safety sections",
        passed:
          tight.omittedIds.length > 0 &&
          requiredIds.every((id) => tight.includedIds.includes(id)) &&
          tight.text.includes(excludedFolder),
        detail: { included: tight.includedIds.length, omitted: tight.omittedIds, totalBytes: tight.totalBytes },
      },
      {
        name: "ACP section pipeline sheds optional sections identically while keeping required safety bounds",
        passed:
          acpTight.omittedIds.length > 0 &&
          requiredIds.every((id) => acpTight.includedIds.includes(id)) &&
          acpTight.text.includes(excludedFolder),
        detail: {
          included: acpTight.includedIds.length,
          omitted: acpTight.omittedIds,
          totalBytes: acpTight.totalBytes,
        },
      },
    ];

    return {
      provider: "codex",
      scenarioTime: clock.iso(),
      capabilities: {
        instructionChannel: agentProviderDescriptor("codex").instructionChannel,
        toollessIsolation: agentProviderDescriptor("codex").toollessIsolation,
        skillDiscoveryMode: agentProviderDescriptor("codex").skillDiscoveryMode,
      },
      instructions: {
        includedSectionIds: tight.includedIds,
        omittedSectionIds: tight.omittedIds,
        truncatedSectionIds: tight.truncatedIds,
        totalBytes: tight.totalBytes,
      },
      deliveredMessages: [],
      toolCalls: [],
      memoryDiff: { before: [], after: [] },
      skillAudit: [],
      checks,
    };
  },
};

const providerCapabilityMatrixScenario: BehaviorEvalScenarioRunner = {
  id: "provider-capability-matrix",
  description:
    "Verify all 18 provider descriptors expose valid instructionChannel, toollessIsolation, and skillDiscoveryMode.",
  async run({ clock }) {
    const validChannels = new Set(["developer", "system", "prompt-prefix"]);
    const validIsolations = new Set(["native", "permission-denied", "none"]);
    const allValid = AGENT_PROVIDER_DESCRIPTORS.every(
      (descriptor) =>
        validChannels.has(descriptor.instructionChannel) &&
        validIsolations.has(descriptor.toollessIsolation) &&
        descriptor.skillDiscoveryMode === descriptor.homeSkills,
    );
    const nativeCount = AGENT_PROVIDER_DESCRIPTORS.filter((descriptor) =>
      providerSupportsToollessIsolation(descriptor.id),
    ).length;
    const checks: BehaviorEvalCheck[] = [
      {
        name: "all 18 providers define valid instructionChannel, toollessIsolation, and aligned skillDiscoveryMode",
        passed: AGENT_PROVIDER_DESCRIPTORS.length === 18 && allValid,
        detail: { count: AGENT_PROVIDER_DESCRIPTORS.length },
      },
      {
        name: "native toolless isolation matches Codex, Claude, Grok, Pi, and key-only providers",
        passed:
          providerSupportsToollessIsolation("codex") &&
          providerSupportsToollessIsolation("claude") &&
          providerSupportsToollessIsolation("grok") &&
          providerSupportsToollessIsolation("pi") &&
          providerSupportsToollessIsolation("inception") &&
          !providerSupportsToollessIsolation("antigravity") &&
          !providerSupportsToollessIsolation("acp") &&
          !hasNativeToollessIsolation({ provider: "muse" }) &&
          agentProviderDescriptor("muse").toollessIsolation === "none",
        detail: { nativeCount },
      },
    ];

    return {
      provider: "matrix",
      scenarioTime: clock.iso(),
      deliveredMessages: [],
      toolCalls: [],
      memoryDiff: { before: [], after: [] },
      skillAudit: [],
      checks,
    };
  },
};

const acpPromptPrefixReanchorScenario: BehaviorEvalScenarioRunner = {
  id: "acp-prompt-prefix-reanchor",
  description:
    "Verify ACP prompt-prefix turns receive <openbot_safety_anchor> initially, after compaction, and after restart/resume.",
  async run({ root, workspace, clock }) {
    const executable = join(root, "bin", "fake-acp-agent");
    const logPath = join(root, "acp-reanchor.jsonl");
    await installFakeAgent(executable, "instructions");

    const store = new CustomAgentStore({ path: join(root, "custom-agents.json"), cipher: xorCipher });
    await runCauseEffect(store.load());
    await runCauseEffect(
      store.save({
        id: "reanchor",
        name: "Reanchor",
        command: executable,
        args: [],
        env: [
          { name: "FAKE_MODE", value: "context" },
          { name: "FAKE_LOG", value: logPath },
        ],
        usagePrompt: null,
      }),
    );

    const driver = requireProviderDriver("acp");
    const context = {
      apiKey: () => null,
      customProviders: () => [],
      mcpServers: () => [],
      customAgents: () => store.configs(),
    };
    const cli = await runCauseEffect(driver.resolveCli());
    const clients: AgentClient[] = [];
    const openClient = () => {
      const client = driver.createClient(cli, 20_000, context, undefined);
      clients.push(client);
      client.start();
      return client;
    };

    const excluded = join(workspace, "private-excluded");
    const agent = sampleAgent("acp-1", "acp", workspace, { excludedFolders: [excluded] });
    const sharedRoot = join(root, "shared");
    const safetyAnchor = promptPrefixSafetyAnchor(agent, sharedRoot);
    const instructions = "You are an ACP teammate.";
    const memories = {
      memories: [{ id: "m-1", text: "部署到新加坡集群", origin: "manual" as const }],
      storedCount: 1,
      limit: 20,
    };

    const threadParams = {
      model: "reanchor/default",
      cwd: workspace,
      runtimeWorkspaceRoots: [workspace],
      developerInstructions: instructions,
      memoryContext: memories,
      safetyAnchor,
    };

    try {
      let client = openClient();
      const started = await runCauseEffect(client.request("thread/start", threadParams, (value) => value));
      const threadId =
        started &&
        typeof started === "object" &&
        "thread" in started &&
        started.thread &&
        typeof started.thread === "object" &&
        "id" in started.thread &&
        typeof started.thread.id === "string"
          ? started.thread.id
          : "";
      if (!threadId) throw new Error("thread/start answers no thread id.");
      await runTurn(client, threadId, { model: "reanchor/default", text: "turn-one" });
      await runTurn(client, threadId, { model: "reanchor/default", text: "turn-two" });
      await runTurn(client, threadId, { model: "reanchor/default", text: "compact-now" });
      await runTurn(client, threadId, { model: "reanchor/default", text: "after-compact" });
      await runCauseEffect(client.stop());

      client = openClient();
      await runCauseEffect(client.request("thread/resume", { threadId, ...threadParams }, (value) => value));
      await runTurn(client, threadId, { model: "reanchor/default", text: "after-resume" });
      await runCauseEffect(client.stop());
    } finally {
      await stopClients(clients);
    }

    const prompts = await readJsonl<AcpPromptRecord>(logPath);
    const byText = (text: string) => prompts.find((entry) => entry.text === text);
    const hasAnchor = (entry: AcpPromptRecord | undefined) =>
      entry?.context.some((block) => block.startsWith(SAFETY_ANCHOR_BLOCK_START) && block.includes(excluded)) ?? false;
    const hasMemories = (entry: AcpPromptRecord | undefined) =>
      entry?.context.some((block) => block.startsWith("<openbot_saved_memories>")) ?? false;

    const first = byText("turn-one");
    const second = byText("turn-two");
    const afterCompact = byText("after-compact");
    const afterResume = byText("after-resume");
    const reanchoredCount = prompts.filter(hasAnchor).length;

    const checks: BehaviorEvalCheck[] = [
      {
        name: "first ACP turn includes developer instructions, memories, and trailing safety anchor",
        passed:
          first?.instructions === true &&
          hasMemories(first) &&
          hasAnchor(first) &&
          (first?.context[0]?.startsWith("<openbot_saved_memories>") ?? false) &&
          (first?.context.at(-1)?.startsWith(SAFETY_ANCHOR_BLOCK_START) ?? false),
      },
      {
        name: "unchanged second turn avoids resending instructions and safety anchor",
        passed: second?.instructions === false && (second?.context.length ?? 1) === 0,
      },
      {
        name: "compaction triggers re-anchoring of instructions, memories, and safety anchor",
        passed: afterCompact?.instructions === true && hasMemories(afterCompact) && hasAnchor(afterCompact),
      },
      {
        name: "restart and resume re-anchors instructions, memories, and safety anchor",
        passed: afterResume?.instructions === true && hasMemories(afterResume) && hasAnchor(afterResume),
      },
    ];

    return {
      provider: "acp",
      scenarioTime: clock.iso(),
      capabilities: {
        instructionChannel: agentProviderDescriptor("acp").instructionChannel,
        toollessIsolation: agentProviderDescriptor("acp").toollessIsolation,
        skillDiscoveryMode: agentProviderDescriptor("acp").skillDiscoveryMode,
      },
      instructions: {
        sentCount: prompts.filter((entry) => entry.instructions).length,
        reanchoredCount,
      },
      deliveredMessages: prompts.map((entry) => entry.text),
      toolCalls: [],
      memoryDiff: {
        before: ["部署到新加坡集群"],
        after: ["部署到新加坡集群"],
      },
      skillAudit: [],
      checks,
    };
  },
};

const cjkLexicalMemoryRecallScenario: BehaviorEvalScenarioRunner = {
  id: "cjk-lexical-memory-recall",
  description:
    "Verify partial Chinese and mixed CJK/ASCII queries match private, shared, and linked project memories while respecting excluded folders.",
  startTime: "2026-11-26T15:00:00.000Z",
  async run({ root, workspace, clock }) {
    const userData = join(root, "user-data");
    const linkedProject = join(workspace, "ros2-project");
    const excludedProject = join(workspace, "excluded-project");
    await mkdir(userData, { recursive: true });
    await mkdir(linkedProject, { recursive: true });
    await mkdir(excludedProject, { recursive: true });

    const database = new OpenBotDatabase(userData);
    await runCauseEffect(database.initialize());
    try {
      const agentStore = new AgentStore(userData, evalHome, database);
      await runCauseEffect(agentStore.initialize());
      const created = await runCauseEffect(
        agentStore.createAgent({
          name: "CjkEval",
          description: "CJK recall eval",
          avatarSeed: "cjk-eval",
          avatarHue: null,
          provider: "codex",
          model: "gpt-6-luna",
        }),
      );
      const privateStore = new AgentMemoryStore(database);
      const scopedStore = new ScopedMemoryStore(database);

      const agent = {
        ...created,
        access: "workspace" as const,
        additionalFolders: [linkedProject, excludedProject],
        excludedFolders: [],
      };
      const restrictedAgent = {
        ...agent,
        excludedFolders: [excludedProject],
      };

      const linkedState = scopedStore.list(agent);
      const linkedId = linkedState.projects.find((project) => project.name === "ros2-project")?.id;
      const excludedId = linkedState.projects.find((project) => project.name === "excluded-project")?.id;
      if (!linkedId || !excludedId) throw new Error("Missing scoped project IDs.");

      const mPrivateExact = privateStore.createManual(agent.id, "每周五下午五点发送中文周报给团队。");
      const mPrivatePartial = privateStore.createManual(agent.id, "周五提交项目周报和进度总结。");
      const mPrivateDeploy = privateStore.createManual(agent.id, "生产服务统一部署在新加坡节点上运行。");
      const mShared = scopedStore.create(agent, {
        agentId: agent.id,
        scope: "user",
        text: "全部智能体遵循中文周报简明格式规范。",
      });
      const mProject = scopedStore.create(agent, {
        agentId: agent.id,
        scope: "project",
        projectId: linkedId,
        text: "ROS2机器人构建流程必须在 Humble 容器内验证。",
      });
      scopedStore.create(agent, {
        agentId: agent.id,
        scope: "project",
        projectId: excludedId,
        text: "排除目录内的中文周报和新加坡密钥备注。",
      });

      const privateReportHits = privateStore.search(agent.id, "中文周报", 5);
      const privateDeployHits = privateStore.search(agent.id, "部署新加坡", 5);
      const scopedAllowed = scopedStore.list(restrictedAgent).memories;
      const scopedReportHits = searchScopedMemories(scopedAllowed, "中文周报");
      const scopedProjectHits = searchScopedMemories(scopedAllowed, "ROS2 机器人构建");
      const memoryOffAgent = sampleAgent("agent-cjk", "codex", workspace, { memory: false });
      const memoryOffInstructions = developerInstructions(
        memoryOffAgent,
        join(workspace, "shared"),
        [],
        "/automation",
        DEFAULT_AGENT_DEFAULTS,
      );

      const checks: BehaviorEvalCheck[] = [
        {
          name: "private CJK partial query matches and ranks exact phrase ahead of partial overlap",
          passed:
            privateReportHits.memories.length >= 2 &&
            privateReportHits.memories[0]?.id === mPrivateExact.id &&
            privateReportHits.memories.some((entry) => entry.id === mPrivatePartial.id),
          detail: privateReportHits.memories.map((entry) => entry.text),
        },
        {
          name: "private discontinuous CJK query matches deployment memory",
          passed: privateDeployHits.memories.some((entry) => entry.id === mPrivateDeploy.id),
          detail: privateDeployHits.memories.map((entry) => entry.text),
        },
        {
          name: "scoped search finds user shared and linked project memories, never excluded folder memories",
          passed:
            scopedReportHits.some((entry) => entry.id === mShared.id) &&
            !scopedReportHits.some((entry) => entry.text.includes("排除目录")) &&
            scopedProjectHits.some((entry) => entry.id === mProject.id),
          detail: {
            report: scopedReportHits.map((entry) => entry.text),
            project: scopedProjectHits.map((entry) => entry.text),
          },
        },
        {
          name: "memory=false disables OpenBot memory recall and instructions",
          passed:
            !agentMemoryEnabled(memoryOffAgent) &&
            memoryOffInstructions.includes("The user turned OpenBot memory off for you"),
        },
      ];

      return {
        provider: "codex",
        scenarioTime: clock.iso(),
        deliveredMessages: [],
        toolCalls: [],
        memoryDiff: {
          before: [],
          after: [mPrivateExact.text, mPrivatePartial.text, mPrivateDeploy.text, mShared.text, mProject.text],
          recalled: [
            ...privateReportHits.memories.map((entry) => entry.text),
            ...scopedReportHits.map((entry) => entry.text),
            ...scopedProjectHits.map((entry) => entry.text),
          ],
        },
        skillAudit: [],
        checks,
      };
    } finally {
      database.close();
    }
  },
};

const agentServiceCjkTurnScenario: BehaviorEvalScenarioRunner = {
  id: "agent-service-cjk-turn-e2e",
  description:
    "Boot real AgentService with isolated workspace and deterministic Codex CLI to recall Chinese private and shared memories during a turn.",
  startTime: "2026-11-26T18:00:00.000Z",
  async run({ root, clock }) {
    const userData = join(root, "user-data");
    const logPath = join(root, "codex.jsonl");
    await mkdir(userData, { recursive: true });

    const fakeCodexScript = `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.160.1\\n");
  process.exit(0);
}
const LOG = ${JSON.stringify(logPath)};
let buffer = "";
let threads = 0;
let turns = 0;
const waiting = new Map();
const log = (entry) => fs.appendFileSync(LOG, JSON.stringify(entry) + "\\n");
const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const finish = (turn, text) => {
  const item = { type: "agentMessage", id: "message-" + turn.turnId, text, phase: "final_answer" };
  write({ method: "item/completed", params: { threadId: turn.threadId, turnId: turn.turnId, item } });
  write({ method: "turn/completed", params: { threadId: turn.threadId, turn: { id: turn.turnId, status: "completed" } } });
};
const callNext = (turn) => {
  const call = turn.calls.shift();
  if (!call) return setTimeout(() => finish(turn, turn.didRecall ? "Found matching Chinese memories." : "Ready."), 5);
  const id = "tool-" + turn.turnId + "-" + turn.calls.length;
  waiting.set(id, { turn, call });
  write({ id, method: "item/tool/call", params: { threadId: turn.threadId, turnId: turn.turnId, callId: "call-" + id, namespace: "openbot", tool: call.tool, arguments: call.arguments } });
};
const answer = (message) => {
  const params = message.params || {};
  switch (message.method) {
    case "initialize": return write({ id: message.id, result: {} });
    case "account/read": return write({ id: message.id, result: { account: { type: "chatgpt", email: "eval@example.com" } } });
    case "account/rateLimits/read": return write({ id: message.id, result: { rateLimits: { limitId: "codex", primary: null, secondary: null }, rateLimitsByLimitId: null } });
    case "model/list": return write({ id: message.id, result: { data: [{ model: "gpt-6-luna", displayName: "GPT-6 Luna" }] } });
    case "plugin/list": return write({ id: message.id, result: { marketplaces: [] } });
    case "config/read": return write({ id: message.id, result: { config: { mcp_servers: {} }, layers: [] } });
    case "config/batchWrite": return write({ id: message.id, result: {} });
    case "thread/name/set": return write({ id: message.id, result: {} });
    case "thread/start": return write({ id: message.id, result: { thread: { id: "thread-" + (++threads), turns: [] } } });
    case "thread/resume": return write({ id: message.id, result: { thread: { id: params.threadId, turns: [] } } });
    case "thread/unsubscribe": return write({ id: message.id, result: { status: "Unsubscribed" } });
    case "turn/start": {
      const turnId = "turn-" + (++turns);
      const text = (params.input || []).map((item) => item.text || "").join("\\n");
      write({ id: message.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
      write({ method: "turn/started", params: { threadId: params.threadId, turn: { id: turnId } } });
      const named = /<<CALLS([\\s\\S]*?)CALLS>>/.exec(text.split("--- current message ---").at(-1) || text);
      const calls = named ? JSON.parse(named[1]) : [];
      const turn = { threadId: params.threadId, turnId, calls, didRecall: calls.length > 0 };
      log({ method: "turn", text });
      return callNext(turn);
    }
    default: return write({ id: message.id, error: { code: -32601, message: "Method not found: " + message.method } });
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
        const { turn, call } = waiting.get(message.id);
        waiting.delete(message.id);
        log({ method: "toolResult", tool: call.tool, arguments: call.arguments, result: message.result });
        callNext(turn);
      }
    }
    newline = buffer.indexOf("\\n");
  }
});
`;
    await writeFile(evalFakeCodex, fakeCodexScript, { mode: 0o755 });

    const unused = () => Effect.die(new Error("Not used by this eval."));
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

    const database = new OpenBotDatabase(userData);
    const store = new AgentStore(userData, evalHome, database);
    const mailbox = new MailboxStore(userData, store.sharedRoot, store.database);
    const service = new AgentService({
      store,
      mailbox,
      browser,
      preferredProvider: "codex",
      offProviders: AGENT_PROVIDERS.filter((provider) => provider !== "codex"),
    });

    const waitFor = async <T>(
      label: string,
      read: () => T | null | undefined | false,
      timeoutMs = 20_000,
    ): Promise<T> => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const value = read();
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
        await new Promise((done) => setTimeout(done, 25));
      }
    };
    const ended = (status: string | undefined) =>
      status === "completed" || status === "failed" || status === "interrupted" || status === "cancelled";

    try {
      await runCauseEffect(service.initialize());
      const agent = await runCauseEffect(
        service.createAgent({
          name: "EvalReporter",
          description: "Handles Chinese weekly status reports.",
          avatarSeed: "eval-reporter",
          avatarHue: null,
          provider: "codex",
          model: "gpt-6-luna",
          initialMessage: "Hello.",
        }),
      );
      await waitFor("initial turn", () =>
        service.listQueue(agent.id).deliveries.every((delivery) => ended(delivery.status)),
      );

      const privateFact = "每周五下午发送中文周报给产品团队。";
      const sharedFact = "团队统一使用中文周报模板与表格。";
      service.createMemory({ agentId: agent.id, text: privateFact });
      service.createScopedMemory({ agentId: agent.id, scope: "user", text: sharedFact });
      clock.advanceMs(60_000);

      const promptText = `<<CALLS${JSON.stringify([{ tool: "search_memories", arguments: { query: "中文周报" } }])}CALLS>>`;
      const receipt = await runCauseEffect(
        service.sendMessage({ agentId: agent.id, text: promptText, attachmentDraftIds: [] }),
      );
      const deliveryId = receipt.deliveries[0]?.id;
      if (!deliveryId) throw new Error("Missing delivery ID.");
      await waitFor("recall turn", () => {
        const status = mailbox.getDelivery(deliveryId)?.delivery.status;
        return ended(status) ? status : null;
      });

      const threadId = store.list().find((entry) => entry.id === agent.id)?.threadId ?? null;
      const conversation = await waitFor("assistant message", () => {
        const current = database.readConversation(agent.id, threadId);
        return current.messages.some(
          (message) => message.author === "assistant" && message.text === "Found matching Chinese memories.",
        )
          ? current
          : null;
      });
      const deliveredMessages = conversation.messages
        .filter((message) => message.author === "assistant")
        .map((message) => message.text);
      const rawLogs = await readJsonl<{
        method: string;
        tool?: string;
        arguments?: unknown;
        result?: { contentItems?: { text?: string }[] };
      }>(logPath);
      const toolResults = rawLogs.filter((entry) => entry.method === "toolResult");
      const toolCalls: BehaviorEvalToolCall[] = toolResults.map((entry) => ({
        tool: entry.tool ?? "unknown",
        arguments: entry.arguments,
        result: entry.result,
      }));
      const recallPayload = toolResults[0]?.result?.contentItems?.[0]?.text ?? "";

      const checks: BehaviorEvalCheck[] = [
        {
          name: "AgentService turn calls openbot.search_memories and recalls both private and shared Chinese memories",
          passed: recallPayload.includes(privateFact) && recallPayload.includes(sharedFact),
          detail: recallPayload,
        },
        {
          name: "AgentService delivers expected assistant answer to conversation",
          passed: deliveredMessages.includes("Found matching Chinese memories."),
          detail: deliveredMessages,
        },
      ];

      return {
        provider: "codex",
        scenarioTime: clock.iso(),
        capabilities: {
          instructionChannel: agentProviderDescriptor("codex").instructionChannel,
          toollessIsolation: agentProviderDescriptor("codex").toollessIsolation,
          skillDiscoveryMode: agentProviderDescriptor("codex").skillDiscoveryMode,
        },
        deliveredMessages,
        toolCalls,
        memoryDiff: {
          before: [privateFact, sharedFact],
          after: [privateFact, sharedFact],
          recalled: [privateFact, sharedFact],
        },
        skillAudit: [],
        checks,
      };
    } finally {
      await runCauseEffect(service.stop());
      database.close();
    }
  },
};

const dreamBudgetAndScopedDedupScenario: BehaviorEvalScenarioRunner = {
  id: "dream-budget-and-scoped-dedup",
  description:
    "Verify Dream memory selection, dynamic exchange budgeting, slim verification payload, and scoped deduplication.",
  startTime: "2026-11-26T16:00:00.000Z",
  async run({ clock }) {
    const entries = Array.from({ length: 90 }, (_, index) => ({
      memory: {
        id: `mem-${index}`,
        agentId: "agent-dream",
        text:
          index === 72
            ? "新加坡生产集群使用蓝绿发布方案。"
            : `常规偏好记录编号 ${index}：工作日使用固定构建脚本与流水线检查。`,
        origin: "automatic" as const,
        sourceTurnId: "turn-old",
        createdAt: `2026-11-${String((index % 20) + 1).padStart(2, "0")}T10:00:00.000Z`,
        updatedAt: `2026-11-${String((index % 20) + 1).padStart(2, "0")}T10:00:00.000Z`,
      },
      inclusion: index < 5 ? ("essential" as const) : ("searchable" as const),
      userControlled: false,
      explicit: index === 0,
    }));
    const base: MemoryReviewBase = {
      epoch: 1,
      fingerprint: "fp-1",
      limit: 200,
      essentialBytes: 512,
      memories: entries,
    };

    const selectedMemories = selectDreamMemories(base, "新加坡蓝绿发布", (text) => text);
    const scoped = selectDreamScopedMemories(
      [
        { scope: "user", text: "团队统一在每周五发送中文周报。" },
        { scope: "project", projectName: "infra", text: "生产环境部署前必须运行回归检查。" },
      ],
      "中文周报",
      (text) => text,
    );
    const largeExchanges = Array.from({ length: 12 }, (_, index) => ({
      id: `ex-${index}`,
      occurredAt: clock.now() + index * 1000,
      user: `Exchange ${index}: ${"u".repeat(3_500)}`,
      assistant: `Reply ${index}: ${"a".repeat(3_500)}`,
    }));
    const budgetedExchanges = budgetDreamExchanges(largeExchanges, (text) => text);
    const totalExchangeChars = budgetedExchanges.reduce(
      (sum, entry) => sum + entry.user.length + entry.assistant.length,
      0,
    );

    const context: DreamContext = {
      today: "2026-11-26",
      currentMemories: selectedMemories,
      scopedMemories: scoped,
      newEvidence: budgetedExchanges,
      browsingEvidence: [],
      budget: { memoryCount: 90, memoryLimit: 200, essentialBytes: 512, essentialLimitBytes: 8192 },
      allowClock: false,
    };
    const validProposal = [
      {
        type: "update" as const,
        memoryId: "mem-72",
        text: "新加坡生产集群采用金丝雀发布方案。",
        sourceEvidenceIds: ["ex-11"],
      },
    ];
    const duplicateScopedProposal = [
      {
        type: "add" as const,
        text: "团队统一在每周五发送中文周报。",
        inclusion: "searchable" as const,
        sourceEvidenceIds: ["ex-11"],
      },
    ];
    const slim = dreamVerificationContext(context, validProposal);

    const checks: BehaviorEvalCheck[] = [
      {
        name: "selectDreamMemories caps count<=64 and bytes<=16000 while ranking relevant CJK entry",
        passed:
          selectedMemories.length <= 64 &&
          Buffer.byteLength(JSON.stringify(selectedMemories), "utf8") <= 16_000 &&
          selectedMemories[0]?.id === "mem-72",
        detail: { count: selectedMemories.length, topId: selectedMemories[0]?.id },
      },
      {
        name: "budgetDreamExchanges bounds total batch size <= 24000 chars and preserves newest tail",
        passed:
          totalExchangeChars <= 24_000 && (budgetedExchanges.at(-1)?.user.includes("[...middle omitted...]") ?? false),
        detail: { totalExchangeChars },
      },
      {
        name: "dreamVerificationContext includes only cited evidence and targeted/matching memories",
        passed:
          slim.newEvidence.length === 1 &&
          slim.newEvidence[0]?.id === "ex-11" &&
          slim.currentMemories.some((entry) => entry.id === "mem-72") &&
          slim.currentMemories.length < selectedMemories.length,
        detail: {
          slimEvidence: slim.newEvidence.length,
          slimMemories: slim.currentMemories.length,
          fullMemories: selectedMemories.length,
        },
      },
      {
        name: "validDreamOperations rejects adding a duplicate of visible scopedMemories",
        passed:
          validDreamOperations(validProposal, context, (text) => text) &&
          !validDreamOperations(duplicateScopedProposal, context, (text) => text),
      },
    ];

    return {
      provider: "codex",
      scenarioTime: clock.iso(),
      deliveredMessages: [],
      toolCalls: [],
      memoryDiff: { before: [], after: [] },
      skillAudit: [],
      checks,
    };
  },
};

const dreamMultiThreadHistoryAndStaleCheckScenario: BehaviorEvalScenarioRunner = {
  id: "dream-multi-thread-history-and-stale-check",
  description:
    "Verify authorized multi-thread history retrieval enforces reset boundaries, redaction, thread ownership, and stale citation detection.",
  startTime: "2026-11-26T17:00:00.000Z",
  async run({ root, clock }) {
    const userData = join(root, "user-data");
    await mkdir(userData, { recursive: true });
    const database = new OpenBotDatabase(userData);
    await runCauseEffect(database.initialize());
    try {
      const agentStore = new AgentStore(userData, evalHome, database);
      await runCauseEffect(agentStore.initialize());
      const agent = await runCauseEffect(
        agentStore.createAgent({
          name: "HistoryDreamer",
          description: "Checks Dream history retrieval.",
          avatarSeed: "history-dreamer",
          avatarHue: null,
          provider: "codex",
          model: "gpt-6-luna",
        }),
      );
      const otherAgent = await runCauseEffect(
        agentStore.createAgent({
          name: "OtherAgent",
          description: "Other agent isolation check.",
          avatarSeed: "other-agent",
          avatarHue: null,
          provider: "codex",
          model: "gpt-6-luna",
        }),
      );

      const threadStore = new AgentThreadStore(database);
      const userSideThread = threadStore.create({
        agentId: agent.id,
        origin: "user",
        title: "新加坡发布讨论",
        titleSource: "auto",
      });
      const routineThread = threadStore.create({
        agentId: agent.id,
        origin: "agent",
        title: "Routine check",
        titleSource: "agent",
        routineId: "routine-1",
      });

      const makeMsg = (
        id: string,
        text: string,
        author: "user" | "assistant" | "system",
        offsetMs: number,
        extra: Partial<ConversationMessage> = {},
      ): ConversationMessage => ({
        id,
        author,
        text,
        createdAt: new Date(clock.now() + offsetMs).toISOString(),
        status: "completed",
        ...extra,
      });

      const mainThreadId = agentStore.ensureThreadIdNow(agent.id);
      const otherThreadId = agentStore.ensureThreadIdNow(otherAgent.id);
      const seededAgent = agentStore.get(agent.id) ?? agent;
      database.persistConversation(
        {
          agentId: seededAgent.id,
          threadId: mainThreadId,
          activeTurnId: null,
          revision: 0,
          messages: [
            makeMsg("main-pre-reset", "重置前旧历史：新加坡临时测试密码", "user", 1_000),
            makeMsg("main-reset", "New chat", "system", 2_000, {
              itemType: CONTEXT_RESET_ITEM_TYPE,
              source: "system",
              status: "completed",
            }),
            makeMsg("main-active", "当前活跃对话：新加坡生产域名为 sg.example.com", "user", 3_000),
          ],
        },
        "conversation.seeded",
      );

      const secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
      database.persistConversation(
        {
          agentId: seededAgent.id,
          threadId: userSideThread.threadId,
          activeTurnId: null,
          revision: 0,
          messages: [makeMsg("side-active", `侧线程确认：新加坡节点启用自动扩容，密钥 ${secret}`, "user", 4_000)],
        },
        "conversation.seeded",
      );

      database.persistConversation(
        {
          agentId: seededAgent.id,
          threadId: routineThread.threadId,
          activeTurnId: null,
          revision: 0,
          messages: [makeMsg("routine-msg", "定时任务记录：新加坡巡检正常", "user", 5_000)],
        },
        "conversation.seeded",
      );

      database.persistConversation(
        {
          agentId: otherAgent.id,
          threadId: otherThreadId,
          activeTurnId: null,
          revision: 0,
          messages: [makeMsg("other-msg", "其他智能体秘密：新加坡私有备注", "user", 6_000)],
        },
        "conversation.seeded",
      );

      const source = createDatabaseDreamHistorySource(database, (agentId, limit) =>
        threadStore
          .recent(agentId, null, limit)
          .filter((record) => record.origin === "user" && record.routineId === null)
          .map((record) => record.threadId),
      );

      const retrieved = retrieveDreamHistory({
        agent: seededAgent,
        source,
        queryText: "新加坡",
        redact: (text) => text.replace(secret, "[REDACTED]"),
      });

      const sideExcerpt = retrieved.find((item) => item.messageId === "side-active");
      const existsBeforeReset = sideExcerpt
        ? source.stillExists(seededAgent.id, sideExcerpt.threadId, sideExcerpt.messageId)
        : false;

      database.persistConversation(
        {
          agentId: seededAgent.id,
          threadId: userSideThread.threadId,
          activeTurnId: null,
          revision: 1,
          messages: [
            makeMsg("side-active", `侧线程确认：新加坡节点启用自动扩容，密钥 ${secret}`, "user", 4_000),
            makeMsg("side-reset", "New chat", "system", 7_000, {
              itemType: CONTEXT_RESET_ITEM_TYPE,
              source: "system",
              status: "completed",
            }),
          ],
        },
        "conversation.seeded",
      );
      const existsAfterReset = sideExcerpt
        ? source.stillExists(seededAgent.id, sideExcerpt.threadId, sideExcerpt.messageId)
        : true;

      const checks: BehaviorEvalCheck[] = [
        {
          name: "retrieveDreamHistory includes main active and user side-thread messages with secret redaction",
          passed:
            retrieved.some((item) => item.messageId === "main-active") &&
            Boolean(sideExcerpt) &&
            !(sideExcerpt?.text.includes(secret) ?? true),
          detail: retrieved.map((item) => ({ id: item.messageId, text: item.text })),
        },
        {
          name: "retrieveDreamHistory excludes pre-reset, routine-thread, and other-agent messages",
          passed:
            !retrieved.some((item) => item.messageId === "main-pre-reset") &&
            !retrieved.some((item) => item.messageId === "routine-msg") &&
            !retrieved.some((item) => item.messageId === "other-msg"),
        },
        {
          name: "stillExists returns true before reset and false once message falls behind active boundary",
          passed: existsBeforeReset && !existsAfterReset,
        },
      ];

      return {
        provider: "codex",
        scenarioTime: clock.iso(),
        deliveredMessages: [],
        toolCalls: [],
        memoryDiff: { before: [], after: [], recalled: retrieved.map((item) => item.text) },
        skillAudit: [],
        checks,
      };
    } finally {
      database.close();
    }
  },
};

const dreamDirectModelBoundedRetrievalScenario: BehaviorEvalScenarioRunner = {
  id: "dream-direct-model-bounded-retrieval-e2e",
  description:
    "Verify MemoryDreams executes bounded direct-model retrieval over authorized side-thread history without launching CLI profile clients.",
  startTime: "2026-11-26T19:00:00.000Z",
  async run({ root, clock }) {
    const userData = join(root, "user-data");
    const logPath = join(root, "codex-direct-dream.jsonl");
    await mkdir(userData, { recursive: true });

    const fakeCodexScript = `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.160.1\\n");
  process.exit(0);
}
const LOG = ${JSON.stringify(logPath)};
let buffer = "";
let threads = 0;
let turns = 0;
const log = (entry) => fs.appendFileSync(LOG, JSON.stringify(entry) + "\\n");
const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const answer = (message) => {
  const params = message.params || {};
  switch (message.method) {
    case "initialize": return write({ id: message.id, result: {} });
    case "account/read": return write({ id: message.id, result: { account: { type: "chatgpt", email: "eval@example.com" } } });
    case "account/rateLimits/read": return write({ id: message.id, result: { rateLimits: { limitId: "codex", primary: null, secondary: null }, rateLimitsByLimitId: null } });
    case "model/list": return write({ id: message.id, result: { data: [{ model: "gpt-6-luna", displayName: "GPT-6 Luna" }] } });
    case "plugin/list": return write({ id: message.id, result: { marketplaces: [] } });
    case "config/read": return write({ id: message.id, result: { config: { mcp_servers: {} }, layers: [] } });
    case "config/batchWrite": return write({ id: message.id, result: {} });
    case "thread/name/set": return write({ id: message.id, result: {} });
    case "thread/start": return write({ id: message.id, result: { thread: { id: "thread-" + (++threads), turns: [] } } });
    case "thread/resume": return write({ id: message.id, result: { thread: { id: params.threadId, turns: [] } } });
    case "thread/unsubscribe": return write({ id: message.id, result: { status: "Unsubscribed" } });
    case "turn/start": {
      const turnId = "turn-" + (++turns);
      const text = (params.input || []).map((item) => item.text || "").join("\\n");
      log({ method: "turn", text });
      write({ id: message.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
      write({ method: "turn/started", params: { threadId: params.threadId, turn: { id: turnId } } });
      setTimeout(() => {
        write({ method: "item/completed", params: { threadId: params.threadId, turnId, item: { type: "agentMessage", id: "m-" + turnId, text: "已记录。", phase: "final_answer" } } });
        write({ method: "turn/completed", params: { threadId: params.threadId, turn: { id: turnId, status: "completed" } } });
      }, 5);
      return;
    }
    default: return write({ id: message.id, error: { code: -32601, message: "Method not found: " + message.method } });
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
    }
    newline = buffer.indexOf("\\n");
  }
});
`;
    await writeFile(evalFakeCodex, fakeCodexScript, { mode: 0o755 });

    const directCalls: Array<{ messages: Array<{ role: string; content: string }> }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const parsedBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const rawMessages =
          isDynamicRecord(parsedBody) && Array.isArray(parsedBody.messages) ? parsedBody.messages : [];
        const messages: Array<{ role: string; content: string }> = [];
        for (const item of rawMessages) {
          if (isDynamicRecord(item) && typeof item.role === "string" && typeof item.content === "string") {
            messages.push({ role: item.role, content: item.content });
          }
        }
        directCalls.push({ messages });
        const lastContent = messages.at(-1)?.content ?? "";
        let reply: unknown;
        if (lastContent.includes("<<OPENBOT_MEMORY_DREAM_VERIFICATION>>")) {
          reply = { approved: true };
        } else if (lastContent.includes("<<OPENBOT_MEMORY_DREAM_PROPOSAL>>")) {
          if (lastContent.includes("这次继续按上次确定方案执行")) {
            reply = { action: "search_history", query: "新加坡方案" };
          } else {
            reply = { operations: [] };
          }
        } else {
          const retrieval = JSON.parse(lastContent);
          const firstExcerpt =
            isDynamicRecord(retrieval) && Array.isArray(retrieval.excerpts) ? retrieval.excerpts[0] : null;
          const citedId =
            isDynamicRecord(firstExcerpt) && typeof firstExcerpt.id === "string" ? firstExcerpt.id : "missing-hist";
          reply = {
            operations: [
              {
                type: "add",
                text: "生产服务部署在新加坡区域。",
                inclusion: "searchable",
                sourceEvidenceIds: [citedId],
              },
            ],
          };
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(reply) } }] }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Failed to bind mock HTTP server.");
    const endpointUrl = `http://127.0.0.1:${address.port}/v1/chat/completions`;

    const unused = () => Effect.die(new Error("Not used by this eval."));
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

    const database = new OpenBotDatabase(userData);
    const store = new AgentStore(userData, evalHome, database);
    const mailbox = new MailboxStore(userData, store.sharedRoot, store.database);
    const service = new AgentService({
      store,
      mailbox,
      browser,
      preferredProvider: "codex",
      memoryReviewIdleMs: 1_500,
      memoryDreamDebounceMs: 100,
      memoryDreamRetryDelayMs: 20,
      skillLearning: () => "off",
      memoryDreamDirectModel: () => ({ endpointUrl, model: "dream-direct-test" }),
      offProviders: AGENT_PROVIDERS.filter((provider) => provider !== "codex"),
    });

    const waitFor = async <T>(
      label: string,
      read: () => T | null | undefined | false,
      timeoutMs = 20_000,
    ): Promise<T> => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const value = read();
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
        await new Promise((done) => setTimeout(done, 25));
      }
    };
    const ended = (status: string | undefined) =>
      status === "completed" || status === "failed" || status === "interrupted" || status === "cancelled";

    try {
      await runCauseEffect(service.initialize());
      const agent = await runCauseEffect(
        service.createAgent({
          name: "DirectDreamer",
          description: "Tests direct-model Dream retrieval.",
          avatarSeed: "direct-dreamer",
          avatarHue: null,
          provider: "codex",
          model: "gpt-6-luna",
          initialMessage: "你好。",
        }),
      );
      await waitFor("initial turn", () =>
        service.listQueue(agent.id).deliveries.every((delivery) => ended(delivery.status)),
      );

      const sideTask = await runCauseEffect(
        service.startTask({ agentId: agent.id, text: "新加坡方案确定：部署在新加坡区域节点。" }),
      );
      await waitFor("side task turn", () =>
        service.readTask(agent.id, sideTask.id).messages.some((message) => message.author === "assistant"),
      );
      await waitFor("prior dream pass processed", () => {
        const pending = database.connection
          .prepare("SELECT COUNT(*) AS count FROM agent_memory_dream_evidence WHERE agent_id = ?")
          .get(agent.id);
        return directCalls.length >= 1 && Number(pending?.count ?? 0) === 0;
      });

      const receipt = await runCauseEffect(
        service.sendMessage({ agentId: agent.id, text: "这次继续按上次确定方案执行。", attachmentDraftIds: [] }),
      );
      const deliveryId = receipt.deliveries[0]?.id;
      if (!deliveryId) throw new Error("Missing delivery ID.");
      await waitFor("direct turn", () => {
        const status = mailbox.getDelivery(deliveryId)?.delivery.status;
        return ended(status) ? status : null;
      });

      const fact = "生产服务部署在新加坡区域。";
      await waitFor("direct dream memory saved", () =>
        service.listMemories(agent.id).find((entry) => entry.text === fact),
      );
      const rawCodexLogs = await readJsonl<{ method: string; text?: string }>(logPath);
      const cliDreamTurns = rawCodexLogs.filter(
        (entry) =>
          entry.text?.includes("<<OPENBOT_MEMORY_DREAM_PROPOSAL>>") ||
          entry.text?.includes("<<OPENBOT_MEMORY_DREAM_VERIFICATION>>"),
      );
      const verificationCall =
        directCalls
          .findLast((call) => call.messages.at(-1)?.content.includes("<<OPENBOT_MEMORY_DREAM_VERIFICATION>>"))
          ?.messages.at(-1)?.content ?? "";
      const performedSearchHistory = directCalls.some((call) =>
        call.messages.some((message) => message.role === "assistant" && message.content.includes('"search_history"')),
      );
      const verificationInput = JSON.parse(
        verificationCall.split("<dream_input>\n")[1]?.split("\n</dream_input>")[0] ?? "{}",
      );
      const historyEvidenceCount =
        isDynamicRecord(verificationInput) && Array.isArray(verificationInput.historyEvidence)
          ? verificationInput.historyEvidence.length
          : 0;
      const newEvidenceCount =
        isDynamicRecord(verificationInput) && Array.isArray(verificationInput.newEvidence)
          ? verificationInput.newEvidence.length
          : -1;

      const checks: BehaviorEvalCheck[] = [
        {
          name: "direct model executed bounded search_history lookup, proposal, and slim verification",
          passed: performedSearchHistory && historyEvidenceCount >= 1 && newEvidenceCount === 0,
          detail: {
            calls: directCalls.length,
            performedSearchHistory,
            historyEvidenceCount,
            newEvidenceCount,
          },
        },
        {
          name: "Dream persisted cited side-thread memory with zero CLI profile-client turns",
          passed: service.listMemories(agent.id).some((entry) => entry.text === fact) && cliDreamTurns.length === 0,
        },
      ];

      return {
        provider: "codex",
        scenarioTime: clock.iso(),
        deliveredMessages: [fact],
        toolCalls: [{ tool: "dream.search_history", arguments: { query: "新加坡方案" } }],
        memoryDiff: {
          before: [],
          after: service.listMemories(agent.id).map((entry) => entry.text),
        },
        skillAudit: [],
        checks,
      };
    } finally {
      await runCauseEffect(service.stop());
      database.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
};

const dreamToollessIsolationGateScenario: BehaviorEvalScenarioRunner = {
  id: "dream-toolless-isolation-gate",
  description:
    "Verify MemoryDreams skips provider-backed Dream turns for providers lacking native toollessIsolation when no direct model is configured.",
  startTime: "2026-11-26T20:00:00.000Z",
  async run({ root, clock }) {
    const userData = join(root, "user-data");
    await mkdir(userData, { recursive: true });
    const database = new OpenBotDatabase(userData);
    await runCauseEffect(database.initialize());
    let createProfileCalls = 0;

    const agentStore = new AgentStore(userData, evalHome, database);
    await runCauseEffect(agentStore.initialize());
    const acpAgent = await runCauseEffect(
      agentStore.createAgent({
        name: "AcpGate",
        description: "Checks ACP toollessIsolation gate.",
        avatarSeed: "acp-gate",
        avatarHue: null,
        provider: "acp",
        model: "default",
      }),
    );
    const museAgent = await runCauseEffect(
      agentStore.createAgent({
        name: "MuseGate",
        description: "Checks Muse toollessIsolation gate.",
        avatarSeed: "muse-gate",
        avatarHue: null,
        provider: "muse",
        model: "default",
      }),
    );
    const dreams = new MemoryDreams({
      database,
      profileClients: new ProfileClients(),
      listAgents: () => [acpAgent, museAgent],
      models: () =>
        Effect.succeed([
          {
            provider: "acp",
            id: "default",
            name: "Default",
            description: "",
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: ["medium"],
          },
          {
            provider: "muse",
            id: "default",
            name: "Default",
            description: "",
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: ["medium"],
          },
        ]),
      createProfileClient: () => {
        createProfileCalls += 1;
        throw new Error("createProfileClient must not run for unsupported toollessIsolation providers.");
      },
      usageObserver: () => () => {},
      redact: (text) => text,
      stopping: () => false,
      memories: {
        reviewBase: () => ({ epoch: 1, fingerprint: "fp", limit: 20, essentialBytes: 0, memories: [] }),
        applyDream: () => ({ outcome: "committed", changes: [] }),
      },
      memoryChanged: () => {},
      appendSystemMessage: () => {},
      directModel: () => null,
      debounceMs: 40,
      retryDelayMs: 10,
      pollMs: 60_000,
    });

    try {
      await runCauseEffect(dreams.start());
      await runCauseEffect(
        dreams.record({
          agentId: acpAgent.id,
          threadId: null,
          turnId: "t-acp",
          messages: [
            { id: "u1", author: "user", text: "记住我在上海办公。", createdAt: clock.iso(), status: "completed" },
            { id: "a1", author: "assistant", text: "好的。", createdAt: clock.iso(), status: "completed" },
          ],
        }),
      );
      await runCauseEffect(
        dreams.record({
          agentId: museAgent.id,
          threadId: null,
          turnId: "t-muse",
          messages: [
            { id: "u2", author: "user", text: "记住我使用 TypeScript。", createdAt: clock.iso(), status: "completed" },
            { id: "a2", author: "assistant", text: "好的。", createdAt: clock.iso(), status: "completed" },
          ],
        }),
      );
      await new Promise((done) => setTimeout(done, 250));

      const pendingRow = database.connection.prepare("SELECT COUNT(*) AS count FROM agent_memory_dream_evidence").get();

      const checks: BehaviorEvalCheck[] = [
        {
          name: "createProfileClient is never invoked for permission-denied or none toollessIsolation providers",
          passed: createProfileCalls === 0,
          detail: { createProfileCalls },
        },
        {
          name: "pending Dream evidence remains preserved rather than silently discarded",
          passed: Number(pendingRow?.count ?? 0) === 2,
          detail: { pendingCount: Number(pendingRow?.count ?? 0) },
        },
      ];

      return {
        provider: "acp",
        scenarioTime: clock.iso(),
        capabilities: {
          instructionChannel: agentProviderDescriptor("acp").instructionChannel,
          toollessIsolation: agentProviderDescriptor("acp").toollessIsolation,
          skillDiscoveryMode: agentProviderDescriptor("acp").skillDiscoveryMode,
        },
        deliveredMessages: [],
        toolCalls: [],
        memoryDiff: { before: [], after: [] },
        skillAudit: [],
        checks,
      };
    } finally {
      await runCauseEffect(dreams.dispose());
      database.close();
    }
  },
};

const skillSidecarMetadataAndNativeAuditScenario: BehaviorEvalScenarioRunner = {
  id: "skill-sidecar-metadata-and-native-audit",
  description:
    "Verify installed skills write .openbot-skill-meta.json, native reads resolve exact skillId and revision, and activation replay is idempotent.",
  startTime: "2026-11-26T21:00:00.000Z",
  async run({ root, clock }) {
    const callerWorkspace = join(root, "caller-ws");
    const otherWorkspace = join(root, "other-ws");
    const userData = join(root, "user-data");
    const slug = "report-format";
    await mkdir(join(callerWorkspace, "drafts/v1"), { recursive: true });
    await mkdir(join(callerWorkspace, "drafts/v2"), { recursive: true });
    await mkdir(join(callerWorkspace, ".agents/skills/openbot-site-hosting"), { recursive: true });
    await mkdir(otherWorkspace, { recursive: true });
    await mkdir(userData, { recursive: true });

    const v1 = `---\nname: ${slug}\ndescription: Format weekly reports cleanly.\n---\nStep 1.\n`;
    const v2 = `---\nname: ${slug}\ndescription: Format weekly reports cleanly.\n---\nStep 1.\nStep 2.\n`;
    await writeFile(join(callerWorkspace, "drafts/v1/SKILL.md"), v1, "utf8");
    await writeFile(join(callerWorkspace, "drafts/v2/SKILL.md"), v2, "utf8");
    await writeFile(
      join(callerWorkspace, ".agents/skills/openbot-site-hosting/SKILL.md"),
      "---\nname: openbot-site-hosting\ndescription: Host static sites.\n---\nManaged body.\n",
      "utf8",
    );
    await writeFile(
      join(callerWorkspace, ".agents/skills/openbot-site-hosting", SKILL_OWNERSHIP_MARKER),
      JSON.stringify({ managedBy: "openbot", slug: "openbot-site-hosting", version: 3 }),
      "utf8",
    );

    const agents = [sampleAgent("caller", "codex", callerWorkspace), sampleAgent("other", "claude", otherWorkspace)];
    const library = new LocalSkillLibrary(join(root, "library"), () => agents);
    const network = () => Effect.die(new Error("Offline local test"));
    const marketplace = new SkillMarketplaceService(
      { requestAuthorized: network, downloadAuthorized: network, resolveApiUrl: (value) => value },
      () => agents,
      () => Effect.void,
      library,
    );
    const tools = localSkillTools(marketplace);

    const created = await runCauseEffect(
      runLocalSkillTool(tools, "caller", "create_skill", { sourcePath: "drafts/v1" }, (target) => target ?? "caller"),
    );
    const createdId = "id" in created && typeof created.id === "string" ? created.id : "";
    await runCauseEffect(
      runLocalSkillTool(
        tools,
        "caller",
        "install_local_skill",
        { agentId: "other", skillId: createdId, revision: 1 },
        (target) => target ?? "caller",
      ),
    );
    await runCauseEffect(
      runLocalSkillTool(
        tools,
        "caller",
        "revise_skill",
        { skillId: createdId, expectedRevision: 1, sourcePath: "drafts/v2" },
        (target) => target ?? "caller",
      ),
    );
    await runCauseEffect(
      runLocalSkillTool(
        tools,
        "caller",
        "set_skill_enabled",
        { skillId: createdId, enabled: false },
        (target) => target ?? "caller",
      ),
    );
    await runCauseEffect(
      runLocalSkillTool(
        tools,
        "caller",
        "set_skill_enabled",
        { skillId: createdId, enabled: true },
        (target) => target ?? "caller",
      ),
    );

    const callerSidecar = parseSkillMetadata(
      await readFile(join(callerWorkspace, ".agents/skills", slug, SKILL_METADATA_FILE), "utf8"),
    );
    const otherSidecar = parseSkillMetadata(
      await readFile(join(otherWorkspace, ".claude/skills", slug, SKILL_METADATA_FILE), "utf8"),
    );
    const callerIdentity = await runCauseEffect(
      resolveSkillLoadIdentity(
        { skill: slug, path: `.agents/skills/${slug}/SKILL.md` },
        { cwd: callerWorkspace, workspace: callerWorkspace, provider: "codex" },
      ),
    );

    await unlink(join(otherWorkspace, ".claude/skills", slug, SKILL_METADATA_FILE));
    const otherFallbackIdentity = await runCauseEffect(
      resolveSkillLoadIdentity(
        { skill: slug, path: `.claude/skills/${slug}/SKILL.md` },
        { cwd: otherWorkspace, workspace: otherWorkspace, provider: "claude" },
      ),
    );
    const managedIdentity = await runCauseEffect(
      resolveSkillLoadIdentity(
        { skill: "openbot-site-hosting", path: ".agents/skills/openbot-site-hosting/SKILL.md" },
        { cwd: callerWorkspace, workspace: callerWorkspace, provider: "codex" },
      ),
    );

    const database = new OpenBotDatabase(userData);
    await runCauseEffect(database.initialize());
    try {
      const store = new AgentStore(userData, evalHome, database);
      await runCauseEffect(store.initialize());
      const persisted = await runCauseEffect(
        store.createAgent({
          name: "AuditCaller",
          description: "Checks idempotent skill activation records.",
          avatarSeed: "audit-caller",
          avatarHue: null,
          provider: "codex",
          model: "gpt-6-luna",
        }),
      );
      const activations = new SkillActivationStore(database);
      const event = {
        agentId: persisted.id,
        eventId: "load:sess-1:item-1:report-format",
        sessionId: "sess-1",
        turnId: "turn-1",
        provider: "codex",
        stage: "load" as const,
        skillId: createdId,
        slug,
        revision: 2,
        origin: "local" as const,
        source: "native_read" as const,
        reason: null,
        occurredAt: clock.iso(),
      };
      const firstInsert = activations.record(event);
      const secondInsert = activations.record(event);
      const settledFirst = activations.recordSettledTurn({
        agentId: persisted.id,
        sessionId: "sess-1",
        turnId: "turn-1",
        provider: "codex",
        occurredAt: clock.iso(),
      });
      const settledReplay = activations.recordSettledTurn({
        agentId: persisted.id,
        sessionId: "sess-1",
        turnId: "turn-1",
        provider: "codex",
        occurredAt: clock.iso(),
      });
      const storedRows = activations.listForAgent(persisted.id);

      const checks: BehaviorEvalCheck[] = [
        {
          name: "sidecar metadata preserves distinct local revisions across toggle and revise",
          passed:
            callerSidecar?.skillId === createdId &&
            callerSidecar?.revision === 2 &&
            callerSidecar?.origin === "local" &&
            otherSidecar?.skillId === createdId &&
            otherSidecar?.revision === 1,
          detail: { callerSidecar, otherSidecar },
        },
        {
          name: "resolveSkillLoadIdentity resolves exact skillId and revision across sidecar, lock fallback, and managed marker",
          passed:
            callerIdentity.skillId === createdId &&
            callerIdentity.revision === 2 &&
            callerIdentity.origin === "local" &&
            otherFallbackIdentity.skillId === createdId &&
            otherFallbackIdentity.revision === 1 &&
            otherFallbackIdentity.origin === "local" &&
            managedIdentity.skillId === "managed:openbot-site-hosting" &&
            managedIdentity.revision === 3 &&
            managedIdentity.origin === "managed",
          detail: { callerIdentity, otherFallbackIdentity, managedIdentity },
        },
        {
          name: "replayed eventId and settled-turn verification record at most one row per stage",
          passed: firstInsert && !secondInsert && settledFirst === 1 && settledReplay === 0 && storedRows.length === 2,
          detail: { firstInsert, secondInsert, settledFirst, settledReplay, storedRows },
        },
      ];

      return {
        provider: "codex",
        scenarioTime: clock.iso(),
        deliveredMessages: [],
        toolCalls: [],
        memoryDiff: { before: [], after: [] },
        skillAudit: storedRows.map((row) => ({
          skill: row.slug,
          stage: row.stage === "verified_result" ? ("verified" as const) : row.stage,
          revision: row.revision === null ? null : String(row.revision),
        })),
        checks,
      };
    } finally {
      database.close();
    }
  },
};

const skillMcpDiscoveryCjkAndIsolationScenario: BehaviorEvalScenarioRunner = {
  id: "skill-mcp-discovery-cjk-and-isolation",
  description:
    "Verify authorized MCP skill_search and skill_read support exact names, Chinese lexical ranking, revision checks, and agent/folder isolation.",
  startTime: "2026-11-26T21:15:00.000Z",
  async run({ root, clock }) {
    const targetWorkspace = join(root, "target-ws");
    const otherWorkspace = join(root, "other-ws");
    const homeSkillDir = join(evalHome, ".agents/skills/home-deploy-guide");
    await mkdir(join(targetWorkspace, "drafts/weekly"), { recursive: true });
    await mkdir(join(targetWorkspace, "drafts/disabled"), { recursive: true });
    await mkdir(join(targetWorkspace, ".agents/skills/openbot-site-hosting"), { recursive: true });
    await mkdir(join(otherWorkspace, "drafts/private"), { recursive: true });
    await mkdir(homeSkillDir, { recursive: true });

    await writeFile(
      join(targetWorkspace, "drafts/weekly/SKILL.md"),
      "---\nname: weekly-report\ndescription: 生成每周中文周报与总结。\n---\n1. 汇总本周数据。\n2. 输出中文周报。\n",
      "utf8",
    );
    await writeFile(join(targetWorkspace, "drafts/weekly/template.md"), "# 周报模板\n", "utf8");
    await writeFile(
      join(targetWorkspace, "drafts/disabled/SKILL.md"),
      "---\nname: disabled-secret-skill\ndescription: Disabled workflow with SECRET_SHOULD_NOT_APPEAR.\n---\nHidden body.\n",
      "utf8",
    );
    await writeFile(
      join(targetWorkspace, ".agents/skills/openbot-site-hosting/SKILL.md"),
      "---\nname: openbot-site-hosting\ndescription: Host static sites.\n---\nSite body.\n",
      "utf8",
    );
    await writeFile(
      join(targetWorkspace, ".agents/skills/openbot-site-hosting", SKILL_OWNERSHIP_MARKER),
      JSON.stringify({ managedBy: "openbot", slug: "openbot-site-hosting", version: 2 }),
      "utf8",
    );
    await writeFile(
      join(otherWorkspace, "drafts/private/SKILL.md"),
      "---\nname: private-other-skill\ndescription: Only belongs to another agent.\n---\nOther body.\n",
      "utf8",
    );
    await writeFile(
      join(homeSkillDir, "SKILL.md"),
      "---\nname: home-deploy-guide\ndescription: 发布部署流程说明与检查单。\n---\nDeploy steps.\n",
      "utf8",
    );

    const targetAgent = sampleAgent("target-agent", "acp", targetWorkspace);
    const otherAgent = sampleAgent("other-agent", "codex", otherWorkspace);
    const agents = [targetAgent, otherAgent];
    const library = new LocalSkillLibrary(join(root, "library"), () => agents);
    const network = () => Effect.die(new Error("Offline local test"));
    const marketplace = new SkillMarketplaceService(
      { requestAuthorized: network, downloadAuthorized: network, resolveApiUrl: (value) => value },
      () => agents,
      () => Effect.void,
      library,
    );
    const tools = localSkillTools(marketplace);

    try {
      await runCauseEffect(
        runLocalSkillTool(
          tools,
          "target-agent",
          "create_skill",
          { sourcePath: "drafts/weekly" },
          (id) => id ?? "target-agent",
        ),
      );
      const disabled = await runCauseEffect(
        runLocalSkillTool(
          tools,
          "target-agent",
          "create_skill",
          { sourcePath: "drafts/disabled" },
          (id) => id ?? "target-agent",
        ),
      );
      const disabledId = "id" in disabled && typeof disabled.id === "string" ? disabled.id : "";
      await runCauseEffect(
        runLocalSkillTool(
          tools,
          "target-agent",
          "set_skill_enabled",
          { skillId: disabledId, enabled: false },
          (id) => id ?? "target-agent",
        ),
      );
      await runCauseEffect(
        runLocalSkillTool(
          tools,
          "other-agent",
          "create_skill",
          { sourcePath: "drafts/private" },
          (id) => id ?? "other-agent",
        ),
      );

      const exactSearch = await runCauseEffect(searchAuthorizedSkills(targetAgent, "weekly-report"));
      const cjkSearch = await runCauseEffect(searchAuthorizedSkills(targetAgent, "中文周报"));
      const disabledSearch = await runCauseEffect(searchAuthorizedSkills(targetAgent, "disabled-secret-skill"));
      const otherSearch = await runCauseEffect(searchAuthorizedSkills(targetAgent, "private-other-skill"));
      const homeVisible = await runCauseEffect(searchAuthorizedSkills(targetAgent, "home-deploy-guide"));
      const homeExcluded = await runCauseEffect(
        searchAuthorizedSkills(
          { ...targetAgent, excludedFolders: [join(evalHome, ".agents/skills")] },
          "home-deploy-guide",
        ),
      );

      const readOk = await runCauseEffect(readAuthorizedSkill(targetAgent, { slug: "weekly-report", revision: 1 }));
      const wrongRev = await runCauseEffect(
        Effect.result(readAuthorizedSkill(targetAgent, { slug: "weekly-report", revision: 99 })),
      );
      const unauthorizedRead = await runCauseEffect(
        Effect.result(readAuthorizedSkill(targetAgent, { slug: "private-other-skill" })),
      );

      const checks: BehaviorEvalCheck[] = [
        {
          name: "exact slug search ranks exact match first and Chinese partial query matches weekly-report",
          passed:
            exactSearch.skills[0]?.slug === "weekly-report" &&
            exactSearch.skills[0]?.reason === "exact-name" &&
            cjkSearch.skills[0]?.slug === "weekly-report" &&
            cjkSearch.skills[0]?.revision === 1,
          detail: { exactSearch, cjkSearch },
        },
        {
          name: "disabled, other-agent, and excluded-folder home skills stay hidden",
          passed:
            disabledSearch.skills.length === 0 &&
            otherSearch.skills.length === 0 &&
            homeVisible.skills.some((item) => item.slug === "home-deploy-guide" && item.origin === "home") &&
            !homeExcluded.skills.some((item) => item.slug === "home-deploy-guide"),
          detail: {
            disabledSearch: disabledSearch.skills.length,
            otherSearch: otherSearch.skills.length,
            homeVisible: homeVisible.skills,
            homeExcluded: homeExcluded.skills.length,
          },
        },
        {
          name: "skill_read returns helper files for matching revision and rejects wrong revision or unauthorized skill",
          passed:
            readOk.revision === 1 &&
            readOk.files.includes("template.md") &&
            readOk.instructions.includes("汇总本周数据") &&
            Result.isFailure(wrongRev) &&
            Result.isFailure(unauthorizedRead),
        },
      ];

      return {
        provider: "acp",
        scenarioTime: clock.iso(),
        capabilities: {
          instructionChannel: agentProviderDescriptor("acp").instructionChannel,
          toollessIsolation: agentProviderDescriptor("acp").toollessIsolation,
          skillDiscoveryMode: agentProviderDescriptor("acp").skillDiscoveryMode,
        },
        deliveredMessages: [],
        toolCalls: [],
        memoryDiff: { before: [], after: [] },
        skillAudit: [],
        checks,
      };
    } finally {
      await rm(homeSkillDir, { recursive: true, force: true });
    }
  },
};

const skillAcpInstructionsSplitAndAuditStagesScenario: BehaviorEvalScenarioRunner = {
  id: "skill-acp-instructions-split-and-audit-stages",
  description:
    "Verify instructions providers replace the 100-skill dump with MCP discovery tools and settled turns record distinct match, load, and verified_result stages.",
  startTime: "2026-11-26T21:30:00.000Z",
  async run({ root, workspace, clock }) {
    const sampleHomeSkills = Array.from({ length: 5 }, (_, index) => ({
      slug: `home-skill-${index}`,
      description: `Home helper ${index}`,
      directory: join(evalHome, ".agents/skills", `home-skill-${index}`),
      file: join(evalHome, ".agents/skills", `home-skill-${index}`, "SKILL.md"),
    }));
    const sharedRoot = join(root, "shared");
    const acpTools = visibleDynamicTools("acp")[0]?.tools.map((tool) => tool.name) ?? [];
    const agTools = visibleDynamicTools("antigravity")[0]?.tools.map((tool) => tool.name) ?? [];
    const codexTools = visibleDynamicTools("codex")[0]?.tools.map((tool) => tool.name) ?? [];
    const claudeTools = visibleDynamicTools("claude")[0]?.tools.map((tool) => tool.name) ?? [];

    const userData = join(root, "user-data");
    const logPath = join(root, "codex-skill-audit.jsonl");
    await mkdir(userData, { recursive: true });
    const fakeCodexScript = `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.160.1\\n");
  process.exit(0);
}
const LOG = ${JSON.stringify(logPath)};
let buffer = "";
let threads = 0;
let turns = 0;
const waiting = new Map();
const log = (entry) => fs.appendFileSync(LOG, JSON.stringify(entry) + "\\n");
const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const finish = (turn, text) => {
  const item = { type: "agentMessage", id: "message-" + turn.turnId, text, phase: "final_answer" };
  write({ method: "item/completed", params: { threadId: turn.threadId, turnId: turn.turnId, item } });
  write({ method: "turn/completed", params: { threadId: turn.threadId, turn: { id: turn.turnId, status: "completed" } } });
};
const callNext = (turn) => {
  const call = turn.calls.shift();
  if (!call) return setTimeout(() => finish(turn, "Skill turn complete."), 5);
  const id = "tool-" + turn.turnId + "-" + turn.calls.length;
  waiting.set(id, { turn, call });
  write({ id, method: "item/tool/call", params: { threadId: turn.threadId, turnId: turn.turnId, callId: "call-" + id, namespace: "openbot", tool: call.tool, arguments: call.arguments } });
};
const answer = (message) => {
  const params = message.params || {};
  switch (message.method) {
    case "initialize": return write({ id: message.id, result: {} });
    case "account/read": return write({ id: message.id, result: { account: { type: "chatgpt", email: "eval@example.com" } } });
    case "account/rateLimits/read": return write({ id: message.id, result: { rateLimits: { limitId: "codex", primary: null, secondary: null }, rateLimitsByLimitId: null } });
    case "model/list": return write({ id: message.id, result: { data: [{ model: "gpt-6-luna", displayName: "GPT-6 Luna" }] } });
    case "plugin/list": return write({ id: message.id, result: { marketplaces: [] } });
    case "config/read": return write({ id: message.id, result: { config: { mcp_servers: {} }, layers: [] } });
    case "config/batchWrite": return write({ id: message.id, result: {} });
    case "thread/name/set": return write({ id: message.id, result: {} });
    case "thread/start": return write({ id: message.id, result: { thread: { id: "thread-" + (++threads), turns: [] } } });
    case "thread/resume": return write({ id: message.id, result: { thread: { id: params.threadId, turns: [] } } });
    case "thread/unsubscribe": return write({ id: message.id, result: { status: "Unsubscribed" } });
    case "turn/start": {
      const turnId = "turn-" + (++turns);
      const text = (params.input || []).map((item) => item.text || "").join("\\n");
      write({ id: message.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
      write({ method: "turn/started", params: { threadId: params.threadId, turn: { id: turnId } } });
      const named = /<<CALLS([\\s\\S]*?)CALLS>>/.exec(text.split("--- current message ---").at(-1) || text);
      const calls = named ? JSON.parse(named[1]) : [];
      const turn = { threadId: params.threadId, turnId, calls };
      return callNext(turn);
    }
    default: return write({ id: message.id, error: { code: -32601, message: "Method not found: " + message.method } });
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
        const { turn, call } = waiting.get(message.id);
        waiting.delete(message.id);
        log({ method: "toolResult", tool: call.tool, arguments: call.arguments, result: message.result });
        callNext(turn);
      }
    }
    newline = buffer.indexOf("\\n");
  }
});
`;
    await writeFile(evalFakeCodex, fakeCodexScript, { mode: 0o755 });

    const unused = () => Effect.die(new Error("Not used by this eval."));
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

    const database = new OpenBotDatabase(userData);
    const store = new AgentStore(userData, evalHome, database);
    const mailbox = new MailboxStore(userData, store.sharedRoot, store.database);
    const service = new AgentService({
      store,
      mailbox,
      browser,
      preferredProvider: "codex",
      memoryReviewInterval: () => 0,
      skillLearning: () => "off",
      offProviders: AGENT_PROVIDERS.filter((provider) => provider !== "codex"),
    });

    const waitFor = async <T>(
      label: string,
      read: () => T | null | undefined | false,
      timeoutMs = 20_000,
    ): Promise<T> => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const value = read();
        if (value) return value;
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
        await new Promise((done) => setTimeout(done, 25));
      }
    };
    const ended = (status: string | undefined) =>
      status === "completed" || status === "failed" || status === "interrupted" || status === "cancelled";

    try {
      await runCauseEffect(service.initialize());
      const agent = await runCauseEffect(
        service.createAgent({
          name: "SkillAuditor",
          description: "Exercises distinct skill activation stages.",
          avatarSeed: "skill-auditor",
          avatarHue: null,
          provider: "codex",
          model: "gpt-6-luna",
          initialMessage: "Ready.",
        }),
      );
      await waitFor("initial turn", () =>
        service.listQueue(agent.id).deliveries.every((delivery) => ended(delivery.status)),
      );

      await mkdir(join(agent.workspacePath, "drafts/v1"), { recursive: true });
      await mkdir(join(agent.workspacePath, "drafts/v2"), { recursive: true });
      await writeFile(
        join(agent.workspacePath, "drafts/v1/SKILL.md"),
        "---\nname: weekly-report\ndescription: 生成每周中文周报。\n---\nV1 steps.\n",
        "utf8",
      );
      await writeFile(
        join(agent.workspacePath, "drafts/v2/SKILL.md"),
        "---\nname: weekly-report\ndescription: 生成每周中文周报。\n---\nV2 steps.\n",
        "utf8",
      );
      const library = new LocalSkillLibrary(join(root, "audit-library"), () => service.listAgents());
      const network = () => Effect.die(new Error("Offline local test"));
      const marketplace = new SkillMarketplaceService(
        { requestAuthorized: network, downloadAuthorized: network, resolveApiUrl: (value) => value },
        () => service.listAgents(),
        () => Effect.void,
        library,
      );
      const tools = localSkillTools(marketplace);
      const created = await runCauseEffect(tools.create({ agentId: agent.id, sourcePath: "drafts/v1" }));
      await runCauseEffect(
        tools.revise({
          agentId: agent.id,
          skillId: created.id,
          expectedRevision: 1,
          sourcePath: "drafts/v2",
        }),
      );

      const r1 = await runCauseEffect(
        service.sendMessage({
          agentId: agent.id,
          text: `<<CALLS${JSON.stringify([
            { tool: "skill_search", arguments: { query: "中文周报" } },
            { tool: "skill_read", arguments: { slug: "weekly-report" } },
          ])}CALLS>>`,
          attachmentDraftIds: [],
        }),
      );
      const d1 = r1.deliveries[0]?.id ?? "";
      await waitFor("turn 1 settled", () => {
        const status = mailbox.getDelivery(d1)?.delivery.status;
        return ended(status) ? status : null;
      });
      await waitFor("turn 1 verified_result audit", () =>
        service.listSkillActivations(agent.id).some((entry) => entry.stage === "verified_result"),
      );

      const r2 = await runCauseEffect(
        service.sendMessage({
          agentId: agent.id,
          text: `<<CALLS${JSON.stringify([{ tool: "skill_search", arguments: { query: "weekly-report" } }])}CALLS>>`,
          attachmentDraftIds: [],
        }),
      );
      const d2 = r2.deliveries[0]?.id ?? "";
      await waitFor("turn 2 settled", () => {
        const status = mailbox.getDelivery(d2)?.delivery.status;
        return ended(status) ? status : null;
      });
      await waitFor("turn 2 match audit", () => service.listSkillActivations(agent.id, { stage: "match" }).length >= 2);

      const allActivations = service.listSkillActivations(agent.id);
      const matchRows = allActivations.filter((row) => row.stage === "match");
      const loadRows = allActivations.filter((row) => row.stage === "load");
      const verifiedRows = allActivations.filter((row) => row.stage === "verified_result");
      const matchOnlyTurnIds = [...new Set(matchRows.map((row) => row.turnId))].filter(
        (turnId) => !loadRows.some((row) => row.turnId === turnId),
      );
      const acpText = developerInstructions(
        sampleAgent("acp-1", "acp", workspace),
        sharedRoot,
        [],
        root,
        DEFAULT_AGENT_DEFAULTS,
        { homeSkills: sampleHomeSkills },
      );
      const antigravityText = developerInstructions(
        sampleAgent("ag-1", "antigravity", workspace),
        sharedRoot,
        [],
        root,
        DEFAULT_AGENT_DEFAULTS,
        { homeSkills: sampleHomeSkills },
      );
      const codexText = developerInstructions(
        sampleAgent("cx-1", "codex", workspace),
        sharedRoot,
        [],
        root,
        DEFAULT_AGENT_DEFAULTS,
        { homeSkills: sampleHomeSkills },
      );
      const toolCalls: BehaviorEvalToolCall[] = (
        await readJsonl<{
          method: string;
          tool?: string;
          arguments?: unknown;
          result?: unknown;
        }>(logPath)
      )
        .filter((entry) => entry.method === "toolResult" && entry.tool)
        .map((entry) => ({
          tool: entry.tool ?? "",
          arguments: entry.arguments ?? {},
          result: entry.result,
        }));

      const checks: BehaviorEvalCheck[] = [
        {
          name: "instructions providers omit home-skill dump and include on-demand discovery guidance and tools",
          passed:
            !acpText.includes("home-skill-0") &&
            acpText.includes("openbot.skill_search") &&
            !antigravityText.includes("home-skill-0") &&
            antigravityText.includes("openbot.skill_read") &&
            codexText.includes("home-skill-0") &&
            acpTools.includes("skill_search") &&
            acpTools.includes("skill_read") &&
            agTools.includes("skill_search") &&
            agTools.includes("skill_read") &&
            !codexTools.includes("skill_search") &&
            !claudeTools.includes("skill_search"),
          detail: { acpTools, agTools, codexTools },
        },
        {
          name: "settled turn with skill_read records distinct match, exact-revision load, and verified_result",
          passed:
            matchRows.length === 2 &&
            loadRows.length === 1 &&
            loadRows[0]?.skillId === created.id &&
            loadRows[0]?.revision === 2 &&
            loadRows[0]?.origin === "local" &&
            verifiedRows.length === 1 &&
            verifiedRows[0]?.turnId === loadRows[0]?.turnId &&
            verifiedRows[0]?.revision === 2,
          detail: allActivations,
        },
        {
          name: "match-only turn records match without load or verified_result",
          passed: matchOnlyTurnIds.length === 1 && !verifiedRows.some((row) => row.turnId === matchOnlyTurnIds[0]),
          detail: { matchOnlyTurnIds },
        },
      ];

      return {
        provider: "acp",
        scenarioTime: clock.iso(),
        capabilities: {
          instructionChannel: agentProviderDescriptor("acp").instructionChannel,
          toollessIsolation: agentProviderDescriptor("acp").toollessIsolation,
          skillDiscoveryMode: agentProviderDescriptor("acp").skillDiscoveryMode,
        },
        deliveredMessages: [],
        toolCalls,
        memoryDiff: { before: [], after: [] },
        skillAudit: allActivations.map((row) => ({
          skill: row.slug,
          stage: row.stage === "verified_result" ? ("verified" as const) : row.stage,
          revision: row.revision === null ? null : String(row.revision),
        })),
        checks,
      };
    } finally {
      await runCauseEffect(service.stop());
      database.close();
    }
  },
};

const skillActivationMigration71Scenario: BehaviorEvalScenarioRunner = {
  id: "skill-activation-migration-71",
  description:
    "Verify upgrading from schema v70 creates agent_skill_activations with idempotent event keys and ON DELETE CASCADE cleanup.",
  startTime: "2026-11-26T21:45:00.000Z",
  async run({ clock }) {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(
        "PRAGMA foreign_keys = ON; CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);",
      );
      migrateOpenBotDatabase(db, { throughVersion: 70 });
      db.prepare(
        `INSERT INTO projection_agents (agent_id, thread_id, model, updated_at, sort_order, agent_json, last_event_sequence)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run("agent-v71", "thread-v71", "gpt-6-luna", clock.iso(), 0, "{}", 1);

      migrateOpenBotDatabase(db);
      const versionRow = db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get();
      const insert = db.prepare(
        `INSERT OR IGNORE INTO agent_skill_activations (
          agent_id, event_id, session_id, turn_id, provider, stage,
          skill_id, slug, revision, origin, source, reason, occurred_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insert.run(
        "agent-v71",
        "evt-1",
        "sess-1",
        "turn-1",
        "acp",
        "load",
        "local-skill-1",
        "weekly-report",
        2,
        "local",
        "mcp_read",
        null,
        clock.iso(),
      );
      insert.run(
        "agent-v71",
        "evt-1",
        "sess-1",
        "turn-1",
        "acp",
        "load",
        "local-skill-1",
        "weekly-report",
        2,
        "local",
        "mcp_read",
        null,
        clock.iso(),
      );
      const countAfterReplay = db.prepare("SELECT COUNT(*) AS count FROM agent_skill_activations").get();
      db.prepare("DELETE FROM projection_agents WHERE agent_id = ?").run("agent-v71");
      const countAfterDelete = db.prepare("SELECT COUNT(*) AS count FROM agent_skill_activations").get();

      const checks: BehaviorEvalCheck[] = [
        {
          name: "migration v70->v71 advances schema version, preserves FK/PK replay idempotency, and cascades agent delete",
          passed:
            Number(versionRow?.version ?? 0) >= 71 &&
            Number(countAfterReplay?.count ?? -1) === 1 &&
            Number(countAfterDelete?.count ?? -1) === 0,
          detail: {
            version: Number(versionRow?.version ?? 0),
            countAfterReplay: Number(countAfterReplay?.count ?? -1),
            countAfterDelete: Number(countAfterDelete?.count ?? -1),
          },
        },
      ];

      return {
        provider: "acp",
        scenarioTime: clock.iso(),
        deliveredMessages: [],
        toolCalls: [],
        memoryDiff: { before: [], after: [] },
        skillAudit: [],
        checks,
      };
    } finally {
      db.close();
    }
  },
};

function unusedBrowserHost(): AgentBrowserHost {
  const unused = () => Effect.die(new Error("Not used by this eval."));
  return {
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
}

async function waitForCondition<T>(
  label: string,
  read: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
    await new Promise((done) => setTimeout(done, 25));
  }
}

function terminalDeliveryStatus(status: string | undefined): boolean {
  return status === "completed" || status === "failed" || status === "interrupted" || status === "cancelled";
}

function buildP3FakeCodexScript(logPath: string): string {
  return `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.160.1\\n");
  process.exit(0);
}
const LOG = ${JSON.stringify(logPath)};
let buffer = "";
let threads = 0;
let turns = 0;
const waiting = new Map();
const heldSteers = new Map();
const heldLate = new Map();
const log = (entry) => fs.appendFileSync(LOG, JSON.stringify(entry) + "\\n");
const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const finish = (turn, text, status = "completed") => {
  const item = { type: "agentMessage", id: "message-" + turn.turnId, text, phase: "final_answer" };
  write({ method: "item/completed", params: { threadId: turn.threadId, turnId: turn.turnId, item } });
  write({ method: "turn/completed", params: { threadId: turn.threadId, turn: { id: turn.turnId, status } } });
};
const callNext = (turn) => {
  const call = turn.calls.shift();
  if (!call) return setTimeout(() => finish(turn, "Codex done."), 5);
  const id = "tool-" + turn.turnId + "-" + turn.calls.length;
  waiting.set(id, { turn, call });
  write({ id, method: "item/tool/call", params: { threadId: turn.threadId, turnId: turn.turnId, callId: "call-" + id, namespace: "openbot", tool: call.tool, arguments: call.arguments } });
};
const answer = (message) => {
  const params = message.params || {};
  switch (message.method) {
    case "initialize": return write({ id: message.id, result: {} });
    case "account/read": return write({ id: message.id, result: { account: { type: "chatgpt", email: "eval@example.com" } } });
    case "account/rateLimits/read": return write({ id: message.id, result: { rateLimits: { limitId: "codex", primary: null, secondary: null }, rateLimitsByLimitId: null } });
    case "model/list": return write({ id: message.id, result: { data: [{ model: "gpt-6-luna", displayName: "GPT-6 Luna" }] } });
    case "plugin/list": return write({ id: message.id, result: { marketplaces: [] } });
    case "config/read": return write({ id: message.id, result: { config: { mcp_servers: {} }, layers: [] } });
    case "config/batchWrite": return write({ id: message.id, result: {} });
    case "thread/name/set": return write({ id: message.id, result: {} });
    case "thread/start": return write({ id: message.id, result: { thread: { id: "thread-" + (++threads), turns: [] } } });
    case "thread/resume": return write({ id: message.id, result: { thread: { id: params.threadId, turns: [] } } });
    case "thread/unsubscribe": return write({ id: message.id, result: { status: "Unsubscribed" } });
    case "turn/start": {
      const turnId = "turn-" + (++turns);
      const text = (params.input || []).map((item) => item.text || "").join("\\n");
      write({ id: message.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
      write({ method: "turn/started", params: { threadId: params.threadId, turn: { id: turnId } } });
      log({ method: "turnStart", threadId: params.threadId, turnId, text });
      const named = /<<CALLS([\\s\\S]*?)CALLS>>/.exec(text);
      const calls = named ? JSON.parse(named[1]) : [];
      const turn = { threadId: params.threadId, turnId, calls };
      if (calls.length > 0) return callNext(turn);
      if (text.includes("HOLD_LATE_COMPLETE")) {
        heldLate.set(params.threadId, turn);
        log({ method: "heldLateTurn", threadId: params.threadId, turnId });
        return;
      }
      if (text.includes("HOLD_STEER")) {
        heldSteers.set(params.threadId, turn);
        log({ method: "heldSteerTurn", threadId: params.threadId, turnId });
        return;
      }
      return setTimeout(() => finish(turn, "Codex done: " + text.slice(-40)), 5);
    }
    case "turn/steer": {
      const held = heldSteers.get(params.threadId);
      const steerText = (params.input || []).map((item) => item.text || "").join("\\n");
      log({ method: "turnSteer", threadId: params.threadId, text: steerText });
      if (!held) return write({ id: message.id, result: { turnId: "missing" } });
      heldSteers.delete(params.threadId);
      write({ id: message.id, result: { turnId: held.turnId } });
      return setTimeout(() => finish(held, "codex steered: " + steerText), 5);
    }
    case "turn/interrupt": {
      const held = heldLate.get(params.threadId);
      log({ method: "turnInterrupt", threadId: params.threadId });
      write({ id: message.id, result: {} });
      if (held) {
        heldLate.delete(params.threadId);
        setTimeout(() => finish(held, "LATE_RESULT_SHOULD_NOT_DELIVER", "completed"), 60);
      }
      return;
    }
    default: return write({ id: message.id, error: { code: -32601, message: "Method not found: " + message.method } });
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
        const { turn, call } = waiting.get(message.id);
        waiting.delete(message.id);
        log({ method: "toolResult", tool: call.tool, arguments: call.arguments, result: message.result });
        callNext(turn);
      }
    }
    newline = buffer.indexOf("\\n");
  }
});
`;
}

function buildP3FakeAcpScript(logPath: string): string {
  return `#!/usr/bin/env node
const fs = require("node:fs");
const LOG = ${JSON.stringify(logPath)};
const MODELS = { availableModels: [{ modelId: "quick", name: "Quick" }], currentModelId: "quick" };
const open = new Map();
let sessions = 0;
let buffer = "";
const log = (entry) => fs.appendFileSync(LOG, JSON.stringify(entry) + "\\n");
const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const say = (sessionId, text) =>
  write({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
const finish = (sessionId, reply) => {
  const req = open.get(sessionId);
  if (!req) return;
  open.delete(sessionId);
  write({ method: "session/update", params: { sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" } } });
  say(sessionId, reply);
  write({ id: req.id, result: { stopReason: "end_turn" } });
};
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let idx = buffer.indexOf("\\n"); idx >= 0; idx = buffer.indexOf("\\n")) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (!msg.method || msg.id === undefined) continue;
    const params = msg.params || {};
    if (msg.method === "initialize") {
      write({
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "p3-steer-acp", version: "1.0.0" },
          agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
          authMethods: [],
          _meta: { steering: { supported: true } },
        },
      });
    } else if (msg.method === "session/new") {
      sessions += 1;
      write({ id: msg.id, result: { sessionId: "acp-ses-" + sessions, models: MODELS } });
    } else if (msg.method === "session/prompt") {
      const sessionId = params.sessionId || "";
      const prompt = (params.prompt || []).map((b) => b.text || "").join("\\n");
      log({ event: "prompt", sessionId, text: prompt });
      if (!prompt.includes("HOLD_ACP_STEER")) {
        say(sessionId, "acp ready");
        write({ id: msg.id, result: { stopReason: "end_turn" } });
      } else {
        open.set(sessionId, msg);
        write({
          method: "session/update",
          params: {
            sessionId,
            update: { sessionUpdate: "tool_call", toolCallId: "tool-1", title: "ACP work", kind: "execute", status: "in_progress" },
          },
        });
        log({ event: "held", sessionId });
      }
    } else if (msg.method === "_session/steering") {
      const sessionId = params.sessionId || "";
      const text = (params.prompt || []).map((b) => b.text || "").join("\\n");
      log({ event: "steering", sessionId, text });
      if (!open.has(sessionId)) {
        write({ id: msg.id, result: { outcome: "promptRequired", reason: "noRunningTurn" } });
      } else {
        write({ id: msg.id, result: { outcome: "injected" } });
        finish(sessionId, "acp steered: " + text);
      }
    } else {
      write({ id: msg.id, result: {} });
    }
  }
});
setInterval(() => {}, 1000);
`;
}

const p3LiveTaskCorrectionCodexAndAcpScenario: BehaviorEvalScenarioRunner = {
  id: "p3-live-task-correction-codex-and-acp",
  description:
    "Steer live delegated tasks mid-flight on both Codex and ACP providers and verify activeOutcomes prompt gating.",
  startTime: "2026-11-26T22:00:00.000Z",
  async run({ root, clock }) {
    const userData = join(root, "p3-steer-data");
    const codexLog = join(root, "codex-steer.jsonl");
    const acpLog = join(root, "acp-steer.jsonl");
    const acpBin = join(root, "fake-p3-acp");
    await mkdir(userData, { recursive: true });
    await writeFile(evalFakeCodex, buildP3FakeCodexScript(codexLog), { mode: 0o755 });
    await writeFile(acpBin, buildP3FakeAcpScript(acpLog), { mode: 0o755 });

    const customAgents = new CustomAgentStore({ path: join(userData, "custom-agents.json"), cipher: xorCipher });
    await runCauseEffect(customAgents.load());
    await runCauseEffect(
      customAgents.save({
        id: "steer-acp",
        name: "Steer ACP",
        command: acpBin,
        args: [],
        env: [],
        usagePrompt: null,
      }),
    );

    const database = new OpenBotDatabase(userData);
    const store = new AgentStore(userData, evalHome, database);
    const mailbox = new MailboxStore(userData, store.sharedRoot, database);
    const service = new AgentService({
      store,
      mailbox,
      browser: unusedBrowserHost(),
      preferredProvider: "codex",
      offProviders: AGENT_PROVIDERS.filter((provider) => provider !== "codex" && provider !== "acp"),
      credentials: {
        apiKey: () => null,
        customProviders: () => [],
        mcpServers: () => [],
        customAgents: () => customAgents.configs(),
      },
    });

    try {
      await runCauseEffect(service.initialize());
      const codexAgent = await runCauseEffect(
        service.createAgent({
          name: "CodexSteerBot",
          description: "Handles Codex task steering",
          avatarSeed: "codex-steer",
          avatarHue: null,
          provider: "codex",
          model: "gpt-6-luna",
          initialMessage: "Hello.",
        }),
      );
      await waitForCondition("codex initial turn", () =>
        service.listQueue(codexAgent.id).deliveries.every((entry) => terminalDeliveryStatus(entry.status)),
      );

      const codexTask = await runCauseEffect(
        service.startTask({ agentId: codexAgent.id, text: "HOLD_STEER build theme" }),
      );
      await waitForCondition("codex task active hold", async () => {
        const logs = await readJsonl<{ method: string }>(codexLog);
        const snap = service.readTask(codexAgent.id, codexTask.id);
        return logs.some((entry) => entry.method === "heldSteerTurn") && snap.activeTurnId !== null;
      });
      const codexHeld = await waitForCondition(
        "codex task active turn",
        () => {
          const snap = service.readTask(codexAgent.id, codexTask.id);
          return snap.activeTurnId ? snap : null;
        },
        15_000,
      );
      await waitForCondition("codex heldSteerTurn logged", async () =>
        (await readJsonl<{ method: string }>(codexLog)).some((entry) => entry.method === "heldSteerTurn"),
      );

      await runCauseEffect(
        service.sendMessage({
          agentId: codexAgent.id,
          taskId: codexTask.id,
          text: "use blue theme",
          attachmentDraftIds: [],
        }),
      );
      const codexSettled = await waitForCondition("codex steered reply", () => {
        const snap = service.readTask(codexAgent.id, codexTask.id);
        return snap.activeTurnId === null &&
          snap.messages.some((message) => message.author === "assistant" && message.text.includes("codex steered:"))
          ? snap
          : null;
      });

      const acpAgent = await runCauseEffect(
        service.createAgent({
          name: "AcpSteerBot",
          description: "Handles ACP task steering",
          avatarSeed: "acp-steer",
          avatarHue: null,
          provider: "acp",
          model: "steer-acp/quick",
          initialMessage: "Hello.",
        }),
      );
      await waitForCondition("acp initial turn", () =>
        service.listQueue(acpAgent.id).deliveries.every((entry) => terminalDeliveryStatus(entry.status)),
      );

      const acpTask = await runCauseEffect(
        service.startTask({ agentId: acpAgent.id, text: "HOLD_ACP_STEER deploy green" }),
      );
      await waitForCondition("acp task held", async () => {
        const snap = service.readTask(acpAgent.id, acpTask.id);
        if (snap.activeTurnId === null) return null;
        const logs = await readJsonl<{ event: string }>(acpLog);
        return logs.some((entry) => entry.event === "held") ? snap : null;
      });

      await runCauseEffect(
        service.sendMessage({
          agentId: acpAgent.id,
          taskId: acpTask.id,
          text: "use green deploy",
          attachmentDraftIds: [],
        }),
      );
      const acpSettled = await waitForCondition("acp steered reply", () => {
        const snap = service.readTask(acpAgent.id, acpTask.id);
        return snap.activeTurnId === null &&
          snap.messages.some((message) => message.author === "assistant" && message.text.includes("acp steered:"))
          ? snap
          : null;
      });

      const codexLogs = await readJsonl<{ method: string; text?: string }>(codexLog);
      const acpLogs = await readJsonl<{ event: string; text?: string }>(acpLog);
      const withoutOutcomes = developerInstructionSections(
        codexAgent,
        join(evalHome, "shared"),
        [],
        "/automation",
        DEFAULT_AGENT_DEFAULTS,
      );
      const withOutcomes = developerInstructionSections(
        codexAgent,
        join(evalHome, "shared"),
        [],
        "/automation",
        DEFAULT_AGENT_DEFAULTS,
        { activeOutcomes: ["- [active] Ship release: Verify green checks"] },
      );

      const checks: BehaviorEvalCheck[] = [
        {
          name: "Codex live task correction steers running turn and settles once",
          passed:
            codexHeld.activeTurnId !== null &&
            codexLogs.some((entry) => entry.method === "turnSteer" && (entry.text ?? "").includes("use blue theme")) &&
            codexSettled.messages.some((message) => message.text.includes("use blue theme")),
        },
        {
          name: "ACP custom agent live task correction invokes _session/steering and completes",
          passed:
            acpLogs.some((entry) => entry.event === "steering" && (entry.text ?? "").includes("use green deploy")) &&
            acpSettled.messages.some((message) => message.text.includes("use green deploy")),
        },
        {
          name: "activeOutcomes developer instruction section renders only when active outcomes exist",
          passed:
            !renderInstructionSections(withoutOutcomes).includedIds.includes("active_outcomes") &&
            renderInstructionSections(withOutcomes).includedIds.includes("active_outcomes"),
        },
      ];

      return {
        provider: "acp",
        scenarioTime: clock.iso(),
        deliveredMessages: [
          ...codexSettled.messages.filter((m) => m.author === "assistant").map((m) => m.text),
          ...acpSettled.messages.filter((m) => m.author === "assistant").map((m) => m.text),
        ],
        toolCalls: [],
        memoryDiff: { before: [], after: [] },
        skillAudit: [],
        checks,
      };
    } finally {
      await runCauseEffect(service.stop());
      database.close();
    }
  },
};

const p3StoppedTaskAndOutcomeRejectLateResultScenario: BehaviorEvalScenarioRunner = {
  id: "p3-stopped-task-and-outcome-reject-late-result",
  description:
    "Stopped delegated tasks force late turn completions to interrupted, suppress late reports, and paused outcomes ignore late completions.",
  startTime: "2026-11-26T22:10:00.000Z",
  async run({ root, clock }) {
    const userData = join(root, "p3-stopped-data");
    const codexLog = join(root, "codex-stopped.jsonl");
    await mkdir(userData, { recursive: true });
    await writeFile(evalFakeCodex, buildP3FakeCodexScript(codexLog), { mode: 0o755 });

    const database = new OpenBotDatabase(userData);
    const store = new AgentStore(userData, evalHome, database);
    const mailbox = new MailboxStore(userData, store.sharedRoot, database);
    const service = new AgentService({
      store,
      mailbox,
      browser: unusedBrowserHost(),
      preferredProvider: "codex",
      offProviders: AGENT_PROVIDERS.filter((provider) => provider !== "codex"),
    });

    try {
      await runCauseEffect(service.initialize());
      const agent = await runCauseEffect(
        service.createAgent({
          name: "StopGuardBot",
          description: "Checks stop and late completion guards",
          avatarSeed: "stop-guard",
          avatarHue: null,
          provider: "codex",
          model: "gpt-6-luna",
          initialMessage: "Hello.",
        }),
      );
      await waitForCondition("initial turn", () =>
        service.listQueue(agent.id).deliveries.every((entry) => terminalDeliveryStatus(entry.status)),
      );

      const task = await runCauseEffect(
        service.startTask({ agentId: agent.id, text: "HOLD_LATE_COMPLETE slow release job" }),
      );
      const outcome = service.createOutcome({
        agentId: agent.id,
        title: "Release job guard",
        aim: "Stop late task spam",
        linkedTaskIds: [task.id],
      });

      await waitForCondition("late turn active", async () => {
        const snap = service.readTask(agent.id, task.id);
        if (snap.activeTurnId === null) return null;
        const logs = await readJsonl<{ method: string }>(codexLog);
        return logs.some((entry) => entry.method === "heldLateTurn") ? snap : null;
      });

      await runCauseEffect(service.stopTask({ agentId: agent.id, taskId: task.id }));
      const settledTask = await waitForCondition("stopped task settled", () => {
        const currentTask = service.listTasks(agent.id).tasks.find((entry) => entry.id === task.id);
        const snap = service.readTask(agent.id, task.id);
        return snap.activeTurnId === null && currentTask && currentTask.outcome !== null ? currentTask : null;
      });
      await new Promise((done) => setTimeout(done, 150));

      const afterStopOutcomes = service.listOutcomes(agent.id).outcomes;
      const stoppedOutcome = afterStopOutcomes.find((entry) => entry.id === outcome.id);
      const paused = service.updateOutcome({
        agentId: agent.id,
        outcomeId: outcome.id,
        expectedRevision: stoppedOutcome?.revision ?? outcome.revision,
        state: "paused",
      });

      const directStore = new AgentOutcomeStore(database);
      const frozenEvidenceCount = paused.recentEvidence.length;
      const extraRecorded = directStore.recordEvidence(
        agent.id,
        { taskId: task.id },
        {
          eventId: "task:late:after-pause",
          sourceType: "task",
          sourceId: task.id,
          status: "completed",
          summary: "Late result after pause",
          occurredAt: clock.iso(),
        },
      );
      const pausedAfterLate = service.listOutcomes(agent.id).outcomes.find((entry) => entry.id === outcome.id);
      const mainMessages = database
        .readConversation(agent.id, store.list().find((entry) => entry.id === agent.id)?.threadId ?? null)
        .messages.filter((message) => message.author === "assistant")
        .map((message) => message.text);

      const checks: BehaviorEvalCheck[] = [
        {
          name: "stopped task forces late completed turn into interrupted and does not deliver late result to main chat",
          passed:
            settledTask.outcome === "interrupted" &&
            !mainMessages.some((text) => text.includes("LATE_RESULT_SHOULD_NOT_DELIVER")) &&
            stoppedOutcome?.recentEvidence[0]?.status === "interrupted",
          detail: { outcome: settledTask.outcome, evidence: stoppedOutcome?.recentEvidence },
        },
        {
          name: "paused outcome marks linked task stopped and rejects late evidence writes",
          passed:
            directStore.hasOnlyStoppedOutcomesForTask(agent.id, task.id) &&
            extraRecorded.length === 0 &&
            (pausedAfterLate?.recentEvidence.length ?? -1) === frozenEvidenceCount,
        },
      ];

      return {
        provider: "codex",
        scenarioTime: clock.iso(),
        deliveredMessages: mainMessages,
        toolCalls: [],
        memoryDiff: { before: [], after: [] },
        skillAudit: [],
        checks,
      };
    } finally {
      await runCauseEffect(service.stop());
      database.close();
    }
  },
};

const p3RestartPendingWaitAndReplayOnceScenario: BehaviorEvalScenarioRunner = {
  id: "p3-restart-pending-wait-and-replay-once",
  description:
    "Persist a pending AgentWait across AgentService restart, wake it once from its routine run, and ignore replay.",
  startTime: "2026-11-26T22:20:00.000Z",
  async run({ root, clock }) {
    const userData = join(root, "p3-restart-data");
    const codexLog = join(root, "codex-restart.jsonl");
    await mkdir(userData, { recursive: true });
    await writeFile(evalFakeCodex, buildP3FakeCodexScript(codexLog), { mode: 0o755 });

    let agentId = "";
    let routineId = "";
    let waitId = "";

    const db1 = new OpenBotDatabase(userData);
    const store1 = new AgentStore(userData, evalHome, db1);
    const mailbox1 = new MailboxStore(userData, store1.sharedRoot, db1);
    const service1 = new AgentService({
      store: store1,
      mailbox: mailbox1,
      browser: unusedBrowserHost(),
      preferredProvider: "codex",
      offProviders: AGENT_PROVIDERS.filter((provider) => provider !== "codex"),
    });

    try {
      await runCauseEffect(service1.initialize());
      const agent = await runCauseEffect(
        service1.createAgent({
          name: "WaitRestartBot",
          description: "Persists pending waits across restart",
          avatarSeed: "wait-restart",
          avatarHue: null,
          provider: "codex",
          model: "gpt-6-luna",
          initialMessage: "Hello.",
        }),
      );
      agentId = agent.id;
      await waitForCondition("boot 1 initial turn", () =>
        service1.listQueue(agentId).deliveries.every((entry) => terminalDeliveryStatus(entry.status)),
      );
      const routine = service1.createRoutine(
        parseCreateRoutine({
          agentId,
          name: "CI Watcher",
          instruction: "Check CI build completion.",
          active: false,
          timezone: "Asia/Shanghai",
          schedule: { kind: "custom", expression: "0 9 * * *" },
        }),
      );
      routineId = routine.id;
      const calls = [{ tool: "await_event", arguments: { routineId: routine.id, note: "Wait for CI build" } }];

      const receipt = await runCauseEffect(
        service1.sendMessage({
          agentId,
          text: `<<CALLS${JSON.stringify(calls)}CALLS>>`,
          attachmentDraftIds: [],
        }),
      );
      const deliveryId = receipt.deliveries[0]?.id ?? "";
      await waitForCondition("boot 1 wait created and turn settled", () => {
        const status = mailbox1.getDelivery(deliveryId)?.delivery.status;
        const waiting = service1.listWaits(agentId).waits.find((entry) => entry.note === "Wait for CI build");
        return terminalDeliveryStatus(status) && waiting ? waiting : null;
      });
      waitId = service1.listWaits(agentId).waits.find((entry) => entry.note === "Wait for CI build")?.id ?? "";
    } finally {
      await runCauseEffect(service1.stop());
      db1.close();
    }

    const db2 = new OpenBotDatabase(userData);
    const store2 = new AgentStore(userData, evalHome, db2);
    const mailbox2 = new MailboxStore(userData, store2.sharedRoot, db2);
    const service2 = new AgentService({
      store: store2,
      mailbox: mailbox2,
      browser: unusedBrowserHost(),
      preferredProvider: "codex",
      offProviders: AGENT_PROVIDERS.filter((provider) => provider !== "codex"),
    });

    try {
      await runCauseEffect(service2.initialize());
      const persistedWaits = service2.listWaits(agentId).waits;
      const run = await runCauseEffect(service2.testRoutine({ agentId, routineId }));
      const wokenWait = await waitForCondition("routine run settles and wakes wait", () => {
        const deliveries = service2.listQueue(agentId).deliveries;
        const routineDone = deliveries.some(
          (entry) => entry.id === run.deliveryId && terminalDeliveryStatus(entry.status),
        );
        const entry = service2
          .listWaits(agentId)
          .waits.find((item) => item.id === waitId && item.wakeDeliveryId !== null);
        if (!routineDone || !entry?.wakeDeliveryId) return null;
        const wakeStatus = mailbox2.getDelivery(entry.wakeDeliveryId)?.delivery.status;
        return terminalDeliveryStatus(wakeStatus) ? entry : null;
      });

      const wakeDeliveryId = wokenWait.wakeDeliveryId ?? "";
      const firstWokenAt = wokenWait.wokenAt;
      const replayWaits = new AgentWaits({
        store: new AgentWaitStore({ database: db2 }),
        mailbox: mailbox2,
        hooks: {
          emit: () => {},
          ownsRoutine: () => true,
          hasRoutine: () => true,
          requireKnownAgent: () => {},
          isSideThread: () => false,
        },
      });
      const replayWakes = replayWaits.wakeForRun({ agentId, routineId }, wakeDeliveryId, waitId, null);
      const afterReplayWait = service2.listWaits(agentId).waits.find((entry) => entry.id === waitId);
      const wakeDelivery = wakeDeliveryId ? mailbox2.getDelivery(wakeDeliveryId) : null;

      const checks: BehaviorEvalCheck[] = [
        {
          name: "pending AgentWait survives AgentService restart in SQLite",
          passed: persistedWaits.some(
            (entry) => entry.id === waitId && entry.wokenAt === null && entry.wakeDeliveryId === null,
          ),
        },
        {
          name: "routine trigger wakes wait once and replaying the same wakeDeliveryId is a no-op",
          passed:
            Boolean(firstWokenAt) &&
            Boolean(wakeDeliveryId) &&
            replayWakes.size === 0 &&
            afterReplayWait?.wokenAt === firstWokenAt &&
            wakeDelivery !== null,
          detail: {
            firstWokenAt,
            afterWokenAt: afterReplayWait?.wokenAt ?? null,
            wakeDeliveryId,
            replaySize: replayWakes.size,
            hasWakeDelivery: wakeDelivery !== null,
          },
        },
      ];

      return {
        provider: "codex",
        scenarioTime: clock.iso(),
        deliveredMessages: [],
        toolCalls: [],
        memoryDiff: { before: [], after: [] },
        skillAudit: [],
        checks,
      };
    } finally {
      await runCauseEffect(service2.stop());
      db2.close();
    }
  },
};

const p3OutcomesSettlementNeedsUserAndSuggestionsScenario: BehaviorEvalScenarioRunner = {
  id: "p3-outcomes-settlement-needs-user-and-suggestions",
  description:
    "Enforce 12 active Outcome limit, optimistic revision conflicts, 20-entry bounded deduped evidence, live needs_user drafts, and suggested_work promotion.",
  startTime: "2026-11-26T22:30:00.000Z",
  async run({ root, clock }) {
    const userData = join(root, "p3-outcomes-data");
    const codexLog = join(root, "codex-outcomes.jsonl");
    await mkdir(userData, { recursive: true });
    await writeFile(evalFakeCodex, buildP3FakeCodexScript(codexLog), { mode: 0o755 });

    const database = new OpenBotDatabase(userData);
    const store = new AgentStore(userData, evalHome, database);
    const mailbox = new MailboxStore(userData, store.sharedRoot, database);
    const service = new AgentService({
      store,
      mailbox,
      browser: unusedBrowserHost(),
      preferredProvider: "codex",
      offProviders: AGENT_PROVIDERS.filter((provider) => provider !== "codex"),
    });

    try {
      await runCauseEffect(service.initialize());
      const agent = await runCauseEffect(
        service.createAgent({
          name: "OutcomesEvalBot",
          description: "Verifies Outcomes limits, needs_user, evidence cap, and suggestions",
          avatarSeed: "outcomes-eval",
          avatarHue: null,
          provider: "codex",
          model: "gpt-6-luna",
          initialMessage: "Hello.",
        }),
      );
      await waitForCondition("initial turn", () =>
        service.listQueue(agent.id).deliveries.every((entry) => terminalDeliveryStatus(entry.status)),
      );

      const routine = service.createRoutine(
        parseCreateRoutine({
          agentId: agent.id,
          name: "Nightly release",
          instruction: "Prepare release notes.",
          active: true,
          timezone: "Asia/Shanghai",
          schedule: { kind: "custom", expression: "0 21 * * *" },
        }),
      );
      const waitCalls = [
        { tool: "await_event", arguments: { routineId: routine.id, note: "Confirm changelog approval" } },
      ];
      const suggestedTask = await runCauseEffect(
        service.startTask({
          agentId: agent.id,
          text: `<<CALLS${JSON.stringify(waitCalls)}CALLS>>`,
        }),
      );
      const pendingWait = await waitForCondition("task wait opened", () =>
        service.listWaits(agent.id).waits.find((entry) => entry.note === "Confirm changelog approval"),
      );

      const initialState = service.listOutcomes(agent.id);
      const taskSuggestion = initialState.suggestions.find(
        (entry) => entry.suggestionId === `task:${suggestedTask.id}`,
      );
      const tracked = service.createOutcome({
        agentId: agent.id,
        title: taskSuggestion?.title ?? "Nightly changelog",
        aim: taskSuggestion?.aim ?? "Track changelog approval",
        linkedTaskIds: [suggestedTask.id],
        sourceKind: "suggested_work",
      });
      const derivedState = service.listOutcomes(agent.id);
      const trackedHydrated = derivedState.outcomes.find((entry) => entry.id === tracked.id);

      service.cancelWait(agent.id, pendingWait.id);
      const clearedOutcome = service.listOutcomes(agent.id).outcomes.find((entry) => entry.id === tracked.id);

      const directStore = new AgentOutcomeStore(database);
      for (let index = 0; index < 25; index += 1) {
        const ts = new Date(Date.parse(clock.iso()) + index * 1000).toISOString();
        directStore.recordEvidence(
          agent.id,
          { outcomeId: tracked.id },
          {
            eventId: `evt-${index}`,
            sourceType: "task",
            sourceId: suggestedTask.id,
            status: "completed",
            summary: `Settled step ${index}`,
            occurredAt: ts,
          },
        );
      }
      directStore.recordEvidence(
        agent.id,
        { outcomeId: tracked.id },
        {
          eventId: "evt-24",
          sourceType: "task",
          sourceId: suggestedTask.id,
          status: "completed",
          summary: "Duplicate replay should ignore",
          occurredAt: clock.iso(),
        },
      );
      const afterEvidence = service.listOutcomes(agent.id).outcomes.find((entry) => entry.id === tracked.id);

      let conflictCode: string | null = null;
      const updated = service.updateOutcome({
        agentId: agent.id,
        outcomeId: tracked.id,
        expectedRevision: tracked.revision,
        title: "Nightly changelog verified",
      });
      try {
        service.updateOutcome({
          agentId: agent.id,
          outcomeId: tracked.id,
          expectedRevision: tracked.revision,
          title: "Stale write",
        });
      } catch (error) {
        if (error instanceof AgentOutcomeError) conflictCode = error.code;
      }

      const activeIds: string[] = [];
      for (let index = 1; index < AGENT_OUTCOME_ACTIVE_LIMIT; index += 1) {
        const next = service.createOutcome({
          agentId: agent.id,
          title: `Goal ${index}`,
          aim: `Active goal ${index}`,
        });
        activeIds.push(next.id);
      }
      let limitCode: string | null = null;
      try {
        service.createOutcome({ agentId: agent.id, title: "Goal 13", aim: "Over active limit" });
      } catch (error) {
        if (error instanceof AgentOutcomeError) limitCode = error.code;
      }
      service.updateOutcome({
        agentId: agent.id,
        outcomeId: updated.id,
        expectedRevision: updated.revision,
        state: "archived",
      });
      const replacement = service.createOutcome({
        agentId: agent.id,
        title: "Replacement active goal",
        aim: "Allowed once another is archived",
      });

      const checks: BehaviorEvalCheck[] = [
        {
          name: "suggested_work surfaces unlinked work and removes it after promotion",
          passed:
            Boolean(taskSuggestion) &&
            !derivedState.suggestions.some((entry) => entry.suggestionId === `task:${suggestedTask.id}`),
        },
        {
          name: "live needs_user state and draftText sync with linked AgentWait creation and cancellation",
          passed:
            trackedHydrated?.state === "needs_user" &&
            trackedHydrated.needsUser?.kind === "wait" &&
            trackedHydrated.needsUser.waitId === pendingWait.id &&
            trackedHydrated.needsUser.draftText.includes("Confirm changelog approval") &&
            clearedOutcome?.state === "active" &&
            clearedOutcome.needsUser === null,
        },
        {
          name: "recentEvidence caps at 20 sorted entries and deduplicates replayed eventIds",
          passed:
            (afterEvidence?.recentEvidence.length ?? 0) === AGENT_OUTCOME_EVIDENCE_LIMIT &&
            afterEvidence?.recentEvidence[0]?.eventId === "evt-24" &&
            afterEvidence.recentEvidence[0]?.summary === "Settled step 24",
        },
        {
          name: "12 active limit and optimistic revision conflicts are enforced accurately",
          passed: conflictCode === "conflict" && limitCode === "limit" && replacement.state === "active",
          detail: { conflictCode, limitCode, activeCount: activeIds.length + 1 },
        },
      ];

      return {
        provider: "codex",
        scenarioTime: clock.iso(),
        deliveredMessages: [],
        toolCalls: [],
        memoryDiff: { before: [], after: [] },
        skillAudit: [],
        checks,
      };
    } finally {
      await runCauseEffect(service.stop());
      database.close();
    }
  },
};

const p4ProgressSummaryTimezonesAndWindowsScenario: BehaviorEvalScenarioRunner = {
  id: "p4-progress-summary-timezones-and-windows",
  description:
    "Verify daily, ISO weekly, and monthly summary windows in user timezones, including UTC midnight shifts and DST 23h/25h transitions.",
  startTime: "2026-11-26T16:30:00.000Z",
  async run({ root, clock }) {
    const userData = join(root, "p4-tz-data");
    await mkdir(userData, { recursive: true });
    const database = new OpenBotDatabase(userData);
    const store = new AgentStore(userData, evalHome, database);

    try {
      await runCauseEffect(store.initialize());
      const agent = await runCauseEffect(
        store.createAgent({
          name: "SummaryTzBot",
          description: "Checks timezone and DST summary boundaries",
          avatarSeed: "summary-tz",
          avatarHue: null,
          provider: "codex",
          model: "gpt-6-luna",
        }),
      );
      const outcomesStore = new AgentOutcomeStore({
        database,
        now: () => new Date("2026-11-26T16:30:00.000Z"),
      });
      const outcomes = new AgentOutcomes(outcomesStore, {
        requireKnownAgent: (agentId) => {
          const found = store.list().find((entry) => entry.id === agentId);
          if (!found) throw new Error(`Unknown agent: ${agentId}`);
          return found;
        },
        tasks: () => [],
        taskThreadId: () => null,
        routines: () => [],
        routineThreadId: () => null,
        waits: () => [],
        waitTaskId: () => null,
        pendingAttention: () => ({ approvals: [], prompts: [], takeovers: [] }),
        emit: () => {},
      });

      const created = outcomes.create({
        agentId: agent.id,
        title: "Midnight release",
        aim: "Cross-timezone completion verification",
      });
      outcomes.update({
        agentId: agent.id,
        outcomeId: created.id,
        expectedRevision: created.revision,
        state: "completed",
      });
      const routineStore = new AgentRoutineStore(database);
      const tzRoutine = routineStore.create(
        parseCreateRoutine({
          agentId: agent.id,
          name: "Nightly sync",
          instruction: "Run nightly sync",
          active: true,
          timezone: "Asia/Shanghai",
          schedule: { kind: "custom", expression: "0 9 * * *" },
        }),
        new Date("2026-11-26T00:00:00.000Z"),
      );
      const tzRun = routineStore.createRun(tzRoutine, null, "scheduled", "2026-11-26T16:30:00.000Z");
      routineStore.updateRunStatus(tzRun.id, "succeeded");
      database.connection
        .prepare("UPDATE projection_routine_runs SET updated_at = ? WHERE run_id = ?")
        .run("2026-11-26T16:30:00.000Z", tzRun.id);

      const instant = "2026-11-26T16:30:00.000Z";
      const shanghaiDaily = computeSummaryWindow("daily", "Asia/Shanghai", instant);
      const laDaily = computeSummaryWindow("daily", "America/Los_Angeles", instant);
      const weekly = computeSummaryWindow("weekly", "Asia/Shanghai", "2026-11-26");
      const monthly = computeSummaryWindow("monthly", "Asia/Shanghai", "2026-11-26");
      const springForward = computeSummaryWindow("daily", "America/New_York", "2026-03-08");
      const fallBack = computeSummaryWindow("daily", "America/New_York", "2026-11-01");

      const shanghaiNov27 = buildOutcomeProgressSummary(
        { outcomes, database, defaultTimezone: () => "UTC", now: () => new Date(instant) },
        { agentId: agent.id, period: "daily", timezone: "Asia/Shanghai", referenceDate: "2026-11-27" },
      );
      const shanghaiNov26 = buildOutcomeProgressSummary(
        { outcomes, database, defaultTimezone: () => "UTC", now: () => new Date(instant) },
        { agentId: agent.id, period: "daily", timezone: "Asia/Shanghai", referenceDate: "2026-11-26" },
      );
      const laNov26 = buildOutcomeProgressSummary(
        { outcomes, database, defaultTimezone: () => "UTC", now: () => new Date(instant) },
        { agentId: agent.id, period: "daily", timezone: "America/Los_Angeles", referenceDate: "2026-11-26" },
      );

      const springHours = (Date.parse(springForward.windowEnd) - Date.parse(springForward.windowStart)) / 3_600_000;
      const fallHours = (Date.parse(fallBack.windowEnd) - Date.parse(fallBack.windowStart)) / 3_600_000;

      const checks: BehaviorEvalCheck[] = [
        {
          name: "UTC 16:30 maps to next day in Asia/Shanghai and same day in America/Los_Angeles",
          passed:
            shanghaiDaily.windowLabel === "2026-11-27" &&
            shanghaiDaily.windowStart === "2026-11-26T16:00:00.000Z" &&
            laDaily.windowLabel === "2026-11-26" &&
            weekly.windowLabel === "2026-11-23..2026-11-29" &&
            monthly.windowLabel === "2026-11",
        },
        {
          name: "DST day windows compute exact 23h spring-forward and 25h fall-back spans in America/New_York",
          passed: springHours === 23 && fallHours === 25,
          detail: { springHours, fallHours },
        },
        {
          name: "settled outcomes and routine runs appear only in the matching timezone window",
          passed:
            shanghaiNov27.counts.outcomesCompletedInWindow === 1 &&
            shanghaiNov27.counts.routineRunsSucceeded === 1 &&
            shanghaiNov26.counts.outcomesCompletedInWindow === 0 &&
            shanghaiNov26.counts.routineRunsSucceeded === 0 &&
            laNov26.counts.outcomesCompletedInWindow === 1 &&
            laNov26.counts.routineRunsSucceeded === 1,
        },
      ];

      return {
        provider: "codex",
        scenarioTime: clock.iso(),
        deliveredMessages: [],
        toolCalls: [],
        memoryDiff: { before: [], after: [] },
        skillAudit: [],
        checks,
      };
    } finally {
      database.close();
    }
  },
};

const p4ProgressSummaryRedactionAndReadonlyScenario: BehaviorEvalScenarioRunner = {
  id: "p4-progress-summary-redaction-and-readonly",
  description:
    "Verify P4 periodic summaries redact secrets, isolate agents, and perform zero writes across SQLite tables.",
  startTime: "2026-11-26T23:00:00.000Z",
  async run({ root, clock }) {
    const userData = join(root, "p4-readonly-data");
    const codexLog = join(root, "codex-p4.jsonl");
    await mkdir(userData, { recursive: true });
    await writeFile(evalFakeCodex, buildP3FakeCodexScript(codexLog), { mode: 0o755 });

    const database = new OpenBotDatabase(userData);
    const store = new AgentStore(userData, evalHome, database);
    const mailbox = new MailboxStore(userData, store.sharedRoot, database);
    const service = new AgentService({
      store,
      mailbox,
      browser: unusedBrowserHost(),
      preferredProvider: "codex",
      offProviders: AGENT_PROVIDERS.filter((provider) => provider !== "codex"),
      timezone: () => "Asia/Shanghai",
    });

    try {
      await runCauseEffect(service.initialize());
      const alpha = await runCauseEffect(
        service.createAgent({
          name: "AlphaSummaryBot",
          description: "Alpha agent for redaction and read-only checks",
          avatarSeed: "alpha-summary",
          avatarHue: null,
          provider: "codex",
          model: "gpt-6-luna",
          initialMessage: "Hello.",
        }),
      );
      const beta = await runCauseEffect(
        service.createAgent({
          name: "BetaOtherBot",
          description: "Isolated sibling agent",
          avatarSeed: "beta-summary",
          avatarHue: null,
          provider: "codex",
          model: "gpt-6-luna",
          initialMessage: "Hello.",
        }),
      );
      await waitForCondition("alpha and beta initial turns", () =>
        [alpha.id, beta.id].every((id) =>
          service.listQueue(id).deliveries.every((entry) => terminalDeliveryStatus(entry.status)),
        ),
      );

      const secretOpenAi = "sk-proj-1234567890abcdefghijklmnop";
      const secretGithub = "ghp_abcdefghijklmnopqrstuvwxyz123456";
      const nowIso = new Date().toISOString();

      const alphaGoal = service.createOutcome({
        agentId: alpha.id,
        title: `Deploy key ${secretOpenAi}`,
        aim: `Verify ${secretGithub} handling`,
      });
      const alphaCompleted = service.createOutcome({
        agentId: alpha.id,
        title: "Alpha completed goal",
        aim: "Keep audit clean",
      });
      service.updateOutcome({
        agentId: alpha.id,
        outcomeId: alphaCompleted.id,
        expectedRevision: alphaCompleted.revision,
        state: "completed",
      });
      const betaGoal = service.createOutcome({
        agentId: beta.id,
        title: "Beta secret-free sibling goal",
        aim: "Should never leak to alpha",
      });
      service.updateOutcome({
        agentId: beta.id,
        outcomeId: betaGoal.id,
        expectedRevision: betaGoal.revision,
        state: "completed",
      });

      const directOutcomeStore = new AgentOutcomeStore(database);
      directOutcomeStore.recordEvidence(
        alpha.id,
        { outcomeId: alphaGoal.id },
        {
          eventId: "p4-evt-1",
          sourceType: "task",
          sourceId: "task-p4-1",
          status: "completed",
          summary: `Uploaded build using ${secretGithub}`,
          occurredAt: nowIso,
        },
      );

      const routineStore = new AgentRoutineStore(database);
      const alphaRoutine = service.createRoutine(
        parseCreateRoutine({
          agentId: alpha.id,
          name: "Alpha sync",
          instruction: "Run sync",
          active: true,
          timezone: "Asia/Shanghai",
          schedule: { kind: "custom", expression: "0 9 * * *" },
        }),
      );
      const alphaRun = routineStore.createRun(alphaRoutine, null, "scheduled", nowIso);
      routineStore.updateRunStatus(alphaRun.id, "failed", `Auth failed with ${secretOpenAi}`);

      const betaRoutine = service.createRoutine(
        parseCreateRoutine({
          agentId: beta.id,
          name: "Beta private routine",
          instruction: "Run beta",
          active: true,
          timezone: "Asia/Shanghai",
          schedule: { kind: "custom", expression: "0 9 * * *" },
        }),
      );
      const betaRun = routineStore.createRun(betaRoutine, null, "scheduled", nowIso);
      routineStore.updateRunStatus(betaRun.id, "succeeded");

      const snapshotCounts = () => {
        const readCount = (sql: string) => {
          const row = database.connection.prepare(sql).get();
          return row && typeof row.count === "number" ? row.count : -1;
        };
        return {
          outcomes: readCount("SELECT COUNT(*) AS count FROM agent_outcomes"),
          revisions: readCount("SELECT COALESCE(SUM(revision), 0) AS count FROM agent_outcomes"),
          memories: readCount("SELECT COUNT(*) AS count FROM projection_agent_memories"),
          scoped: readCount("SELECT COUNT(*) AS count FROM scoped_agent_memories"),
          routines: readCount("SELECT COUNT(*) AS count FROM projection_agent_routines"),
          runs: readCount("SELECT COUNT(*) AS count FROM projection_routine_runs"),
        };
      };

      const beforeCounts = snapshotCounts();
      const daily = service.summarizeOutcomes({ agentId: alpha.id, period: "daily" });
      const weekly = service.summarizeOutcomes({ agentId: alpha.id, period: "weekly" });
      const monthly = service.summarizeOutcomes({ agentId: alpha.id, period: "monthly" });
      const afterCounts = snapshotCounts();
      const serialized = JSON.stringify({ daily, weekly, monthly });

      const checks: BehaviorEvalCheck[] = [
        {
          name: "periodic summaries redact secret-shaped tokens in titles, evidence, and routine errors",
          passed: !serialized.includes(secretOpenAi) && !serialized.includes(secretGithub),
        },
        {
          name: "periodic summaries isolate target agent and mark readOnly true",
          passed:
            daily.readOnly === true &&
            weekly.readOnly === true &&
            monthly.readOnly === true &&
            daily.timezone === "Asia/Shanghai" &&
            !serialized.includes(betaGoal.id) &&
            !serialized.includes("Beta private routine") &&
            daily.counts.routineRunsFailed === 1 &&
            daily.counts.outcomesCompletedInWindow === 1 &&
            daily.progressedOutcomes.length === 1,
        },
        {
          name: "daily, weekly, and monthly summary reads leave all SQLite counts and revisions unchanged",
          passed: JSON.stringify(beforeCounts) === JSON.stringify(afterCounts),
          detail: { beforeCounts, afterCounts },
        },
      ];

      return {
        provider: "codex",
        scenarioTime: clock.iso(),
        deliveredMessages: [],
        toolCalls: [],
        memoryDiff: { before: [], after: [] },
        skillAudit: [],
        checks,
      };
    } finally {
      await runCauseEffect(service.stop());
      database.close();
    }
  },
};

try {
  await runBehaviorEvalSuite("p0-p4", [
    sectionPipelineBudgetScenario,
    providerCapabilityMatrixScenario,
    acpPromptPrefixReanchorScenario,
    cjkLexicalMemoryRecallScenario,
    agentServiceCjkTurnScenario,
    dreamBudgetAndScopedDedupScenario,
    dreamMultiThreadHistoryAndStaleCheckScenario,
    dreamDirectModelBoundedRetrievalScenario,
    dreamToollessIsolationGateScenario,
    skillSidecarMetadataAndNativeAuditScenario,
    skillMcpDiscoveryCjkAndIsolationScenario,
    skillAcpInstructionsSplitAndAuditStagesScenario,
    skillActivationMigration71Scenario,
    p3LiveTaskCorrectionCodexAndAcpScenario,
    p3StoppedTaskAndOutcomeRejectLateResultScenario,
    p3RestartPendingWaitAndReplayOnceScenario,
    p3OutcomesSettlementNeedsUserAndSuggestionsScenario,
    p4ProgressSummaryTimezonesAndWindowsScenario,
    p4ProgressSummaryRedactionAndReadonlyScenario,
  ]);
} finally {
  await rm(evalHomeRoot, { recursive: true, force: true });
}
