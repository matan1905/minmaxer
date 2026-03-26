import { resolve } from "path";
import type { IConfig, ITreeNode, ISelectCandidatesCtx, IGenerateHypothesisCtx, IHypothesis } from "./types";
import { ResearchTree } from "./tree";
import { runExperiment } from "./worker";
import { parseIdeas, markIdeaExplored } from "./ideas";
import type { PluginManager } from "./plugins";

export class Orchestrator {
  private tree: ResearchTree;
  private config: IConfig;
  private projectDir: string;
  private plugins: PluginManager;
  private running = false;
  private activeWorkers = 0;
  private abortController = new AbortController();
  private inFlightPromises: Set<Promise<void>> = new Set();

  constructor(projectDir: string, tree: ResearchTree, config: IConfig, plugins: PluginManager) {
    this.projectDir = projectDir;
    this.tree = tree;
    this.config = config;
    this.plugins = plugins;
  }

  get signal() {
    return this.abortController.signal;
  }

  async run() {
    this.running = true;
    console.log(`\n🔬 minmaxer starting with concurrency=${this.config.concurrency}, maxDepth=${this.config.maxDepth}\n`);

    await this.plugins.runHook("onRunStart", { tree: this.tree, config: this.config });

    if (!this.tree.root) {
      const root = this.tree.createRoot("baseline");
      await this.tree.save();
      console.log(`Created root node [${root.id}]`);

      if (!this.running) return this.shutdown();

      const result = await runExperiment(root, this.tree, this.projectDir, this.config, this.plugins, this.abortController.signal);
      if (result) {
        console.log(`Baseline score: ${result.score.toFixed(6)}\n`);
      }
    } else {
      const root = this.tree.root;
      const best = this.tree.bestNode;
      const nodes = this.tree.getAllNodes();
      const completed = nodes.filter((n) => n.status === "completed").length;
      console.log(`Resuming from existing tree (${nodes.length} nodes, ${completed} completed)`);
      console.log(`Baseline score: ${root.score?.toFixed(6) ?? "N/A"}`);
      if (best && best.id !== root.id) console.log(`Best score: ${best.score?.toFixed(6)} [${best.id}]`);
      console.log();
    }

    while (this.running) {
      await this.tick();
      if (this.running) await sleep(500);
    }

    await this.shutdown();
  }

  stop() {
    this.running = false;
    this.abortController.abort();
  }

  private async shutdown() {
    if (this.inFlightPromises.size > 0) {
      console.log(`Waiting for ${this.inFlightPromises.size} in-flight worker(s) to finish...`);
      await Promise.allSettled([...this.inFlightPromises]);
    }

    await this.plugins.runHook("onRunStop", { tree: this.tree });
    console.log("Shutdown complete.");
  }

  private async tick() {
    const freeSlots = this.config.concurrency - this.activeWorkers;
    if (freeSlots <= 0) return;

    // Step 1: Human ideas get priority — these are pre-formed hypotheses
    const humanIdeas = await this.consumeHumanIdeas(freeSlots);
    const remainingSlots = freeSlots - humanIdeas.length;

    const aiNodes: ITreeNode[] = [];
    if (remainingSlots > 0 && this.running) {
      // Step 2: Crossover — hypothesis is the crossover description
      const crossover = this.maybeCrossover();
      if (crossover) aiNodes.push(crossover);

      // Step 3: UCB1 selection of parent nodes
      const candidates = await this.plugins.runPhase<ISelectCandidatesCtx, ITreeNode[]>("selectCandidates", {
        tree: this.tree,
        count: remainingSlots - aiNodes.length,
        config: this.config,
      });

      // Step 4: SEQUENTIAL hypothesis generation for each candidate
      // This is serialized so each hypothesis generator sees the previous one as in-flight
      for (const parent of candidates) {
        if (!this.running) break;

        if (this.tree.detectDiminishingReturns(parent.id, this.config.diminishingEpsilon, this.config.diminishingCount)) {
          this.tree.markPruned(parent.id);
          await this.tree.save();
          console.log(`Pruned branch [${parent.id}] - diminishing returns at score ${parent.score?.toFixed(6)}`);
          continue;
        }

        // Generate a hypothesis via LLM (serialized — sees previous siblings + in-flight)
        const hypothesis = await this.plugins.runPhase<IGenerateHypothesisCtx, IHypothesis>("generateHypothesis", {
          parent,
          tree: this.tree,
          config: this.config,
          projectDir: this.projectDir,
        });

        const child = this.tree.createChild(parent.id, hypothesis.text, "ai", {
          text: hypothesis.text,
          type: hypothesis.type,
        });
        await this.tree.save();
        await this.plugins.runHook("onNodeCreated", { node: child, tree: this.tree });
        aiNodes.push(child);

        console.log(`Generated hypothesis [${child.id}] (${hypothesis.type}): "${hypothesis.text}"`);
      }
    }

    // Step 5: PARALLEL execution of all nodes
    const allNodes = [...humanIdeas, ...aiNodes];
    allNodes.forEach((node) => this.executeNode(node));
  }

  private async consumeHumanIdeas(maxCount: number): Promise<ITreeNode[]> {
    const ideasPath = resolve(this.projectDir, this.config.ideasFile);
    const ideas = await parseIdeas(ideasPath);
    const unexplored = ideas.filter((i) => !i.explored);
    const batch = unexplored.slice(0, maxCount);
    const nodes: ITreeNode[] = [];

    for (const idea of batch) {
      if (!this.running) break;

      const parentId = idea.parentId ?? this.tree.root?.id;
      if (!parentId) continue;

      const parent = this.tree.getNode(parentId);
      if (!parent) continue;

      const node = this.tree.createChild(parentId, idea.text, "human");
      await this.tree.save();
      await markIdeaExplored(ideasPath, idea.text);
      await this.plugins.runHook("onNodeCreated", { node, tree: this.tree });
      nodes.push(node);
      console.log(`Queued human idea: "${idea.text}" as [${node.id}]`);
    }

    return nodes;
  }

  private maybeCrossover(): ITreeNode | null {
    const pair = this.tree.findCrossoverCandidates();
    if (!pair) return null;

    const [a, b] = pair;
    const desc = `crossover: [${a.id}] "${a.description}" x [${b.id}] "${b.description}"`;
    const node = this.tree.createCrossoverChild(a.id, b.id, desc);
    console.log(`Created crossover node [${node.id}] from [${a.id}] x [${b.id}]`);
    return node;
  }

  private executeNode(node: ITreeNode) {
    this.activeWorkers++;
    const promise: Promise<void> = runExperiment(node, this.tree, this.projectDir, this.config, this.plugins, this.abortController.signal)
      .then(() => {})
      .catch(() => {})
      .finally(() => { this.inFlightPromises.delete(promise); this.activeWorkers--; });
    this.inFlightPromises.add(promise);
    return promise;
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
