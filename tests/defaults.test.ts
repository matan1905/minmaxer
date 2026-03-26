import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { defaultRunEval, defaultResolveScore, createResources, defaultSelectCandidates, defaultBuildPrompt } from "../src/defaults";
import { ResearchTree } from "../src/tree";
import { DEFAULT_CONFIG } from "../src/types";
import type { IConfig, IRunEvalCtx, IResolveScoreCtx, ISelectCandidatesCtx, IBuildPromptCtx } from "../src/types";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { resolve } from "path";

const TEST_DIR = resolve(import.meta.dir, "fixtures/tmp/defaults-test");
const RESOURCES_DIR = resolve(TEST_DIR, "resources");

function createTestConfig(overrides?: Partial<IConfig>): IConfig {
  return { ...DEFAULT_CONFIG, plugins: [], ...overrides };
}

beforeEach(() => {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
  mkdirSync(TEST_DIR, { recursive: true });
  mkdirSync(RESOURCES_DIR, { recursive: true });
});

afterEach(() => {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
});

describe("createResources", () => {
  test("readFile reads a resource file", async () => {
    writeFileSync(resolve(RESOURCES_DIR, "data.txt"), "test data");
    const resources = createResources(RESOURCES_DIR);

    const content = await resources.readFile("data.txt");
    expect(content).toBe("test data");
  });

  test("listFiles lists all files recursively", async () => {
    writeFileSync(resolve(RESOURCES_DIR, "a.txt"), "a");
    mkdirSync(resolve(RESOURCES_DIR, "sub"), { recursive: true });
    writeFileSync(resolve(RESOURCES_DIR, "sub", "b.txt"), "b");

    const resources = createResources(RESOURCES_DIR);
    const files = await resources.listFiles();

    expect(files).toContain("a.txt");
    expect(files.some((f) => f.includes("b.txt"))).toBe(true);
  });

  test("listFiles returns empty for non-existent directory", async () => {
    const resources = createResources(resolve(TEST_DIR, "nonexistent"));
    const files = await resources.listFiles();
    expect(files).toEqual([]);
  });
});

describe("defaultRunEval", () => {
  test("evaluates strategy against eval function", async () => {
    const config = createTestConfig();

    writeFileSync(resolve(TEST_DIR, "strategy.ts"), `
      export function strategy() { return { value: 7 }; }
    `);

    writeFileSync(resolve(TEST_DIR, "eval.ts"), `
      export async function evaluate(strategy) {
        const result = await strategy();
        return { score: result.value / 10, summary: "computed" };
      }
    `);

    const tree = new ResearchTree(TEST_DIR);
    const root = tree.createRoot();

    const result = await defaultRunEval({
      node: root,
      tree,
      strategyDir: TEST_DIR,
      projectDir: TEST_DIR,
      config,
      evalContext: {},
    });

    expect(result.score).toBe(0.7);
    expect(result.summary).toBe("computed");
  });

  test("throws when strategy file is missing", async () => {
    const config = createTestConfig();
    writeFileSync(resolve(TEST_DIR, "eval.ts"), `export async function evaluate() { return { score: 0 }; }`);

    const tree = new ResearchTree(TEST_DIR);
    const root = tree.createRoot();

    expect(
      defaultRunEval({
        node: root, tree, strategyDir: resolve(TEST_DIR, "nonexistent"),
        projectDir: TEST_DIR, config, evalContext: {},
      })
    ).rejects.toThrow("strategy file not found");
  });

  test("throws when eval file is missing", async () => {
    const config = createTestConfig();
    writeFileSync(resolve(TEST_DIR, "strategy.ts"), `export function strategy() { return {}; }`);

    const tree = new ResearchTree(TEST_DIR);
    const root = tree.createRoot();

    expect(
      defaultRunEval({
        node: root, tree, strategyDir: TEST_DIR,
        projectDir: resolve(TEST_DIR, "no-eval"), config, evalContext: {},
      })
    ).rejects.toThrow("eval file not found");
  });

  test("throws when evaluate returns non-numeric score", async () => {
    const config = createTestConfig();

    writeFileSync(resolve(TEST_DIR, "strategy.ts"), `export function strategy() { return {}; }`);
    writeFileSync(resolve(TEST_DIR, "eval.ts"), `
      export async function evaluate() { return { score: "not-a-number" }; }
    `);

    const tree = new ResearchTree(TEST_DIR);
    const root = tree.createRoot();

    expect(
      defaultRunEval({
        node: root, tree, strategyDir: TEST_DIR,
        projectDir: TEST_DIR, config, evalContext: {},
      })
    ).rejects.toThrow("must return { score: number }");
  });
});

