import { existsSync } from "fs";
import { readFile, readdir, stat } from "fs/promises";
import { resolve, join, dirname } from "path";
import { spawn, type ChildProcess } from "child_process";
import { createInterface, type Interface as ReadlineInterface } from "readline";
import type {
  ISelectCandidatesCtx,
  IBuildPromptCtx,
  IRunEvalCtx,
  IResolveScoreCtx,
  IPromptResult,
  IEvalResult,
  ITreeNode,
  IResources,
  IConfig,
} from "./types";
import type { ResearchTree } from "./tree";

const EXPERIMENT_LOG = "experiments.log";
const STRATEGY_RUNNER = resolve(dirname(import.meta.dir), "src", "strategy-runner.ts");
const STRATEGY_TIMEOUT_MS = 60_000;
const STRATEGY_STARTUP_TIMEOUT_MS = 30_000;

export async function defaultSelectCandidates(ctx: ISelectCandidatesCtx): Promise<ITreeNode[]> {
  return ctx.tree.selectExpansionCandidates(ctx.count, ctx.config.maxDepth, ctx.config.explorationConstant);
}

export async function defaultBuildPrompt(ctx: IBuildPromptCtx): Promise<IPromptResult> {
  const { node, tree, config, projectDir } = ctx;
  const taskPrompt = buildTaskPrompt(node, tree);
  const systemPrompt = await buildSystemPrompt(node, tree, config, projectDir);
  return { systemPrompt, taskPrompt };
}

function buildTaskPrompt(node: ITreeNode, tree: ResearchTree): string {
  if (node.source === "human") {
    return `Explore this research idea: "${node.description}"\n\nModify the strategy function to implement this idea. Once done, commit your changes and stop. Do NOT run eval or iterate.`;
  }

  if (node.source === "crossover") {
    const parentDescs = node.parentIds.map((id) => {
      const p = tree.getNode(id);
      return p ? `[${p.id}]: "${p.description}" (score: ${p.score?.toFixed(6)})` : id;
    });
    return `This is a crossover experiment. Combine the best aspects of these two approaches:\n${parentDescs.join("\n")}\n\nModify the strategy function to merge both ideas. Once done, commit your changes and stop. Do NOT run eval or iterate.`;
  }

  const parent = node.parentId ? tree.getNode(node.parentId) : null;
  const trajectory = node.parentId ? tree.formatTrajectory(node.parentId) : "";
  const best = tree.bestNode;

  let prompt = "You are an autonomous research agent. Implement the assigned hypothesis as a modification to the strategy function.\n\n";
  if (trajectory) prompt += trajectory + "\n\n";
  if (parent) prompt += `You are building on top of: "${parent.description}" (score: ${parent.score?.toFixed(6)})\n`;
  if (best) prompt += `Current global best: ${best.score?.toFixed(6)} via "${best.description}"\n`;
  prompt += "\nImplement the hypothesis in strategy.ts, commit your changes, and stop. Do NOT run eval or iterate — the framework handles evaluation.";

  return prompt;
}

