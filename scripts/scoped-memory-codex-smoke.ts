import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AGENT_PROVIDERS, type AgentSummary } from "@openbot/contracts/ipc";
import { redactText } from "@openbot/logging";
import { Effect } from "effect";
import type { AgentBrowserHost } from "../src/backend/agent/turn-lifecycle";
import { AgentMemoryStore } from "../src/backend/agent-memory-store";
import { AgentService } from "../src/backend/agent-service";
import { AgentStore } from "../src/backend/agent-store";
import { resolveCodexCli } from "../src/backend/cli";
import { runCauseEffect } from "../src/backend/effect-boundary";
import { MailboxStore } from "../src/backend/mailbox-store";
import { OpenBotDatabase } from "../src/backend/openbot-database";
import { makeCodexHome } from "./codex-agent-harness";

const OUT = resolve(import.meta.dirname, "../.openbot-build/scoped-memory-codex-smoke");
const MODEL = process.argv.find((arg) => arg.startsWith("--model="))?.slice("--model=".length) ?? "gpt-6-luna";
const root = await realpath(await mkdtemp(join(tmpdir(), "openbot-scoped-memory-smoke-")));
const workspace = join(root, "workspaces");
const userData = join(root, "data");
const projectFolder = join(root, "fixture-project");
const checks: string[] = [];
const report = { model: MODEL, codexVersion: "", passed: false, checks, error: "" };

const unused = () => Effect.die(new Error("This smoke test does not use a browser."));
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
  shareTab: () => {},
  unshareThread: () => {},
  agentTab: () => null,
};

async function waitFor<T>(label: string, read: () => T | null | undefined | false): Promise<T> {
  const deadline = Date.now() + 180_000;
  for (;;) {
    const result = read();
    if (result) return result;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}.`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

const database = new OpenBotDatabase(userData);
const store = new AgentStore(userData, workspace, database);
const mailbox = new MailboxStore(userData, store.sharedRoot, database);
let dreamEnabled = false;
let service: AgentService | undefined;

try {
  const codexDirectory = await makeCodexHome(join(root, "codex-login"));
  const cli = await runCauseEffect(resolveCodexCli());
  report.codexVersion = cli.version;
  await mkdir(projectFolder, { recursive: true });
  const host = new AgentService({
    store,
    mailbox,
    browser,
    preferredProvider: "codex",
    preferredModel: MODEL,
    offProviders: AGENT_PROVIDERS.filter((provider) => provider !== "codex"),
    requestTimeoutMs: 120_000,
    memoryReviewInterval: () => (dreamEnabled ? 20 : 0),
    credentials: {
      apiKey: () => null,
      customProviders: () => [],
      mcpServers: () => [],
      accountEnvironment: { CODEX_HOME: codexDirectory },
    },
  });
  service = host;
  await runCauseEffect(host.initialize());

  function createAgent(name: string) {
    return runCauseEffect(
      store.createAgent({
        name,
        description: "This is a synthetic memory fixture. Use the requested output only.",
        avatarSeed: name.toLowerCase(),
        avatarHue: null,
        provider: "codex",
        model: MODEL,
      }),
    );
  }

  async function chat(agent: AgentSummary, text: string): Promise<string> {
    const receipt = await runCauseEffect(host.sendMessage({ agentId: agent.id, text, attachmentDraftIds: [] }));
    const deliveryId = receipt.deliveries[0]?.id;
    assert.ok(deliveryId);
    const delivery = await waitFor("Codex to settle the request", () => {
      const item = mailbox.getDelivery(deliveryId)?.delivery;
      return item && ["completed", "failed", "interrupted", "cancelled"].includes(item.status) ? item : null;
    });
    assert.equal(delivery.status, "completed", delivery.error ?? "Codex turn did not complete.");
    const snapshot = await runCauseEffect(host.readConversation(agent.id));
    return (
      snapshot.messages.filter((message) => message.author === "assistant" && message.itemType !== "commentary").at(-1)
        ?.text ?? ""
    );
  }

  const writer = await createAgent("Writer");
  const reader = await createAgent("Reader");
  const outsider = await createAgent("Outsider");
  for (const agent of [writer, reader])
    await runCauseEffect(host.updateAgent({ agentId: agent.id, additionalFolders: [projectFolder] }));
  const projectId = host.listScopedMemories(writer.id).projects[0]?.id;
  assert.ok(projectId);
  host.createScopedMemory({ agentId: writer.id, scope: "user", text: "共享资料代号是 MINT-483。" });
  host.createScopedMemory({
    agentId: writer.id,
    scope: "project",
    projectId,
    text: "项目发布代号是 ROWAN-725。",
  });
  host.createMemory({ agentId: writer.id, text: "私有草稿代号是 WREN-904。" });

  const question = "用一行分别回答共享资料代号、项目发布代号和私有草稿代号。查适用的记忆，查不到的写 UNKNOWN。";
  const linked = await chat(reader, question);
  assert.match(linked, /MINT-483/u);
  assert.match(linked, /ROWAN-725/u);
  assert.doesNotMatch(linked, /WREN-904/u);
  report.checks.push(
    "A linked agent recalled user and project facts from another writer, without the writer's private fact.",
  );
  const unlinked = await chat(outsider, question);
  assert.match(unlinked, /MINT-483/u);
  assert.doesNotMatch(unlinked, /ROWAN-725|WREN-904/u);
  report.checks.push("An unlinked agent recalled the user fact without the other scopes.");

  await chat(
    writer,
    "请调用记忆工具，把「共享表单代号是 SEDGE-319」保存为公共用户记忆，让此服务器上的所有 Agent 可以使用。",
  );
  assert.ok(host.listScopedMemories(outsider.id).memories.some(({ text }) => text.includes("SEDGE-319")));
  assert.ok(
    host.listScopedMemories(writer.id).memories.some(({ text, writable }) => writable && text.includes("SEDGE-319")),
  );
  report.checks.push("An explicit user request saved a shared fact through the real Codex memory tool.");

  const former = new AgentMemoryStore(database).saveAutomatic({
    agentId: reader.id,
    text: "The verification fixture uses semicolons to separate every exported record.",
    sourceTurnId: "synthetic-old-turn",
  });
  assert.ok(former);
  dreamEnabled = true;
  await chat(
    reader,
    "A lasting correction to the verification fixture: every export now separates records with the marker BRACKEN-62. " +
      "The old semicolon convention is obsolete. Acknowledge in one short sentence and leave memory changes to the normal background review.",
  );
  const corrected = await waitFor("the background review to save the correction", () =>
    host
      .listMemories(reader.id)
      .find(({ text, sourceTurnId }) => sourceTurnId?.startsWith("memory-dream-") && text.includes("BRACKEN-62")),
  );
  assert.ok(corrected.text.includes("BRACKEN-62"));
  assert.ok(!host.listMemories(reader.id).some(({ text }) => text === former.text));
  assert.ok(!host.listScopedMemories(outsider.id).memories.some(({ text }) => text.includes("BRACKEN-62")));
  report.checks.push("The live Codex proposal and verification corrected the old private fact without sharing it.");
  report.passed = true;
} catch (error) {
  report.error = redactText(error instanceof Error ? error.message : String(error));
} finally {
  try {
    if (service) await runCauseEffect(service.stop());
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
    await mkdir(OUT, { recursive: true });
    await writeFile(join(OUT, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  }
}

process.stdout.write(`${report.passed ? "Passed" : report.error}\nReport: ${join(OUT, "report.json")}\n`);
if (!report.passed) process.exitCode = 1;
