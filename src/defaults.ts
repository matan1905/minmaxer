import { existsSync } from "fs";
import { readFile, readdir, stat } from "fs/promises";
import { resolve, join, dirname } from "path";
import { spawn } from "child_process";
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
import { openStrategyRepl, type IStrategyRepl } from "./strategy-repl";

const EXPERIMENT_LOG = "experiments.log";
const STRATEGY_RUNNER = resolve(dirname(import.meta.dir), "src", "strategy-runner.ts");
const STRATEGY_TIMEOUT_MS = 60_000;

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
    return `Explore this research idea: "${node.description}"\n\nModify the strategy function to implement this idea and maximize the evaluation score.`;
  }

  if (node.source === "crossover") {
    const parentDescs = node.parentIds.map((id) => {
      const p = tree.getNode(id);
      return p ? `[${p.id}]: "${p.description}" (score: ${p.score?.toFixed(6)})` : id;
    });
    return `This is a crossover experiment. Combine the best aspects of these two approaches:\n${parentDescs.join("\n")}\n\nModify the strategy function to merge both ideas and maximize the evaluation score.`;
  }

  const parent = node.parentId ? tree.getNode(node.parentId) : null;
  const trajectory = node.parentId ? tree.formatTrajectory(node.parentId) : "";
  const best = tree.bestNode;

  let prompt = "You are an autonomous research agent. Propose and implement a NEW modification to the strategy function to maximize the evaluation score.\n\n";
  if (trajectory) prompt += trajectory + "\n\n";
  if (parent) prompt += `You are building on top of: "${parent.description}" (score: ${parent.score?.toFixed(6)})\n`;
  if (best) prompt += `Current global best: ${best.score?.toFixed(6)} via "${best.description}"\n`;
  prompt += "\nThink carefully about what to try next. Be creative but grounded. Modify strategy.ts.";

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
  const strategyNote = `\n\n## Your Task\n\nYou must modify ONLY \`${config.strategyFile}\`. Do not modify \`${config.evalFile}\` or any other files.\nThe strategy function is called by eval to produce a score. Your goal is to maximize that score.\n\nCurrent branch trajectory:\n\`\`\`\n${trajectory}\n\`\`\``;
  const logNote = `\n\n## Experiment History\n\nRead \`${EXPERIMENT_LOG}\` for the detailed log of previous experiments on this branch — what was changed, the diffs, and the scores. Study it before making changes.`;

  return agentsContent + resourcesNote + strategyNote + logNote;
}

async function readAgentsFile(projectDir: string, config: IConfig): Promise<string> {
  const agentsPath = resolve(projectDir, config.agentsFile);
  if (!existsSync(agentsPath)) return "# Research Agent\n\nYou are an autonomous research agent. Your goal is to maximize the evaluation score.";
  return readFile(agentsPath, "utf-8");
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

  let repl: IStrategyRepl | undefined;
  try {
    const isolatedStrategy = async (state?: unknown) => {
      if (state === undefined) {
        return runStrategyIsolated(strategyPath, resourcesDir, undefined);
      }
      repl ??= await openStrategyRepl(strategyPath, resourcesDir);
      return repl.ask(state);
    };
    const result = await evalModule.evaluate(isolatedStrategy, resources, evalContext);

    if (typeof result?.score !== "number") {
      throw new Error(`evaluate() must return { score: number }`);
    }
    return result;
  } finally {
    repl?.close();
  }
}

function runStrategyIsolated(strategyPath: string, resourcesDir: string, state: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const proc = spawn("bun", ["run", STRATEGY_RUNNER, strategyPath, resourcesDir], {
      stdio: ["pipe", "pipe", "pipe"],
      timeout: STRATEGY_TIMEOUT_MS,
    });

    if (state !== undefined) {
      proc.stdin.write(JSON.stringify(state), "utf-8");
    }
    proc.stdin.end();

    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    proc.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));

    proc.on("close", (code) => {
      if (code !== 0) return reject(new Error(`Strategy subprocess failed: ${stderr.trim() || `exit code ${code}`}`));
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error(`Strategy returned invalid JSON: ${stdout.slice(0, 200)}`));
      }
    });

    proc.on("error", reject);
  });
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
