import { existsSync, mkdirSync } from "fs";
import { readFile, writeFile, copyFile } from "fs/promises";
import { resolve, join } from "path";
import type {
  IPluginContext,
  IRunEvalCtx,
  IResolveScoreCtx,
  ISelectCandidatesCtx,
  IBuildPromptCtx,
  IEvalResult,
  IPromptResult,
  ITreeNode,
  StrategyFn,
} from "../types";
import { createIsolatedStrategyFn, type IIsolatedStrategy } from "../defaults";

interface IEloEntry {
  id: string;
  elo: number;
  description: string;
  matches: number;
  strategyPath: string;
}

const DEFAULT_ELO = 1500;

export default function (ctx: IPluginContext) {
  const eloK = (ctx.pluginConfig.eloK as number) ?? 32;
  const opponentsPerEval = (ctx.pluginConfig.opponentsPerEval as number) ?? 1;

  ctx.onInstall(async ({ projectDir }) => {
    mkdirSync(join(projectDir, "strategies"), { recursive: true });
    return { config: { eloK: 32, opponentsPerEval: 1 } };
  });

  ctx.on("onNodeCompleted", async ({ node, worktreePath }) => {
    const strategySource = resolve(worktreePath, ctx.config.strategyFile);
    if (!existsSync(strategySource)) return;

    const strategiesDir = join(ctx.projectDir, "strategies");
    if (!existsSync(strategiesDir)) mkdirSync(strategiesDir, { recursive: true });

    const destPath = join(strategiesDir, `${node.id}.ts`);
    await copyFile(strategySource, destPath);

    const registry = await loadRegistry(ctx);
    registry.push({
      id: node.id,
      elo: DEFAULT_ELO,
      description: node.description,
      matches: 0,
      strategyPath: destPath,
    });
    await saveRegistry(ctx, registry);
  });

  ctx.wrap("runEval", async (context: IRunEvalCtx, next) => {
    const registry = await loadRegistry(ctx);

    if (registry.length === 0) return next(context);

    const opponents = pickOpponents(registry, opponentsPerEval);
    const resourcesDir = resolve(ctx.projectDir, ctx.config.resourcesDir);

    const isolatedOpponents: IIsolatedStrategy[] = [];
    try {
      for (const entry of opponents) {
        isolatedOpponents.push(await createIsolatedStrategyFn(entry.strategyPath, resourcesDir));
      }

      const opponentFns: StrategyFn[] = isolatedOpponents.map((iso) => iso.fn);

      ctx.setEvalContext(context, {
        opponent: opponentFns[0] ?? null,
        opponents: opponentFns,
        opponentIds: opponents.map((o) => o.id),
      });

      return await next(context);
    } finally {
      for (const iso of isolatedOpponents) {
        iso.cleanup();
      }
    }
  });

  ctx.wrap("resolveScore", async (context: IResolveScoreCtx, next) => {
    const rawScore = await next(context);

    const opponentIds = (context.result.metadata?.arenaOpponentIds as string[])
      ?? (context.node.metadata?.arenaOpponentIds as string[]);

    if (!opponentIds?.length) return rawScore;

    const registry = await loadRegistry(ctx);
    const playerEntry = registry.find((e) => e.id === context.node.id);
    if (!playerEntry) return rawScore;

    for (const oppId of opponentIds) {
      const oppEntry = registry.find((e) => e.id === oppId);
      if (!oppEntry) continue;

      const outcome = rawScore > 0 ? 1 : rawScore < 0 ? 0 : 0.5;
      const { newA, newB } = calculateElo(playerEntry.elo, oppEntry.elo, outcome, eloK);

      playerEntry.elo = newA;
      playerEntry.matches++;
      oppEntry.elo = newB;
      oppEntry.matches++;
    }

    await saveRegistry(ctx, registry);
    return playerEntry.elo;
  });

  ctx.wrap("selectCandidates", async (context: ISelectCandidatesCtx, next) => {
    const registry = await loadRegistry(ctx);
    if (registry.length === 0) return next(context);

    const { tree, count, config } = context;
    const completed = tree.getCompletedNodes();
    if (completed.length === 0) {
      const root = tree.root;
      return root && root.status === "completed" ? [root] : [];
    }

    const expandable = completed.filter(
      (n) => n.status !== "pruned" && n.depth < config.maxDepth
    );
    if (expandable.length === 0) return [];

    const scored = expandable.map((node) => {
      const entry = registry.find((e) => e.id === node.id);
      const elo = entry?.elo ?? DEFAULT_ELO;
      const matches = entry?.matches ?? 0;
      const uncertainty = matches === 0 ? 400 : 200 / Math.sqrt(matches);
      return { node, priority: elo + uncertainty };
    });

    scored.sort((a, b) => b.priority - a.priority);
    return scored.slice(0, count).map((s) => s.node);
  });

  ctx.wrap("buildPrompt", async (context: IBuildPromptCtx, next) => {
    const result = await next(context);
    result.systemPrompt += "\n\n## Competition Mode\n\nYour strategy will be evaluated against other strategies. Focus on creating a robust approach that performs well against diverse opponents, not just absolute performance.";
    return result;
  });
}

function pickOpponents(registry: IEloEntry[], count: number): IEloEntry[] {
  if (registry.length <= count) return [...registry];

  const sorted = [...registry].sort((a, b) => {
    const uncertaintyA = a.matches === 0 ? 1000 : 200 / Math.sqrt(a.matches);
    const uncertaintyB = b.matches === 0 ? 1000 : 200 / Math.sqrt(b.matches);
    return (b.elo + uncertaintyB) - (a.elo + uncertaintyA);
  });

  const selected: IEloEntry[] = [];
  const step = Math.max(1, Math.floor(sorted.length / count));
  for (let i = 0; i < sorted.length && selected.length < count; i += step) {
    selected.push(sorted[i]);
  }

  return selected;
}

function calculateElo(eloA: number, eloB: number, outcomeA: number, k: number) {
  const expectedA = 1 / (1 + Math.pow(10, (eloB - eloA) / 400));
  const expectedB = 1 - expectedA;
  return {
    newA: Math.round(eloA + k * (outcomeA - expectedA)),
    newB: Math.round(eloB + k * ((1 - outcomeA) - expectedB)),
  };
}

async function loadRegistry(ctx: IPluginContext): Promise<IEloEntry[]> {
  return (await ctx.store.get<IEloEntry[]>("registry")) ?? [];
}

async function saveRegistry(ctx: IPluginContext, registry: IEloEntry[]) {
  await ctx.store.set("registry", registry);
}
