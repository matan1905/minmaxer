interface IResources {
  path: string;
  readFile(relativePath: string): Promise<string>;
  listFiles(relativePath?: string): Promise<string[]>;
}

interface IEvalResult {
  score: number;
  metadata?: Record<string, unknown>;
  summary?: string;
}

type IEvalContext = Record<string, unknown>;

type StrategyFn = (resources: IResources, input?: any) => Promise<unknown>;

export async function evaluate(strategyFn: StrategyFn, resources: IResources, context?: IEvalContext): Promise<IEvalResult> {
  const result = await strategyFn(resources);

  // TODO: score the result
  const score = 0;

  return { score, summary: "baseline evaluation" };
}
