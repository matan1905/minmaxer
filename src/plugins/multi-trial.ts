import type { IPluginContext, IRunEvalCtx, IEvalResult } from "../types";

export default function (ctx: IPluginContext) {
  const trials = (ctx.pluginConfig.trials as number) ?? 10;
  const aggregation = (ctx.pluginConfig.aggregation as "mean" | "median" | "min") ?? "mean";

  ctx.onInstall(async () => {
    return { config: { trials: 10, aggregation: "mean" } };
  });

  ctx.wrap("runEval", async (context: IRunEvalCtx, next) => {
    const results: IEvalResult[] = [];

    for (let i = 0; i < trials; i++) {
      const trialContext: IRunEvalCtx = { ...context, evalContext: { ...context.evalContext } };
      ctx.setEvalContext(trialContext, {
        trial: i,
        totalTrials: trials,
        previousResults: results.map((r) => ({ score: r.score, metadata: r.metadata })),
      });
      const result = await next(trialContext);
      results.push(result);
    }

    const scores = results.map((r) => r.score);
    const aggregatedScore = aggregate(scores, aggregation);

    return {
      score: aggregatedScore,
      metadata: {
        ...results[results.length - 1].metadata,
        multiTrial: {
          trials,
          aggregation,
          scores,
          min: Math.min(...scores),
          max: Math.max(...scores),
          stddev: stddev(scores),
        },
      },
      summary: `${aggregation} of ${trials} trials: ${aggregatedScore.toFixed(6)} (range: ${Math.min(...scores).toFixed(4)}-${Math.max(...scores).toFixed(4)})`,
    };
  });
}

function aggregate(scores: number[], method: "mean" | "median" | "min") {
  if (method === "min") return Math.min(...scores);

  if (method === "median") {
    const sorted = [...scores].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  return scores.reduce((sum, s) => sum + s, 0) / scores.length;
}

function stddev(scores: number[]) {
  const mean = scores.reduce((sum, s) => sum + s, 0) / scores.length;
  const variance = scores.reduce((sum, s) => sum + (s - mean) ** 2, 0) / scores.length;
  return Math.sqrt(variance);
}
