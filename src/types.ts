import type { ResearchTree } from "./tree";

export type NodeStatus = "pending" | "running" | "completed" | "failed" | "pruned";
export type NodeSource = "ai" | "human" | "crossover" | "reflection";
export type HypothesisType = "deepen" | "diverge";

export interface ITreeNode {
  id: string;
  parentId: string | null;
  parentIds: string[];
  branchName: string;
  score: number | null;
  scoreHistory: number[];
  status: NodeStatus;
  depth: number;
  description: string;
  source: NodeSource;
  createdAt: string;
  completedAt: string | null;
  children: string[];
  metadata: Record<string, unknown>;
  hypothesis: string | null;
  hypothesisType: HypothesisType | null;
}

export interface ITreeState {
  nodes: Record<string, ITreeNode>;
  rootId: string;
  bestNodeId: string | null;
  totalExperiments: number;
  reflectionCount: number;
}

export interface IEvalResult {
  score: number;
  metadata?: Record<string, unknown>;
  summary?: string;
}

export interface IResources {
  path: string;
  readFile(relativePath: string): Promise<string>;
  listFiles(relativePath?: string): Promise<string[]>;
}

export interface IIdea {
  text: string;
  parentId?: string;
  explored: boolean;
}

export type IEvalContext = Record<string, unknown>;

export type StrategyFn = (resources: IResources, input?: any) => Promise<unknown>;

export type Middleware<TCtx, TResult> = (
  context: TCtx,
  next: (context: TCtx) => Promise<TResult>
) => Promise<TResult>;

export interface ISelectCandidatesCtx {
  tree: ResearchTree;
  count: number;
  config: IConfig;
}

export interface IPromptResult {
  systemPrompt: string;
  taskPrompt: string;
}

export interface IBuildPromptCtx {
  node: ITreeNode;
  tree: ResearchTree;
  config: IConfig;
  projectDir: string;
}

export interface IRunEvalCtx {
  node: ITreeNode;
  tree: ResearchTree;
  strategyDir: string;
  projectDir: string;
  config: IConfig;
  evalContext: IEvalContext;
}

export interface IResolveScoreCtx {
  result: IEvalResult;
  node: ITreeNode;
  tree: ResearchTree;
}

export interface IGenerateHypothesisCtx {
  parent: ITreeNode;
  tree: ResearchTree;
  config: IConfig;
  projectDir: string;
}

export interface IHypothesis {
  text: string;
  type: HypothesisType;
  reasoning: string;
}

export interface IPluginStore {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  getAll(): Promise<Record<string, unknown>>;
}

export interface IInstallContext {
  projectDir: string;
  config: IConfig;
}

export interface IInstallResult {
  config?: Record<string, unknown>;
}

export interface IRemoveContext {
  projectDir: string;
  config: IConfig;
}

export interface IPluginContext {
  key: string;
  projectDir: string;
  config: IConfig;
  pluginConfig: Record<string, unknown>;
  tree: ResearchTree;

  setEvalContext(runEvalCtx: IRunEvalCtx, data: Record<string, unknown>): void;

  onInstall(fn: (ctx: IInstallContext) => Promise<IInstallResult | void>): void;
  onRemove(fn: (ctx: IRemoveContext) => Promise<void>): void;

  wrap(phase: "selectCandidates", fn: Middleware<ISelectCandidatesCtx, ITreeNode[]>): void;
  wrap(phase: "buildPrompt", fn: Middleware<IBuildPromptCtx, IPromptResult>): void;
  wrap(phase: "runEval", fn: Middleware<IRunEvalCtx, IEvalResult>): void;
  wrap(phase: "resolveScore", fn: Middleware<IResolveScoreCtx, number>): void;
  wrap(phase: "generateHypothesis", fn: Middleware<IGenerateHypothesisCtx, IHypothesis>): void;

  on(event: string, handler: (ctx: any) => Promise<void> | void): void;

  runPhase<T>(phase: string, context: any): Promise<T>;

  store: IPluginStore;
}

export type PluginInitFn = (ctx: IPluginContext) => void;

export interface IPluginEntry {
  name: string;
  key?: string;
  config?: Record<string, unknown>;
}

export type PluginSpec = string | IPluginEntry;

export interface IConfig {
  concurrency: number;
  maxDepth: number;
  explorationConstant: number;
  diminishingEpsilon: number;
  diminishingCount: number;
  strategyFile: string;
  evalFile: string;
  resourcesDir: string;
  ideasFile: string;
  agentsFile: string;
  verbose: boolean;
  piModel?: string;
  piProvider?: string;
  piExtensions?: string[];
  piSkills?: boolean;
  plugins?: PluginSpec[];
  /** Max wall-clock time (ms) for a single agent session. 0 = no limit. Default: 300000 (5 min). */
  agentTimeout?: number;
  /** Max number of LLM turns (tool-call rounds) per agent session. 0 = no limit. Default: 30. */
  maxAgentTurns?: number;
}

export const DEFAULT_CONFIG: IConfig = {
  concurrency: 3,
  maxDepth: 15,
  explorationConstant: 1.41,
  diminishingEpsilon: 0.001,
  diminishingCount: 3,
  strategyFile: "strategy.ts",
  evalFile: "eval.ts",
  resourcesDir: "resources",
  ideasFile: "ideas.md",
  agentsFile: "AGENTS.md",
  verbose: false,
  agentTimeout: 5 * 60 * 1000,
  maxAgentTurns: 30,
  plugins: [
    { name: "reflection", config: { interval: 10 } },
    { name: "dashboard" },
  ],
};
