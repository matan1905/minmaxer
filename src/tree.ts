import { readFile, writeFile } from "fs/promises";
import { existsSync } from "fs";
import { randomUUID } from "crypto";
import type { ITreeNode, ITreeState, NodeSource, HypothesisType } from "./types";

const TREE_FILE = "tree.json";

export class ResearchTree {
  private state: ITreeState;
  private projectDir: string;
  private lockPromise: Promise<void> | null = null;

  constructor(projectDir: string, state?: ITreeState) {
    this.projectDir = projectDir;
    this.state = state ?? {
      nodes: {},
      rootId: "",
      bestNodeId: null,
      totalExperiments: 0,
      reflectionCount: 0,
    };
  }

  get treePath() {
    return `${this.projectDir}/${TREE_FILE}`;
  }

  get root() {
    return this.state.nodes[this.state.rootId] ?? null;
  }

  get bestNode() {
    return this.state.bestNodeId ? this.state.nodes[this.state.bestNodeId] ?? null : null;
  }

  get totalExperiments() {
    return this.state.totalExperiments;
  }

  get reflectionCount() {
    return this.state.reflectionCount;
  }

  set reflectionCount(n: number) {
    this.state.reflectionCount = n;
  }

  getNode(id: string) {
    return this.state.nodes[id] ?? null;
  }

  getAllNodes() {
    return Object.values(this.state.nodes);
  }

  getCompletedNodes() {
    return this.getAllNodes().filter((n) => n.status === "completed" && n.score !== null);
  }

  getChildren(id: string) {
    const node = this.state.nodes[id];
    if (!node) return [];
    return node.children.map((cid) => this.state.nodes[cid]).filter(Boolean);
  }

  getAncestry(id: string): ITreeNode[] {
    const chain: ITreeNode[] = [];
    let current: ITreeNode | undefined = this.state.nodes[id];
    while (current) {
      chain.unshift(current);
      current = current.parentId ? this.state.nodes[current.parentId] : undefined;
    }
    return chain;
  }

  createRoot(description = "baseline"): ITreeNode {
    const id = shortId();
    const node: ITreeNode = {
      id,
      parentId: null,
      parentIds: [],
      branchName: "main",
      score: null,
      scoreHistory: [],
      status: "pending",
      depth: 0,
      description,
      source: "human",
      createdAt: new Date().toISOString(),
      completedAt: null,
      children: [],
      metadata: {},
      hypothesis: null,
      hypothesisType: null,
    };
    this.state.nodes[id] = node;
    this.state.rootId = id;
    return node;
  }

  createChild(
    parentId: string,
    description: string,
    source: NodeSource,
    hypothesis?: { text: string; type: HypothesisType }
  ): ITreeNode {
    const parent = this.state.nodes[parentId];
    if (!parent) throw new Error(`Parent node ${parentId} not found`);

    const id = shortId();
    const node: ITreeNode = {
      id,
      parentId,
      parentIds: [parentId],
      branchName: `research/${id}`,
      score: null,
      scoreHistory: [...parent.scoreHistory, ...(parent.score !== null ? [parent.score] : [])],
      status: "pending",
      depth: parent.depth + 1,
      description,
      source,
      createdAt: new Date().toISOString(),
      completedAt: null,
      children: [],
      metadata: {},
      hypothesis: hypothesis?.text ?? null,
      hypothesisType: hypothesis?.type ?? null,
    };
    this.state.nodes[id] = node;
    parent.children.push(id);
    return node;
  }

  createCrossoverChild(parentIdA: string, parentIdB: string, description: string): ITreeNode {
    const parentA = this.state.nodes[parentIdA];
    const parentB = this.state.nodes[parentIdB];
    if (!parentA || !parentB) throw new Error("Crossover parents not found");

    const id = shortId();
    const betterParent = (parentA.score ?? -Infinity) >= (parentB.score ?? -Infinity) ? parentA : parentB;
    const node: ITreeNode = {
      id,
      parentId: betterParent.id,
      parentIds: [parentIdA, parentIdB],
      branchName: `research/${id}`,
      score: null,
      scoreHistory: [...betterParent.scoreHistory, ...(betterParent.score !== null ? [betterParent.score] : [])],
      status: "pending",
      depth: Math.max(parentA.depth, parentB.depth) + 1,
      description,
      source: "crossover",
      createdAt: new Date().toISOString(),
      completedAt: null,
      children: [],
      metadata: { crossoverParents: [parentIdA, parentIdB] },
      hypothesis: description,
      hypothesisType: "diverge",
    };
    this.state.nodes[id] = node;
    parentA.children.push(id);
    parentB.children.push(id);
    return node;
  }

