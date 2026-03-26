import { existsSync, mkdirSync } from "fs";
import { copyFile, readFile, writeFile, unlink } from "fs/promises";
import { resolve, join } from "path";
import type { IPluginContext } from "../types";

const CHECKPOINTS_DIR = "checkpoints";

interface ICheckpointEntry {
  nodeId: string;
  score: number;
  description: string;
  timestamp: string;
  strategyFile: string;
}

export default function (ctx: IPluginContext) {
  const maxCheckpoints = (ctx.pluginConfig.maxCheckpoints as number) ?? 10;

  ctx.onInstall(async ({ projectDir }) => {
    mkdirSync(join(projectDir, CHECKPOINTS_DIR), { recursive: true });
    return { config: { maxCheckpoints: 10 } };
  });

  ctx.on("onNodeCompleted", async ({ node, result, worktreePath, tree }) => {
    const best = tree.bestNode;
    if (!best || node.id !== best.id) return;

    const checkpointsDir = join(ctx.projectDir, CHECKPOINTS_DIR);
    if (!existsSync(checkpointsDir)) mkdirSync(checkpointsDir, { recursive: true });

    const strategySource = resolve(worktreePath, ctx.config.strategyFile);
    if (!existsSync(strategySource)) return;

    const destFile = `${node.id}_${result.score.toFixed(4).replace(".", "_")}.ts`;
    const destPath = join(checkpointsDir, destFile);
    await copyFile(strategySource, destPath);

    const history = (await ctx.store.get<ICheckpointEntry[]>("history")) ?? [];
    history.push({
      nodeId: node.id,
      score: result.score,
      description: node.description,
      timestamp: new Date().toISOString(),
      strategyFile: destFile,
    });

    if (history.length > maxCheckpoints) {
      const removed = history.shift()!;
      await unlink(join(checkpointsDir, removed.strategyFile)).catch(() => {});
    }

    await ctx.store.set("history", history);

    const readmePath = join(checkpointsDir, "README.md");
    const lines = history.map((c, i) =>
      `${i + 1}. **${c.strategyFile}** — score ${c.score.toFixed(6)} — "${c.description}" (${c.timestamp})`
    );
    await writeFile(readmePath, `# Checkpoints\n\nBest strategies saved automatically.\n\n${lines.join("\n")}\n`);

    console.log(`  📌 Checkpoint saved: ${destFile} (score: ${result.score.toFixed(6)})`);
  });
}
