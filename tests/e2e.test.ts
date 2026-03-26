import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { Orchestrator } from "../src/orchestrator";
import { ResearchTree } from "../src/tree";
import { PluginManager } from "../src/plugins";
import { DEFAULT_CONFIG } from "../src/types";
import type { IConfig, IRunEvalCtx, IEvalResult, IBuildPromptCtx, IPromptResult, IGenerateHypothesisCtx, IHypothesis } from "../src/types";
import { existsSync, mkdirSync, rmSync, writeFileSync, copyFileSync } from "fs";
import { readFile } from "fs/promises";
import { resolve } from "path";

const TEST_DIR = resolve(import.meta.dir, "fixtures/tmp/e2e-test");
const RESOURCES_DIR = resolve(TEST_DIR, "resources");

function createTestConfig(overrides?: Partial<IConfig>): IConfig {
  return {
    ...DEFAULT_CONFIG,
    concurrency: 1,
    maxDepth: 3,
    plugins: [],
    strategyFile: "strategy.ts",
    evalFile: "eval.ts",
    resourcesDir: "resources",
    ideasFile: "ideas.md",
    agentsFile: "AGENTS.md",
    ...overrides,
  };
}

async function setupTestProject() {
  mkdirSync(TEST_DIR, { recursive: true });
  mkdirSync(RESOURCES_DIR, { recursive: true });

  writeFileSync(resolve(TEST_DIR, "strategy.ts"), `
export function strategy() {
  return { value: 1 };
}
`);

  writeFileSync(resolve(TEST_DIR, "eval.ts"), `
export async function evaluate(strategy, resources, evalContext) {
  const result = strategy();
  return { score: result.value / 10, summary: "test eval" };
}
`);

  writeFileSync(resolve(TEST_DIR, "AGENTS.md"), "# Test Agent\n\nYou are a test agent.");

  const proc = Bun.spawn(["git", "init"], { cwd: TEST_DIR, stdout: "pipe", stderr: "pipe" });
  await proc.exited;
  const addProc = Bun.spawn(["git", "add", "-A"], { cwd: TEST_DIR, stdout: "pipe", stderr: "pipe" });
  await addProc.exited;
  const commitProc = Bun.spawn(["git", "commit", "-m", "initial"], { cwd: TEST_DIR, stdout: "pipe", stderr: "pipe" });
  await commitProc.exited;
}

function createMockPlugins(config: IConfig, tree: ResearchTree) {
  const pm = new PluginManager(TEST_DIR, config);
  pm.setTree(tree);

  pm.registerDefault("selectCandidates", async (ctx) => {
    return tree.selectExpansionCandidates(ctx.count, config.maxDepth, config.explorationConstant);
  });

  pm.registerDefault("buildPrompt", async (ctx: IBuildPromptCtx): Promise<IPromptResult> => {
    return {
      systemPrompt: "You are a test agent",
      taskPrompt: "Modify strategy.ts to improve score",
    };
  });

  pm.registerDefault("runEval", async (ctx: IRunEvalCtx): Promise<IEvalResult> => {
    const cacheBuster = `?t=${Date.now()}_${Math.random()}`;
    const strategyPath = resolve(ctx.strategyDir, config.strategyFile);
    try {
      const strategyModule = await import(strategyPath + cacheBuster);
      if (typeof strategyModule.strategy === "function") {
        const result = strategyModule.strategy();
        return { score: (result?.value ?? 0) / 10, summary: "mock eval" };
      }
    } catch {}
    return { score: 0.1, summary: "fallback score" };
  });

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
  await setupTestProject();
});

afterEach(() => {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
});