  updateDescription(id: string, description: string) {
    const node = this.state.nodes[id];
    if (node) node.description = description;
  }

  markRunning(id: string) {
    const node = this.state.nodes[id];
    if (node) node.status = "running";
  }

  markCompleted(id: string, score: number, metadata?: Record<string, unknown>) {
    const node = this.state.nodes[id];
    if (!node) return;

    node.status = "completed";
    node.score = score;
    node.completedAt = new Date().toISOString();
    if (metadata) node.metadata = { ...node.metadata, ...metadata };
    this.state.totalExperiments++;

    if (!this.state.bestNodeId || score > (this.bestNode?.score ?? -Infinity)) {
      this.state.bestNodeId = id;
    }
  }

  markFailed(id: string, error?: string) {
    const node = this.state.nodes[id];
    if (!node) return;
    node.status = "failed";
    node.completedAt = new Date().toISOString();
    if (error) node.metadata.error = error;
    this.state.totalExperiments++;
  }

  markPruned(id: string) {
    const node = this.state.nodes[id];
    if (node) node.status = "pruned";
  }

  selectExpansionCandidates(count: number, maxDepth: number, explorationC: number): ITreeNode[] {
    const completed = this.getCompletedNodes();
    if (completed.length === 0) {
      const root = this.root;
      return root && root.status === "completed" ? [root] : [];
    }

    const expandable = completed.filter(
      (n) => n.status !== "pruned" && n.depth < maxDepth
    );
    if (expandable.length === 0) return [];

    const totalVisits = expandable.reduce((sum, n) => sum + n.children.length + 1, 0);
    const scored = expandable.map((node) => {
      const visits = node.children.length + 1;
      const exploit = node.score ?? 0;
      const explore = explorationC * Math.sqrt(Math.log(totalVisits) / visits);
      return { node, ucb1: exploit + explore };
    });

    scored.sort((a, b) => b.ucb1 - a.ucb1);
    return scored.slice(0, count).map((s) => s.node);
  }

  detectDiminishingReturns(nodeId: string, epsilon: number, requiredCount: number): boolean {
    const ancestry = this.getAncestry(nodeId);
    if (ancestry.length < requiredCount + 1) return false;

    const recent = ancestry.slice(-(requiredCount + 1));
    let plateauCount = 0;
    for (let i = 1; i < recent.length; i++) {
      const prev = recent[i - 1].score;
      const curr = recent[i].score;
      if (prev !== null && curr !== null && Math.abs(curr - prev) < epsilon) {
        plateauCount++;
      }
    }
    return plateauCount >= requiredCount;
  }

  findCrossoverCandidates(): [ITreeNode, ITreeNode] | null {
    const completed = this.getCompletedNodes();
    if (completed.length < 2) return null;

    const sorted = [...completed].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    const topNodes = sorted.slice(0, Math.min(5, sorted.length));

    for (let i = 0; i < topNodes.length; i++) {
      for (let j = i + 1; j < topNodes.length; j++) {
        const a = topNodes[i];
        const b = topNodes[j];
        if (!this.shareAncestor(a, b, 2)) {
          const alreadyCrossed = this.getAllNodes().some(
            (n) =>
              n.source === "crossover" &&
              n.parentIds.includes(a.id) &&
              n.parentIds.includes(b.id)
          );
          if (!alreadyCrossed) return [a, b];
        }
      }
    }
    return null;
  }