describe("defaultResolveScore", () => {
  test("returns the score from eval result", async () => {
    const tree = new ResearchTree(TEST_DIR);
    const root = tree.createRoot();

    const score = await defaultResolveScore({
      result: { score: 0.42 },
      node: root,
      tree,
    });

    expect(score).toBe(0.42);
  });
});

describe("defaultSelectCandidates", () => {
  test("returns root when it is the only completed node", async () => {
    const tree = new ResearchTree(TEST_DIR);
    const root = tree.createRoot();
    tree.markCompleted(root.id, 0.5);

    const config = createTestConfig();
    const candidates = await defaultSelectCandidates({
      tree, count: 3, config,
    });

    expect(candidates.length).toBe(1);
    expect(candidates[0].id).toBe(root.id);
  });

  test("returns empty when no completed nodes", async () => {
    const tree = new ResearchTree(TEST_DIR);
    tree.createRoot();

    const config = createTestConfig();
    const candidates = await defaultSelectCandidates({
      tree, count: 3, config,
    });

    expect(candidates.length).toBe(0);
  });

  test("prefers higher scoring nodes via UCB1", async () => {
    const tree = new ResearchTree(TEST_DIR);
    const root = tree.createRoot();
    tree.markCompleted(root.id, 0.1);

    const high = tree.createChild(root.id, "high", "ai");
    tree.markCompleted(high.id, 0.9);

    const low = tree.createChild(root.id, "low", "ai");
    tree.markCompleted(low.id, 0.2);

    const config = createTestConfig();
    const candidates = await defaultSelectCandidates({
      tree, count: 1, config,
    });

    expect(candidates[0].id).toBe(high.id);
  });
});

describe("defaultBuildPrompt", () => {
  test("generates system and task prompts for AI node", async () => {
    const config = createTestConfig();
    const tree = new ResearchTree(TEST_DIR);
    const root = tree.createRoot();
    tree.markCompleted(root.id, 0.5);

    writeFileSync(resolve(TEST_DIR, "AGENTS.md"), "# Agent\n\nMaximize score.");

    const child = tree.createChild(root.id, "test experiment", "ai");

    const result = await defaultBuildPrompt({
      node: child, tree, config, projectDir: TEST_DIR,
    });

    expect(result.systemPrompt).toContain("Agent");
    expect(result.systemPrompt).toContain("strategy.ts");
    expect(result.taskPrompt).toContain("autonomous research agent");
  });

  test("generates prompt for human idea", async () => {
    const config = createTestConfig();
    const tree = new ResearchTree(TEST_DIR);
    const root = tree.createRoot();
    tree.markCompleted(root.id, 0.5);

    writeFileSync(resolve(TEST_DIR, "AGENTS.md"), "# Agent");

    const child = tree.createChild(root.id, "try greedy approach", "human");

    const result = await defaultBuildPrompt({
      node: child, tree, config, projectDir: TEST_DIR,
    });

    expect(result.taskPrompt).toContain("try greedy approach");
    expect(result.taskPrompt).toContain("research idea");
  });

  test("generates prompt for crossover node", async () => {
    const config = createTestConfig();
    const tree = new ResearchTree(TEST_DIR);
    const root = tree.createRoot();
    tree.markCompleted(root.id, 0.5);

    writeFileSync(resolve(TEST_DIR, "AGENTS.md"), "# Agent");

    const a = tree.createChild(root.id, "approach A", "ai");
    tree.markCompleted(a.id, 0.8);
    const b = tree.createChild(root.id, "approach B", "ai");
    tree.markCompleted(b.id, 0.7);

    const crossover = tree.createCrossoverChild(a.id, b.id, "A x B");

    const result = await defaultBuildPrompt({
      node: crossover, tree, config, projectDir: TEST_DIR,
    });

    expect(result.taskPrompt).toContain("crossover");
    expect(result.taskPrompt).toContain("approach A");
    expect(result.taskPrompt).toContain("approach B");
  });

  test("uses fallback system prompt when AGENTS.md is missing", async () => {
    const config = createTestConfig();
    const tree = new ResearchTree(TEST_DIR);
    const root = tree.createRoot();
    tree.markCompleted(root.id, 0.5);

    const child = tree.createChild(root.id, "test", "ai");

    const result = await defaultBuildPrompt({
      node: child, tree, config, projectDir: resolve(TEST_DIR, "no-agents-dir"),
    });

    expect(result.systemPrompt).toContain("Research Agent");
    expect(result.systemPrompt).toContain("maximize the evaluation score");
  });
});
