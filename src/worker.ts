import { spawn } from "child_process";
import { existsSync, mkdirSync } from "fs";
import { readFile, writeFile } from "fs/promises";
import { resolve, join } from "path";
import type { IConfig, IEvalResult, ITreeNode, IBuildPromptCtx, IRunEvalCtx, IResolveScoreCtx, IPromptResult } from "./types";
import type { ResearchTree } from "./tree";
import type { PluginManager } from "./plugins";
import { runPiAgent } from "./pi";

const WORKTREES_DIR = "worktrees";
const EXPERIMENT_LOG = "experiments.log";

function checkAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error("Aborted");
}

export async function runExperiment(
  node: ITreeNode,
  tree: ResearchTree,
  projectDir: string,
  config: IConfig,
  plugins: PluginManager,
  signal?: AbortSignal
): Promise<IEvalResult | null> {
  const worktreePath = resolve(projectDir, WORKTREES_DIR, node.id);
  const workDir = node.parentId === null ? projectDir : worktreePath;

  try {
    tree.markRunning(node.id);
    await tree.save();

    checkAborted(signal);

    if (node.parentId === null) {
      await runInMainWorktree(node, projectDir);
    } else {
      await createWorktree(projectDir, node);
      checkAborted(signal);

      const { systemPrompt, taskPrompt } = await plugins.runPhase<IBuildPromptCtx, IPromptResult>("buildPrompt", {
        node, tree, config, projectDir,
      });

      checkAborted(signal);

      const commitInstruction = `\n\nAfter modifying ${config.strategyFile}, commit your changes with a short descriptive message summarizing what you changed (e.g. "add full basic strategy table with soft hand logic"). Do NOT use generic messages like "update strategy".\n\nIMPORTANT: Once you commit, you are DONE. Do not run the eval, do not analyze results, do not iterate. The framework evaluates your changes automatically after you finish.`;
      await runPiAgent(worktreePath, systemPrompt, taskPrompt + commitInstruction, config, signal, node.id);

      checkAborted(signal);

      await gitExec(worktreePath, ["add", "-A"]);
      await gitExec(worktreePath, ["diff", "--cached", "--quiet"]).catch(async () => {
        await gitExec(worktreePath, ["commit", "-m", `experiment: ${node.id}`]).catch(() => {});
      });

      const commitDesc = await captureCommitSummary(workDir);
      if (commitDesc) {
        // If the node has a hypothesis, keep it and store the commit message as implementation detail
        // If no hypothesis (human idea or fallback), use commit message as description
        if (node.hypothesis) {
          tree.updateDescription(node.id, `${node.hypothesis} → ${commitDesc}`);
        } else {
          tree.updateDescription(node.id, commitDesc);
        }
      }
    }

    checkAborted(signal);

    const result = await plugins.runPhase<IRunEvalCtx, IEvalResult>("runEval", {
      node, tree, strategyDir: workDir, projectDir, config, evalContext: {},
    });

    const score = await plugins.runPhase<IResolveScoreCtx, number>("resolveScore", {
      result, node, tree,
    });

    const diff = await captureStrategyDiff(workDir, config.strategyFile);
    await appendExperimentLog(projectDir, node, result, diff);

    tree.markCompleted(node.id, score, result.metadata);
    await tree.save();

    await plugins.runHook("onNodeCompleted", { node, result, worktreePath: workDir, tree });

    log(node, `completed with score ${score.toFixed(6)}`);
    return result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg === "Aborted") {
      log(node, "aborted");
    } else {
      await appendExperimentLog(projectDir, node, null, null, msg).catch(() => {});
    }
    tree.markFailed(node.id, msg);
    await tree.save().catch(() => {});
    if (msg !== "Aborted") log(node, `failed: ${msg}`);
    return null;
  } finally {
    if (node.parentId !== null) {
      await plugins.runHook("onBeforeCleanup", { node, worktreePath }).catch(() => {});
      await cleanupWorktree(projectDir, node.id).catch(() => {});
    }
  }
}

async function runInMainWorktree(node: ITreeNode, projectDir: string) {
  log(node, "evaluating baseline (no agent modification)");
  await gitExec(projectDir, ["add", "-A"]);
  await gitExec(projectDir, ["commit", "--allow-empty", "-m", `baseline: ${node.description}`]).catch(() => {});
}

async function createWorktree(projectDir: string, node: ITreeNode) {
  const worktreesBase = resolve(projectDir, WORKTREES_DIR);
  if (!existsSync(worktreesBase)) mkdirSync(worktreesBase, { recursive: true });

  const worktreePath = resolve(worktreesBase, node.id);
  const parentBranch = node.parentId === null ? "main" : `research/${node.parentId}`;

  try {
    await gitExec(projectDir, ["worktree", "add", worktreePath, "-b", node.branchName, parentBranch]);
  } catch {
    await gitExec(projectDir, ["worktree", "add", worktreePath, "-b", node.branchName, "main"]);
  }
}

export async function cleanupWorktree(projectDir: string, nodeId: string) {
  const worktreePath = resolve(projectDir, WORKTREES_DIR, nodeId);
  if (!existsSync(worktreePath)) return;
  await gitExec(projectDir, ["worktree", "remove", worktreePath, "--force"]);
}

export function gitExec(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const proc = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";

    proc.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    proc.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));

    proc.on("close", (code) => {
      if (code !== 0) reject(new Error(`git ${args.join(" ")} failed: ${stderr.trim()}`));
      else resolve(stdout.trim());
    });

    proc.on("error", reject);
  });
}

async function captureCommitSummary(workDir: string): Promise<string> {
  try {
    const subject = await gitExec(workDir, ["log", "-1", "--format=%s"]);
    return subject.replace(/^experiment:\s*/i, "").trim();
  } catch {
    return "";
  }
}

async function captureStrategyDiff(workDir: string, strategyFile: string): Promise<string> {
  try {
    return await gitExec(workDir, ["diff", "HEAD~1", "--", strategyFile]);
  } catch {
    return "";
  }
}

async function appendExperimentLog(
  workDir: string,
  node: ITreeNode,
  result: IEvalResult | null,
  diff: string | null,
  error?: string
) {
  const logPath = join(workDir, EXPERIMENT_LOG);
  let existing = "";
  if (existsSync(logPath)) existing = await readFile(logPath, "utf-8");

  const ts = new Date().toISOString();
  const separator = "═".repeat(60);
  let entry = `\n${separator}\nExperiment: [${node.id}] "${node.description}" (${node.source})\nTimestamp:  ${ts}\n`;

  if (error) {
    entry += `Status:     FAILED\nError:      ${error}\n`;
  } else if (result) {
    entry += `Status:     COMPLETED\nScore:      ${result.score.toFixed(6)}\n`;
    if (result.summary) entry += `Summary:    ${result.summary}\n`;
  }

  if (diff) {
    entry += `\nChanges:\n${diff}\n`;
  }

  entry += separator + "\n";
  await writeFile(logPath, existing + entry);
}

function log(node: ITreeNode, msg: string) {
  const ts = new Date().toISOString().slice(11, 19);
  console.log(`[${ts}] [${node.id}] ${msg}`);
}