  private shareAncestor(a: ITreeNode, b: ITreeNode, withinDepth: number): boolean {
    const ancestryA = new Set(this.getAncestry(a.id).slice(-withinDepth).map((n) => n.id));
    const ancestryB = this.getAncestry(b.id).slice(-withinDepth);
    return ancestryB.some((n) => ancestryA.has(n.id));
  }

  formatTrajectory(nodeId: string): string {
    const ancestry = this.getAncestry(nodeId);
    const lines = ancestry.map((n, i) => {
      const delta = i > 0 && n.score !== null && ancestry[i - 1].score !== null
        ? ` (${n.score! > ancestry[i - 1].score! ? "+" : ""}${(n.score! - ancestry[i - 1].score!).toFixed(4)})`
        : "";
      return `  [${n.id}]  ${n.score?.toFixed(6) ?? "pending"}  "${n.description}"${delta}`;
    });

    const best = this.bestNode;
    let result = "Branch history:\n" + lines.join("\n");
    if (best && best.id !== nodeId) {
      result += `\n\nCurrent global best: ${best.score?.toFixed(6)} on branch [${best.id}] via "${best.description}"`;
    }
    return result;
  }

  formatSiblingContext(parentId: string): string {
    const siblings = this.getChildren(parentId);
    if (siblings.length === 0) return "No previous experiments from this parent.";

    return siblings
      .map((s) => {
        const status =
          s.status === "running"
            ? "IN-FLIGHT"
            : s.status === "completed"
              ? `score=${s.score?.toFixed(6)}`
              : s.status;
        const hType = s.hypothesisType ? ` [${s.hypothesisType}]` : "";
        return `- [${s.id}] ${status}: "${s.description}"${hType}`;
      })
      .join("\n");
  }

  getRunningNodes(): ITreeNode[] {
    return this.getAllNodes().filter((n) => n.status === "running" || n.status === "pending");
  }

  formatGlobalInFlightContext(): string {
    const inFlight = this.getRunningNodes();
    if (inFlight.length === 0) return "No experiments currently in flight.";

    return inFlight
      .map((n) => {
        const hyp = n.hypothesis ? `hypothesis: "${n.hypothesis}"` : `"${n.description}"`;
        return `- [${n.id}] on branch [${n.parentId ?? "root"}]: ${hyp}`;
      })
      .join("\n");
  }

  formatAsciiTree(): string {
    const root = this.root;
    if (!root) return "(empty tree)";
    const bestId = this.state.bestNodeId;
    return renderNode(root, this.state.nodes, bestId, "", "");
  }

  async save() {
    while (this.lockPromise) await this.lockPromise;

    let release!: () => void;
    this.lockPromise = new Promise((r) => (release = r));
    try {
      await writeFile(this.treePath, JSON.stringify(this.state, null, 2));
    } finally {
      this.lockPromise = null;
      release();
    }
  }

  static async load(projectDir: string): Promise<ResearchTree> {
    const treePath = `${projectDir}/${TREE_FILE}`;
    if (!existsSync(treePath)) return new ResearchTree(projectDir);

    const raw = await readFile(treePath, "utf-8");
    const state = JSON.parse(raw) as ITreeState;
    return new ResearchTree(projectDir, state);
  }
}

function shortId(): string {
  return randomUUID().slice(0, 8);
}

function renderNode(
  node: ITreeNode,
  nodes: Record<string, ITreeNode>,
  bestId: string | null,
  prefix: string,
  connector: string
): string {
  const scoreStr = node.score !== null ? `score=${node.score.toFixed(4)}` : "pending";
  const bestMark = node.id === bestId ? " ★ best" : "";
  const statusTag = node.status === "pruned" ? ", pruned" : "";
  const line = `${connector}[${node.id}] ${scoreStr} "${node.description}" (${node.source}${statusTag})${bestMark}`;

  const children = node.children.map((cid) => nodes[cid]).filter(Boolean);
  const childLines = children.map((child, i) => {
    const isLast = i === children.length - 1;
    const childConnector = prefix + (isLast ? "└── " : "├── ");
    const childPrefix = prefix + (isLast ? "    " : "│   ");
    return renderNode(child, nodes, bestId, childPrefix, childConnector);
  });

  return [line, ...childLines].join("\n");
}