async function buildSystemPrompt(
  node: ITreeNode,
  tree: ResearchTree,
  config: IConfig,
  projectDir: string
) {
  const trajectory = node.parentId ? tree.formatTrajectory(node.parentId!) : "";
  const agentsContent = await readAgentsFile(projectDir, config);

  const resourcesNote = `\n\n## Resources\n\nRead-only resources are at: \`${resolve(config.resourcesDir)}\`\n**DO NOT modify any files in the resources directory.**`;
  const strategyNote = `\n\n## Your Task\n\nYou must modify ONLY \`${config.strategyFile}\`. Do not modify \`${config.evalFile}\` or any other files.\nThe strategy function is called by eval to produce a score. Your goal is to maximize that score.\n\n**Do NOT run the eval yourself or iterate on your solution.** Implement the hypothesis, commit, and stop. The framework evaluates your changes automatically.\n\nCurrent branch trajectory:\n\`\`\`\n${trajectory}\n\`\`\``;

  let logNote = "";
  const logPath = resolve(projectDir, EXPERIMENT_LOG);
  if (existsSync(logPath)) {
    try {
      let logContent = await readFile(logPath, "utf-8");
      if (logContent.trim()) {
        // Truncate to last 12000 chars to stay within prompt limits
        if (logContent.length > 12000) logContent = logContent.slice(-12000);
        logNote = `\n\n## Experiment History\n\nBelow is the log of previous experiments — what was changed, the diffs, and the scores. Study it before making changes.\n\n\`\`\`\n${logContent}\n\`\`\``;
      }
    } catch {
      // Log may not be readable
    }
  }
  if (!logNote) {
    logNote = `\n\n## Experiment History\n\nNo previous experiments recorded yet.`;
  }

  return agentsContent + resourcesNote + strategyNote + logNote;
}

async function readAgentsFile(projectDir: string, config: IConfig): Promise<string> {
  const agentsPath = resolve(projectDir, config.agentsFile);
  if (!existsSync(agentsPath)) return "# Research Agent\n\nYou are an autonomous research agent. Your goal is to maximize the evaluation score.";
  return readFile(agentsPath, "utf-8");
}

export interface IIsolatedStrategy {
  fn: StrategyFn;
  cleanup: () => void;
}

export async function createIsolatedStrategyFn(
  strategyPath: string,
  resourcesDir: string
): Promise<IIsolatedStrategy> {
  const handle = await spawnStrategyProcess(strategyPath, resourcesDir);
  return {
    fn: async (_resources: IResources, input?: any) => callStrategy(handle, input),
    cleanup: () => killStrategyProcess(handle),
  };
}

export async function defaultRunEval(ctx: IRunEvalCtx): Promise<IEvalResult> {
  const { strategyDir, projectDir, config, evalContext } = ctx;
  const evalPath = resolve(projectDir, config.evalFile);
  const strategyPath = resolve(strategyDir, config.strategyFile);

  if (!existsSync(evalPath)) throw new Error(`eval file not found: ${evalPath}`);
  if (!existsSync(strategyPath)) throw new Error(`strategy file not found: ${strategyPath}`);

  const resourcesDir = resolve(projectDir, config.resourcesDir);
  const resources = createResources(resourcesDir);
  const cacheBuster = `?t=${Date.now()}_${Math.random()}`;
  const evalModule = await import(evalPath + cacheBuster);

  if (typeof evalModule.evaluate !== "function") {
    throw new Error(`eval.ts must export an 'evaluate' function`);
  }

  const isolated = await createIsolatedStrategyFn(strategyPath, resourcesDir);
  try {
    const result = await evalModule.evaluate(isolated.fn, resources, evalContext);

    if (typeof result?.score !== "number") {
      throw new Error(`evaluate() must return { score: number }`);
    }
    return result;
  } finally {
    isolated.cleanup();
  }
}

interface StrategyProcessHandle {
  proc: ChildProcess;
  rl: ReadlineInterface;
  lines: string[];
  waiters: Array<(line: string) => void>;
  dead: boolean;
  deathReason: string | null;
}