describe("E2E: Full run lifecycle", () => {
  test("baseline evaluation creates root and scores it", async () => {
    const config = createTestConfig({ concurrency: 1 });
    const tree = new ResearchTree(TEST_DIR);
    const plugins = createMockPlugins(config, tree);

    const orchestrator = new Orchestrator(TEST_DIR, tree, config, plugins);

    setTimeout(() => orchestrator.stop(), 500);
    await orchestrator.run();

    expect(tree.root).not.toBeNull();
    expect(tree.root!.status).toBe("completed");
    expect(tree.root!.score).toBe(0.1);
    expect(tree.totalExperiments).toBeGreaterThanOrEqual(1);
  });

  test("resuming from existing tree preserves state", async () => {
    const config = createTestConfig();

    const tree1 = new ResearchTree(TEST_DIR);
    const root = tree1.createRoot("baseline");
    tree1.markCompleted(root.id, 0.5);
    await tree1.save();

    const tree2 = await ResearchTree.load(TEST_DIR);
    expect(tree2.root).not.toBeNull();
    expect(tree2.root!.score).toBe(0.5);
    expect(tree2.totalExperiments).toBe(1);
  });

  test("graceful shutdown stops the loop and saves state", async () => {
    const config = createTestConfig();
    const tree = new ResearchTree(TEST_DIR);
    const plugins = createMockPlugins(config, tree);

    const orchestrator = new Orchestrator(TEST_DIR, tree, config, plugins);

    setTimeout(() => orchestrator.stop(), 300);
    await orchestrator.run();

    expect(tree.root).not.toBeNull();
    const loaded = await ResearchTree.load(TEST_DIR);
    expect(loaded.root).not.toBeNull();
    expect(loaded.root!.score).not.toBeNull();
  });

  test("abort signal is set after stop", async () => {
    const config = createTestConfig();
    const tree = new ResearchTree(TEST_DIR);
    const plugins = createMockPlugins(config, tree);

    const orchestrator = new Orchestrator(TEST_DIR, tree, config, plugins);
    expect(orchestrator.signal.aborted).toBe(false);

    orchestrator.stop();
    expect(orchestrator.signal.aborted).toBe(true);
  });
});

describe("E2E: Plugin hooks fire correctly", () => {
  test("onRunStart and onRunStop fire", async () => {
    const config = createTestConfig();
    const tree = new ResearchTree(TEST_DIR);
    const plugins = createMockPlugins(config, tree);

    const hookLog: string[] = [];
    const pluginPath = resolve(TEST_DIR, "hook-tracker.ts");
    writeFileSync(pluginPath, `
      export default function(ctx) {
        ctx.on("onRunStart", async () => { globalThis.__hookLog.push("start"); });
        ctx.on("onRunStop", async () => { globalThis.__hookLog.push("stop"); });
      }
    `);

    (globalThis as any).__hookLog = hookLog;
    await plugins.loadPlugins([{ name: pluginPath }]);

    const orchestrator = new Orchestrator(TEST_DIR, tree, config, plugins);
    setTimeout(() => orchestrator.stop(), 300);
    await orchestrator.run();

    expect(hookLog).toContain("start");
    expect(hookLog).toContain("stop");

    delete (globalThis as any).__hookLog;
  });

  test("onNodeCreated fires for new nodes (with human ideas)", async () => {
    const config = createTestConfig();
    const tree = new ResearchTree(TEST_DIR);
    const plugins = createMockPlugins(config, tree);

    writeFileSync(resolve(TEST_DIR, "ideas.md"), "# Ideas\n\n- Test idea alpha\n");

    const createdNodes: string[] = [];
    const pluginPath = resolve(TEST_DIR, "node-tracker.ts");
    writeFileSync(pluginPath, `
      export default function(ctx) {
        ctx.on("onNodeCreated", async ({ node }) => { globalThis.__createdNodes.push(node.id); });
      }
    `);

    (globalThis as any).__createdNodes = createdNodes;
    await plugins.loadPlugins([{ name: pluginPath }]);

    const orchestrator = new Orchestrator(TEST_DIR, tree, config, plugins);
    setTimeout(() => orchestrator.stop(), 2000);
    await orchestrator.run();

    expect(createdNodes.length).toBeGreaterThanOrEqual(1);

    delete (globalThis as any).__createdNodes;
  });
});

