import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
  AgentProviderId,
  ProviderInstructionChannel,
  ProviderSkillDiscoveryMode,
  ProviderToollessIsolation,
} from "@openbot/contracts/agent-providers";

export interface ScenarioClock {
  now(): number;
  iso(): string;
  advanceMs(deltaMs: number): number;
}

export function createScenarioClock(startIso: string): ScenarioClock {
  let currentMs = Date.parse(startIso);
  if (!Number.isFinite(currentMs)) throw new Error(`Invalid scenarioTime: ${startIso}`);
  return {
    now: () => currentMs,
    iso: () => new Date(currentMs).toISOString(),
    advanceMs: (deltaMs: number) => {
      currentMs += deltaMs;
      return currentMs;
    },
  };
}

export interface BehaviorEvalCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly detail?: unknown;
}

export interface BehaviorEvalToolCall {
  readonly tool: string;
  readonly arguments: unknown;
  readonly result?: unknown;
}

export interface BehaviorEvalSkillAudit {
  readonly skill: string;
  readonly stage: "match" | "load" | "verified";
  readonly revision: string | null;
}

export interface BehaviorEvalScenarioEvidence {
  readonly scenarioId: string;
  readonly description: string;
  readonly provider: AgentProviderId | "matrix";
  readonly scenarioTime: string;
  readonly capabilities?: {
    readonly instructionChannel: ProviderInstructionChannel;
    readonly toollessIsolation: ProviderToollessIsolation;
    readonly skillDiscoveryMode: ProviderSkillDiscoveryMode;
  };
  readonly instructions?: {
    readonly includedSectionIds?: readonly string[];
    readonly omittedSectionIds?: readonly string[];
    readonly truncatedSectionIds?: readonly string[];
    readonly totalBytes?: number;
    readonly sentCount?: number;
    readonly reanchoredCount?: number;
  };
  readonly deliveredMessages: readonly string[];
  readonly toolCalls: readonly BehaviorEvalToolCall[];
  readonly memoryDiff: {
    readonly before: readonly string[];
    readonly after: readonly string[];
    readonly recalled?: readonly string[];
  };
  readonly skillAudit: readonly BehaviorEvalSkillAudit[];
  readonly checks: readonly BehaviorEvalCheck[];
  readonly passed: boolean;
  readonly error?: string;
}

export interface BehaviorEvalScenarioContext {
  readonly workspace: string;
  readonly root: string;
  readonly clock: ScenarioClock;
}

export interface BehaviorEvalScenarioRunner {
  readonly id: string;
  readonly description: string;
  readonly startTime?: string;
  run(
    context: BehaviorEvalScenarioContext,
  ): Promise<Omit<BehaviorEvalScenarioEvidence, "scenarioId" | "description" | "passed">>;
}

export interface BehaviorEvalSuiteReport {
  readonly suite: string;
  readonly checkedAt: string;
  readonly passed: boolean;
  readonly scenarios: readonly BehaviorEvalScenarioEvidence[];
}

export async function runBehaviorEvalSuite(
  suiteName: string,
  scenarios: readonly BehaviorEvalScenarioRunner[],
): Promise<BehaviorEvalSuiteReport> {
  const outDir = resolve(import.meta.dirname, `../.openbot-build/behavior-eval/${suiteName}`);
  const results: BehaviorEvalScenarioEvidence[] = [];

  for (const scenario of scenarios) {
    const root = await mkdtemp(join(tmpdir(), `openbot-behavior-eval-${scenario.id}-`));
    const workspace = join(root, "workspace");
    await mkdir(workspace, { recursive: true });
    const clock = createScenarioClock(scenario.startTime ?? "2026-11-26T12:00:00.000Z");
    try {
      const evidence = await scenario.run({ workspace, root, clock });
      const passed = evidence.checks.length > 0 && evidence.checks.every((check) => check.passed);
      results.push({
        scenarioId: scenario.id,
        description: scenario.description,
        ...evidence,
        passed,
      });
    } catch (error) {
      const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
      results.push({
        scenarioId: scenario.id,
        description: scenario.description,
        provider: "matrix",
        scenarioTime: clock.iso(),
        deliveredMessages: [],
        toolCalls: [],
        memoryDiff: { before: [], after: [] },
        skillAudit: [],
        checks: [{ name: "scenario completed without uncaught error", passed: false, detail: message }],
        passed: false,
        error: message,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  const report: BehaviorEvalSuiteReport = {
    suite: suiteName,
    checkedAt: new Date().toISOString(),
    passed: results.every((scenario) => scenario.passed),
    scenarios: results,
  };

  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.passed) {
    process.exitCode = 1;
  }
  return report;
}
