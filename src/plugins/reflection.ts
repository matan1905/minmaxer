import { existsSync } from "fs";
import { readFile, writeFile } from "fs/promises";
import { resolve } from "path";
import type { IPluginContext } from "../types";
import type { ResearchTree } from "../tree";
import { runPiPrint } from "../pi";

export default function (ctx: IPluginContext) {
  const interval = (ctx.pluginConfig.interval as number) ?? 10;
  let experimentCount = 0;

  ctx.onInstall(async () => {
    return { config: { interval: 10 } };
  });

  ctx.on("onNodeCompleted", async ({ tree }) => {
    experimentCount++;
    if (experimentCount % interval !== 0) return;

    console.log(`\n📝 Running meta-reflection (experiment #${experimentCount})...\n`);

    try {
      const summary = buildTreeSummary(tree);
      const prompt = buildReflectionPrompt(summary);

      const prev = await ctx.store.get<string>("lastReflection");
      const fullPrompt = prev ? `Previous reflection:\n\n${prev}\n\n---\n\n${prompt}` : prompt;

      const result = await runPiPrint(ctx.projectDir, fullPrompt, ctx.config);

      await ctx.store.set("lastReflection", result);
      await writeFile(resolve(ctx.projectDir, "reflection.md"), result);

      const agentsPath = resolve(ctx.projectDir, ctx.config.agentsFile);
      await injectReflection(agentsPath, result);

      console.log("Reflection written to reflection.md and injected into AGENTS.md context");
    } catch (err) {
      console.error("Reflection failed:", err instanceof Error ? err.message : err);
    }
  });
}

function buildTreeSummary(tree: ResearchTree): string {
  const nodes = tree.getCompletedNodes();
  const sorted = [...nodes].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  const failed = tree.getAllNodes().filter((n) => n.status === "failed");
  const pruned = tree.getAllNodes().filter((n) => n.status === "pruned");

  let summary = `Total experiments: ${tree.totalExperiments}\n`;
  summary += `Best score: ${tree.bestNode?.score?.toFixed(6) ?? "N/A"} [${tree.bestNode?.id ?? "N/A"}] "${tree.bestNode?.description ?? ""}"\n\n`;

  summary += "## All completed experiments (sorted by score):\n\n";
  for (const node of sorted) {
    const ancestry = tree.getAncestry(node.id).map((n) => n.id).join(" -> ");
    summary += `- [${node.id}] score=${node.score?.toFixed(6)} "${node.description}" (${node.source}) path: ${ancestry}\n`;
  }

  if (failed.length > 0) {
    summary += `\n## Failed experiments (${failed.length}):\n\n`;
    for (const node of failed) {
      summary += `- [${node.id}] "${node.description}" error: ${node.metadata.error ?? "unknown"}\n`;
    }
  }

  if (pruned.length > 0) {
    summary += `\n## Pruned branches (${pruned.length}):\n\n`;
    for (const node of pruned) {
      summary += `- [${node.id}] score=${node.score?.toFixed(6)} "${node.description}"\n`;
    }
  }

  return summary;
}

function buildReflectionPrompt(treeSummary: string): string {
  return `You are a meta-research analyst. Analyze the following experiment tree and write a concise reflection.

${treeSummary}

Write your reflection covering:
1. **Patterns**: What types of changes tend to improve scores? What doesn't work?
2. **Insights**: What fundamental principles seem to drive better scores?
3. **Gaps**: What approaches haven't been tried yet?
4. **Recommendations**: What should the next experiments focus on? Be specific.
5. **Warnings**: What approaches should be avoided based on the data?

Be concise and actionable. This reflection will guide future experiments.`;
}

async function injectReflection(agentsPath: string, reflection: string) {
  let content = "";
  if (existsSync(agentsPath)) content = await readFile(agentsPath, "utf-8");

  const marker = "<!-- MINMAXER REFLECTION -->";
  const endMarker = "<!-- END MINMAXER REFLECTION -->";
  const reflectionBlock = `${marker}\n\n## Latest Research Insights\n\n${reflection}\n\n${endMarker}`;

  if (content.includes(marker)) {
    content = content.replace(
      new RegExp(`${escapeRegex(marker)}[\\s\\S]*?${escapeRegex(endMarker)}`),
      reflectionBlock
    );
  } else {
    content += `\n\n${reflectionBlock}`;
  }

  await writeFile(agentsPath, content);
}

function escapeRegex(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