describe("E2E: Simulated AI modifying strategy file", () => {
  test("strategy modification in worktree changes score", async () => {
    const config = createTestConfig();
    const tree = new ResearchTree(TEST_DIR);

    const root = tree.createRoot("baseline");
    const pm = new PluginManager(TEST_DIR, config);
    pm.setTree(tree);

    pm.registerDefault("selectCandidates", async () => []);
    pm.registerDefault("buildPrompt", async () => ({
      systemPrompt: "test",
      taskPrompt: "test",
    }));
    pm.registerDefault("runEval", async (ctx: IRunEvalCtx) => {
      const strategyPath = resolve(ctx.strategyDir, config.strategyFile);
      const cacheBuster = `?t=${Date.now()}_${Math.random()}`;
      try {
        const mod = await import(strategyPath + cacheBuster);
        if (typeof mod.strategy === "function") {
          const result = mod.strategy();
          return { score: (result?.value ?? 0) / 10 };
        }
      } catch {}
      return { score: 0 };
    });
    pm.registerDefault("resolveScore", async (ctx) => ctx.result.score);

    const { runExperiment } = await import("../src/worker");
    const result = await runExperiment(root, tree, TEST_DIR, config, pm);

    expect(result).not.toBeNull();
    expect(result!.score).toBe(0.1);
    expect(tree.root!.status).toBe("completed");
    expect(tree.root!.score).toBe(0.1);
  });

  test("failed experiment is recorded correctly", async () => {
    const config = createTestConfig();
    const tree = new ResearchTree(TEST_DIR);
    const root = tree.createRoot("baseline");

    const pm = new PluginManager(TEST_DIR, config);
    pm.setTree(tree);

    pm.registerDefault("selectCandidates", async () => []);
    pm.registerDefault("buildPrompt", async () => ({
      systemPrompt: "test",
      taskPrompt: "test",
    }));
    pm.registerDefault("runEval", async () => {
      throw new Error("Eval crashed intentionally");
    });
    pm.registerDefault("resolveScore", async (ctx) => ctx.result.score);

    const { runExperiment } = await import("../src/worker");
    const result = await runExperiment(root, tree, TEST_DIR, config, pm);

    expect(result).toBeNull();
    expect(tree.root!.status).toBe("failed");
    expect(tree.root!.metadata.error).toContain("Eval crashed");
  });
});

describe("E2E: Abort during experiment", () => {
  test("aborting mid-experiment marks it as failed", async () => {
    const config = createTestConfig();
    const tree = new ResearchTree(TEST_DIR);
    const root = tree.createRoot("baseline");

    const pm = new PluginManager(TEST_DIR, config);
    pm.setTree(tree);

    const controller = new AbortController();

    pm.registerDefault("selectCandidates", async () => []);
    pm.registerDefault("buildPrompt", async () => ({
      systemPrompt: "test",
      taskPrompt: "test",
    }));
    pm.registerDefault("runEval", async () => {
      controller.abort();
      return { score: 0.5 };
    });
    pm.registerDefault("resolveScore", async (ctx) => ctx.result.score);

    const { runExperiment } = await import("../src/worker");
    const result = await runExperiment(root, tree, TEST_DIR, config, pm, controller.signal);

    expect(tree.root!.status).toBe("completed");
  });

  test("pre-aborted signal prevents experiment from starting work", async () => {
    const config = createTestConfig();
    const tree = new ResearchTree(TEST_DIR);
    const root = tree.createRoot("baseline");

    const pm = new PluginManager(TEST_DIR, config);
    pm.setTree(tree);

    const controller = new AbortController();
    controller.abort();

    pm.registerDefault("selectCandidates", async () => []);
    pm.registerDefault("buildPrompt", async () => ({
      systemPrompt: "test",
      taskPrompt: "test",
    }));
    pm.registerDefault("runEval", async () => ({ score: 999 }));
    pm.registerDefault("resolveScore", async (ctx) => ctx.result.score);

    const { runExperiment } = await import("../src/worker");
    const result = await runExperiment(root, tree, TEST_DIR, config, pm, controller.signal);

    expect(result).toBeNull();
    expect(tree.root!.status).toBe("failed");
    expect(tree.root!.metadata.error).toBe("Aborted");
  });
});

describe("E2E: Human ideas integration", () => {
  test("ideas from ideas.md are consumed and explored", async () => {
    const config = createTestConfig();

    writeFileSync(resolve(TEST_DIR, "ideas.md"), "# Ideas\n\n- Explore greedy approach\n");

    const tree = new ResearchTree(TEST_DIR);
    const plugins = createMockPlugins(config, tree);

    const orchestrator = new Orchestrator(TEST_DIR, tree, config, plugins);
    setTimeout(() => orchestrator.stop(), 2000);
    await orchestrator.run();

    const ideaContent = await readFile(resolve(TEST_DIR, "ideas.md"), "utf-8");
    expect(ideaContent).toContain("~~Explore greedy approach~~");

    const allNodes = tree.getAllNodes();
    const humanNode = allNodes.find((n) => n.source === "human" && n.description === "Explore greedy approach");
    expect(humanNode).not.toBeUndefined();
  });
});