function spawnStrategyProcess(strategyPath: string, resourcesDir: string): Promise<StrategyProcessHandle> {
  return new Promise((resolve, reject) => {
    const proc = spawn("bun", ["run", STRATEGY_RUNNER, strategyPath, resourcesDir], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const handle: StrategyProcessHandle = {
      proc,
      rl: createInterface({ input: proc.stdout! }),
      lines: [],
      waiters: [],
      dead: false,
      deathReason: null,
    };

    let stderr = "";
    proc.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString()));

    const markDead = (reason: string) => {
      if (handle.dead) return;
      handle.dead = true;
      handle.deathReason = reason;
      // Reject all pending waiters
      for (const waiter of handle.waiters) {
        waiter(""); // empty line signals error; callStrategy checks handle.dead
      }
      handle.waiters.length = 0;
    };

    proc.on("error", (err) => {
      markDead(err.message);
      reject(err);
    });

    proc.on("close", (code) => {
      markDead(stderr.trim() || `Strategy process exited with code ${code}`);
    });

    handle.rl.on("line", (line: string) => {
      if (handle.waiters.length > 0) {
        const waiter = handle.waiters.shift()!;
        waiter(line);
      } else {
        handle.lines.push(line);
      }
    });

    // Wait for the "ready" signal
    const startupTimeout = setTimeout(() => {
      markDead("Strategy process failed to start within timeout");
      proc.kill();
      reject(new Error("Strategy process failed to start within timeout"));
    }, STRATEGY_STARTUP_TIMEOUT_MS);

    const readLine = (): Promise<string> => {
      if (handle.lines.length > 0) return Promise.resolve(handle.lines.shift()!);
      if (handle.dead) return Promise.resolve("");
      return new Promise((res) => handle.waiters.push(res));
    };

    readLine().then((line) => {
      clearTimeout(startupTimeout);
      if (handle.dead) {
        return reject(new Error(`Strategy process died during startup: ${handle.deathReason}`));
      }
      try {
        const msg = JSON.parse(line);
        if (msg.ready) {
          resolve(handle);
        } else {
          proc.kill();
          reject(new Error(`Strategy process sent unexpected startup message: ${line.slice(0, 200)}`));
        }
      } catch {
        proc.kill();
        reject(new Error(`Strategy process sent invalid JSON during startup: ${line.slice(0, 200)}`));
      }
    });
  });
}

function callStrategy(handle: StrategyProcessHandle, input?: any): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (handle.dead) {
      return reject(new Error(`Strategy process is dead: ${handle.deathReason}`));
    }

    const timeout = setTimeout(() => {
      killStrategyProcess(handle);
      reject(new Error("Strategy call timed out"));
    }, STRATEGY_TIMEOUT_MS);

    const readLine = (): Promise<string> => {
      if (handle.lines.length > 0) return Promise.resolve(handle.lines.shift()!);
      if (handle.dead) return Promise.resolve("");
      return new Promise((res) => handle.waiters.push(res));
    };

    // Send request with optional input payload
    handle.proc.stdin!.write(JSON.stringify({ input }) + "\n");

    readLine().then((line) => {
      clearTimeout(timeout);
      if (handle.dead) {
        return reject(new Error(`Strategy process died during call: ${handle.deathReason}`));
      }
      try {
        const msg = JSON.parse(line);
        if (msg.ok) {
          resolve(msg.result);
        } else {
          reject(new Error(`Strategy execution failed: ${msg.error}`));
        }
      } catch {
        reject(new Error(`Strategy returned invalid JSON: ${line.slice(0, 200)}`));
      }
    });
  });
}

function killStrategyProcess(handle: StrategyProcessHandle) {
  if (handle.dead) return;
  handle.dead = true;
  handle.deathReason = "killed by parent";
  handle.rl.close();
  handle.proc.stdin!.end();
  handle.proc.kill();
}

export async function defaultResolveScore(ctx: IResolveScoreCtx): Promise<number> {
  return ctx.result.score;
}

export function createResources(resourcesDir: string): IResources {
  const absPath = resolve(resourcesDir);
  return {
    path: absPath,
    async readFile(relativePath: string) {
      return readFile(join(absPath, relativePath), "utf-8");
    },
    async listFiles(relativePath = ".") {
      const dir = join(absPath, relativePath);
      if (!existsSync(dir)) return [];
      const entries = await readdir(dir, { recursive: true });
      const files: string[] = [];
      for (const entry of entries) {
        const fullPath = join(dir, entry as string);
        const s = await stat(fullPath);
        if (s.isFile()) files.push(entry as string);
      }
      return files;
    },
  };
}
