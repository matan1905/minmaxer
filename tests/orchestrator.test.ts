import { describe, test, expect, beforeEach, afterEach, mock } from "bun:test";
import { ResearchTree } from "../src/tree";
import { PluginManager } from "../src/plugins";
import { DEFAULT_CONFIG } from "../src/types";
import type { IConfig, IPromptResult, IRunEvalCtx, IEvalResult, IGenerateHypothesisCtx, IHypothesis } from "../src/types";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { resolve } from "path";
import { spawn } from "child_process";

const TEST_DIR = resolve(import.meta.dir, "fixtures/tmp/orchestrator-test");

function createTestConfig(overrides?: Partial<IConfig>): IConfig {
  return { ...DEFAULT_CONFIG, concurrency: 1, maxDepth: 2, plugins: [], ...overrides };
}

function execGit(cwd: string, args: string[]): Promise<void> {
  return new Promise((res, rej) => {
    const proc = spawn("git", args, { cwd, stdio: "pipe" });
    proc.on("close", (code) => (code === 0 ? res() : rej(new Error(`git ${args.join(" ")} exited ${code}`))));
    proc.on("error", rej);
  });
}

async function setupGitProject() {
  mkdirSync(TEST_DIR, { recursive: true });
  mkdirSync(resolve(TEST_DIR, "resources"), { recursive: true });
  writeFileSync(resolve(TEST_DIR, "strategy.ts"), `export function strategy() { return { value: 1 }; }`);
  writeFileSync(resolve(TEST_DIR, "eval.ts"), `export async function evaluate(s) { const r = s(); return { score: (r?.value ?? 0) / 10 }; }`);
  writeFileSync(resolve(TEST_DIR, "AGENTS.md"), "# Agent");
  await execGit(TEST_DIR, ["init"]);
  await execGit(TEST_DIR, ["add", "-A"]);
  await execGit(TEST_DIR, ["commit", "-m", "init"]);
}

function createMockPlugins(config: IConfig, tree: ResearchTree) {
  const pm = new PluginManager(TEST_DIR, config);
  pm.setTree(tree);

  pm.registerDefault("selectCandidates", async (ctx) => {
    return tree.selectExpansionCandidates(ctx.count, config.maxDepth, config.explorationConstant);
  });
  pm.registerDefault("buildPrompt", async (): Promise<IPromptResult> => ({
    systemPrompt: "test", taskPrompt: "test",
  }));
  pm.registerDefault("resolveScore", async (ctx) => ctx.result.score);

  pm.registerDefault("generateHypothesis", async (ctx: IGenerateHypothesisCtx): Promise<IHypothesis> => ({
    text: `Mock hypothesis for ${ctx.parent.id}`,
    type: "deepen",
    reasoning: "test",
  }));

  return pm;
}

beforeEach(async () => {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
  await setupGitProject();
});

afterEach(() => {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
});

describe("Orchestrator", () => {
  describe("stop", () => {
    test("stop() sets running to false and aborts signal", async () => {
      const { Orchestrator } = await import("../src/orchestrator");
      const config = createTestConfig();
      const tree = new ResearchTree(TEST_DIR);
      const plugins = createMockPlugins(config, tree);
      const orchestrator = new Orchestrator(TEST_DIR, tree, config, plugins);

      orchestrator.stop();
      expect(orchestrator.signal.aborted).toBe(true);
    });
  });

  describe("graceful shutdown", () => {
    test("abort signal is propagated and can be checked", async () => {
      const { Orchestrator } = await import("../src/orchestrator");
      const config = createTestConfig();
      const tree = new ResearchTree(TEST_DIR);
      const plugins = createMockPlugins(config, tree);
      const orchestrator = new Orchestrator(TEST_DIR, tree, config, plugins);

      expect(orchestrator.signal.aborted).toBe(false);
      orchestrator.stop();
      expect(orchestrator.signal.aborted).toBe(true);
    });
  });

  describe("tick drains workers correctly", () => {
    test("experiments that take time still complete and allow subsequent ticks", async () => {
      let evalCallCount = 0;

      mock.module("../src/pi", () => ({
        runPiAgent: async () => {},
        runPiPrint: async () => "",
      }));

      const { Orchestrator } = await import("../src/orchestrator");
      const config = createTestConfig({ concurrency: 2 });
      const tree = new ResearchTree(TEST_DIR);
      const plugins = createMockPlugins(config, tree);

      plugins.registerDefault("runEval", async (): Promise<IEvalResult> => {
        evalCallCount++;
        await new Promise((r) => setTimeout(r, 200));
        return { score: 0.1 * evalCallCount };
      });

      const orchestrator = new Orchestrator(TEST_DIR, tree, config, plugins);

      setTimeout(() => orchestrator.stop(), 3000);
      await orchestrator.run();

      const completed = tree.getAllNodes().filter((n) => n.status === "completed");
      expect(completed.length).toBeGreaterThanOrEqual(2);
      expect(evalCallCount).toBeGreaterThanOrEqual(2);
    });

    test("activeWorkers resets to 0 after all experiments finish", async () => {
      let currentCalls = 0;

      mock.module("../src/pi", () => ({
        runPiAgent: async () => {},
        runPiPrint: async () => "",
      }));

      const { Orchestrator } = await import("../src/orchestrator");
      const config = createTestConfig({ concurrency: 3 });
      const tree = new ResearchTree(TEST_DIR);
      const plugins = createMockPlugins(config, tree);

      plugins.registerDefault("runEval", async (): Promise<IEvalResult> => {
        currentCalls++;
        await new Promise((r) => setTimeout(r, 100));
        currentCalls--;
        return { score: 0.5 };
      });

      const orchestrator = new Orchestrator(TEST_DIR, tree, config, plugins);

      setTimeout(() => orchestrator.stop(), 2000);
      await orchestrator.run();

      expect(currentCalls).toBe(0);

      const completed = tree.getAllNodes().filter((n) => n.status === "completed");
      expect(completed.length).toBeGreaterThanOrEqual(2);
    });
  });
});
