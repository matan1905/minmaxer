# minmaxeverything

Autonomous parallel research framework. You define a scoring function, the AI explores strategies to maximize it across a tree of parallel experiments.

- [Example walkthrough](EXAMPLE.md) — build a complete project from scratch
- [Plugin documentation](PLUGINS.md) — middleware, lifecycle hooks, built-in plugins, writing your own

## Install

```bash
git clone <this-repo>
cd minmaxeverything
bun install
bun link
```

After `bun link`, `minmaxer` is available as a command in any terminal session.

## Setup

```bash
minmaxer init my-project
cd my-project
```

This creates a project with `eval.ts`, `strategy.ts`, `AGENTS.md`, `ideas.md`, `minmaxer.config.ts`, and a `resources/` folder. The project is self-contained — no dependencies on minmaxer are installed into it.

### Configure a model

Edit `minmaxer.config.ts` and set `piModel` and `piProvider`:

```typescript
const config = {
  concurrency: 3,
  piModel: "claude-sonnet-4-20250514",
  piProvider: "anthropic",
};

export default config;
```

You also need the provider's API key set in your environment (e.g. `ANTHROPIC_API_KEY`). Pi supports 15+ providers — run `pi --models` to see all available models if you have Pi installed globally, or check [pi.dev](https://pi.dev) for the full list.

### Write your eval

Edit `eval.ts` — this is the only file you write. It imports the strategy function, runs it, and returns a score:

```typescript
export async function evaluate(strategyFn: StrategyFn, resources: IResources, context?: IEvalContext): Promise<IEvalResult> {
  const result = await strategyFn(resources, { hand: dealHand() });
  return { score: computeScore(result) };
}
```

The `strategyFn` accepts an optional second argument — any JSON-serializable data you want to pass per call (game state, dealt hand, scenario config, etc.). The optional `context` parameter receives data from plugins, namespaced by plugin key (e.g. `context.arena`, `context["multi-trial"]`).

### Write a baseline strategy

Edit `strategy.ts` with a starting implementation. The AI will modify this file to maximize your eval score:

```typescript
export async function strategy(resources: IResources, input?: any): Promise<unknown> {
  return {};
}
```

### Run

```bash
minmaxer run
```

The system creates a tree of experiments, each in an isolated git worktree with its own AI agent modifying the strategy. Results are scored and the tree expands toward higher scores.

## CLI

```
minmaxer init <name>              Create a new research project
minmaxer run [options]            Start the research loop
minmaxer resume [options]         Resume a previous run
minmaxer status                   Show current tree status
minmaxer tree                     Print the experiment tree
minmaxer best                     Show the best node and its ancestry
minmaxer add-idea "description"   Add a human idea to explore
minmaxer ls                       List all strategies with scores
minmaxer checkout <id>            Checkout a strategy by node ID
minmaxer eval                     Evaluate the current strategy with logs
minmaxer add-plugin <name>        Add a plugin to the project
minmaxer remove-plugin <name>     Remove a plugin from the project
```

### Run options

```
--concurrency <n>    Parallel workers (default: 3)
--max-depth <n>      Max tree depth (default: 15)
--dir <path>         Project directory (default: cwd)
```

## User-seeded ideas

Add ideas to `ideas.md` at any time (even while running):

```markdown
- Try a completely different sorting algorithm
- Reduce memory allocations by pooling buffers
- What if we precompute the lookup table? > parent: a1b2c3d4
```

Ideas get priority over AI-generated experiments. Use `> parent: <node-id>` to branch from a specific node.

## Configuration

Full `minmaxer.config.ts` options:

```typescript
const config = {
  concurrency: 3,
  maxDepth: 15,
  explorationConstant: 1.41,
  diminishingEpsilon: 0.001,
  diminishingCount: 3,
  piModel: "claude-sonnet-4-20250514",
  piProvider: "anthropic",
  piExtensions: [],
  piSkills: false,

  plugins: [
    { name: "tournament", config: { interval: 20, topK: 5 } },
    { name: "reflection", config: { interval: 10 } },
  ],
};

export default config;
```

## Plugins

The framework is extensible through a middleware-based plugin system. See the full [plugin documentation](PLUGINS.md) for config format, middleware phases, lifecycle hooks, writing and publishing plugins, and all built-in plugins.

## Agent extensions

Give agents extra capabilities via [Pi extensions](https://github.com/badlogic/pi-mono/tree/main/packages/coding-agent#extensions). Extensions can register custom tools the agent can call — web search, URL fetching, database lookups, etc.

```typescript
const config = {
  piExtensions: ["./extensions/web-fetch.ts"],
};
```

An extension is a TypeScript file that exports a default function receiving Pi's `ExtensionAPI`. Example web-fetch extension:

```typescript
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "web_fetch",
    label: "Fetch URL",
    description: "Fetch a URL and return its text content",
    parameters: Type.Object({
      url: Type.String({ description: "URL to fetch" }),
    }),
    async execute(toolCallId, params) {
      const res = await fetch(params.url);
      const text = await res.text();
      return { content: [{ type: "text", text }], details: {} };
    },
  });
}
```

Set `piSkills: true` to enable [Pi skill](https://github.com/badlogic/pi-mono/tree/main/packages/coding-agent#skills) discovery from `.pi/skills/`, `~/.pi/agent/skills/`, etc.

## How it works

- **UCB1 tree search** balances exploring new branches vs deepening promising ones
- **Meta-reflection** (plugin) periodically analyzes experiment history and writes insights that guide future runs
- **Crossover** merges strategies from two high-scoring divergent branches
- **Diminishing returns pruning** auto-prunes branches that plateau
- **Tournament re-evaluation** (plugin) periodically re-tests top strategies to filter noise
- **Experiment log** each branch maintains `experiments.log` with diffs and scores for the agent to study

## Project structure

```
my-project/
  eval.ts              Your scoring function (write once)
  strategy.ts          Baseline strategy (AI modifies this)
  AGENTS.md            Instructions for the AI agent
  ideas.md             Human-seeded research ideas
  minmaxer.config.ts   Configuration
  resources/           Read-only reference data
  tree.json            Auto-generated tree state
  worktrees/           Auto-managed git worktrees
  checkpoints/         Best strategies (checkpoint plugin)
  strategies/          Opponent snapshots (arena plugin)
  .minmaxer/           Plugin state files
```

## License

MIT
