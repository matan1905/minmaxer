# Plugins

The framework is extensible through a middleware-based plugin system. Plugins can wrap core phases, listen to lifecycle events, and compose with each other.

## Plugin config format

Each plugin entry is an object with `name`, optional `key`, and optional `config`:

```typescript
plugins: [
  { name: "tournament", config: { interval: 20, topK: 5 } },
  { name: "multi-trial", config: { trials: 5 } },
  { name: "checkpoint" },
]
```

The same plugin can appear multiple times with different configs. Each instance must have a unique `key` (defaults to `name`):

```typescript
plugins: [
  { name: "multi-trial", key: "pre-arena-trials", config: { trials: 3, aggregation: "mean" } },
  { name: "arena", config: { eloK: 32 } },
  { name: "multi-trial", key: "post-arena-trials", config: { trials: 5, aggregation: "median" } },
]
```

If two plugins share the same key, the framework throws an error at startup. The key is used for the plugin's persistent store file (`.minmaxer/<key>.json`) and for namespacing evalContext data.

Shorthand string entries are also supported: `"tournament"` is equivalent to `{ name: "tournament" }`.

## Middleware phases

Plugins wrap four core phases. Each wrapper receives a context and a `next()` function to call the next wrapper (or the default implementation):

| Phase | Context | Returns | Purpose |
|---|---|---|---|
| `selectCandidates` | tree, count, config | `ITreeNode[]` | Choose which nodes to expand next |
| `buildPrompt` | node, tree, config, projectDir | `IPromptResult` | Build the system/task prompt for the AI agent |
| `runEval` | node, tree, strategyDir, projectDir, config, evalContext | `IEvalResult` | Execute the evaluation function |
| `resolveScore` | result, node, tree | `number` | Determine the final score from an eval result |

## Middleware execution order

Plugins are loaded in array order. The **first** registered wrapper is the **outermost** in the middleware chain:

```
plugin[0].wrap → plugin[1].wrap → ... → defaultImplementation
```

This means the first plugin's `next()` calls the second plugin, whose `next()` calls the default. This ordering is important when composing plugins.

**Example — multi-trial + arena:**

Arena selects opponents based on Elo proximity and uncertainty, not randomly. Its selection is deterministic given the current Elo registry, which only updates after `resolveScore` (after all trials complete). So regardless of plugin order, arena picks the same opponents for all trials within a single evaluation.

The difference is *when* arena's `wrap("runEval")` runs relative to multi-trial's loop:

```typescript
plugins: [
  { name: "multi-trial", key: "trials", config: { trials: 5 } },
  { name: "arena" },
]
// multi-trial calls next() 5 times → each call goes through arena's wrap
// arena re-resolves + re-imports opponent modules each time (same opponents, extra overhead)
// Use this order if you want arena to potentially see per-trial evalContext changes
```

```typescript
plugins: [
  { name: "arena" },
  { name: "multi-trial", key: "trials", config: { trials: 5 } },
]
// arena picks opponents ONCE, injects into evalContext, calls next()
// multi-trial runs 5 trials with the same evalContext (same opponents, no redundant work)
// This is the more efficient order for arena + multi-trial
```

Both produce the same result (5 trials against the same Elo-selected opponents), but the second order avoids redundant opponent resolution.

## Lifecycle hooks

Plugins can listen to events for side effects:

| Hook | Context | When |
|---|---|---|
| `onRunStart` | tree, config | Framework starts |
| `onNodeCreated` | node, tree | New experiment node created |
| `onNodeCompleted` | node, result, worktreePath, tree | Experiment finished |
| `onBeforeCleanup` | node, tree | Before worktree cleanup |
| `onRunStop` | tree | Framework stops |

## Plugin resolution

Plugins are resolved in this order:

1. **Built-in** — `tournament`, `reflection`, `multi-trial`, `checkpoint`, `dashboard`, `arena` ship with the framework
2. **npm package** — name `foo` resolves to `minmaxer-plugin-foo`
3. **Local path** — `./my-plugin.ts` resolves relative to the project

## Writing a plugin

A plugin is a function that receives a `IPluginContext`:

```typescript
import type { IPluginContext } from "minmaxeverything";

export default function (ctx: IPluginContext) {
  // wrap a phase — use setEvalContext to namespace your data
  ctx.wrap("runEval", async (context, next) => {
    ctx.setEvalContext(context, { myData: "hello" });
    // eval.ts receives this as context[ctx.key].myData
    return next(context);
  });

  // listen to events
  ctx.on("onNodeCompleted", async ({ node, result }) => {
    console.log(`node ${node.id} scored ${result.score}`);
  });

  // persistent state across runs
  const count = await ctx.store.get<number>("runCount") ?? 0;
  await ctx.store.set("runCount", count + 1);

  // invoke other phases from hooks
  ctx.on("onNodeCompleted", async ({ node, tree }) => {
    const reEvalResult = await ctx.runPhase("runEval", { node, tree, ... });
  });
}
```

**Plugin context API:**

| Property/Method | Description |
|---|---|
| `key` | Unique instance key (from plugin entry's `key` field, defaults to `name`) |
| `projectDir` | Absolute path to the user's project |
| `config` | Full framework config |
| `pluginConfig` | This plugin instance's config from the `config` field in the plugin entry |
| `tree` | The research tree (live reference) |
| `setEvalContext(runEvalCtx, data)` | Write data to `evalContext[key]` — enforces namespacing |
| `wrap(phase, fn)` | Add middleware to a phase |
| `on(event, handler)` | Listen to a lifecycle hook |
| `runPhase(phase, ctx)` | Invoke a phase (including all middleware) |
| `store` | Persistent key-value store (saved to `.minmaxer/<key>.json`) |
| `onInstall(fn)` | Handler called by `minmaxer add-plugin` |
| `onRemove(fn)` | Handler called by `minmaxer remove-plugin` |

## Publishing a plugin

Publish an npm package named `minmaxer-plugin-<name>` with a default export function. Users install it via the CLI:

```bash
minmaxer add-plugin my-plugin  # installs minmaxer-plugin-my-plugin from npm
```

The `onInstall` hook can return default config and scaffold files:

```typescript
ctx.onInstall(async ({ projectDir }) => {
  mkdirSync(join(projectDir, "data"), { recursive: true });
  return { config: { threshold: 0.5, maxRetries: 3 } };
});
```

## Managing plugins via CLI

```bash
minmaxer add-plugin arena          # adds built-in arena plugin
minmaxer add-plugin my-plugin      # installs minmaxer-plugin-my-plugin from npm
minmaxer remove-plugin arena       # removes all instances of arena from config
```

`add-plugin` resolves the plugin, runs its `onInstall` hook, and appends it to `minmaxer.config.ts`. `remove-plugin` runs `onRemove` and cleans up the config.

## Built-in plugins

### tournament

Re-evaluates top-K strategies periodically to filter noise from scores.

```typescript
{ name: "tournament", config: { interval: 20, topK: 5 } }
```

| Option | Default | Description |
|---|---|---|
| `interval` | 20 | Run tournament every N completed experiments |
| `topK` | 5 | Number of top strategies to re-evaluate |

**Hooks:** `onNodeCompleted` — triggers re-evaluation when experiment count hits interval.

### reflection

Periodically generates a meta-analysis of the experiment tree and injects insights into `AGENTS.md` so future agents benefit from accumulated knowledge.

```typescript
{ name: "reflection", config: { interval: 10 } }
```

| Option | Default | Description |
|---|---|---|
| `interval` | 10 | Reflect every N completed experiments |

**Hooks:** `onNodeCompleted` — triggers reflection generation.

### multi-trial

Wraps `runEval` to run N times and aggregate scores. Plugin data is namespaced under `evalContext["multi-trial"]` (or the plugin's key) with `trial` (0-indexed), `totalTrials`, and `previousResults` (array of `{ score, metadata }` from prior trials).

```typescript
{ name: "multi-trial", config: { trials: 10, aggregation: "mean" } }
```

| Option | Default | Description |
|---|---|---|
| `trials` | 10 | Number of evaluation runs per experiment |
| `aggregation` | `"mean"` | How to aggregate: `"mean"`, `"median"`, or `"min"` |

**Phases:** Wraps `runEval`.

The `previousResults` field enables stateful evaluations. For example, a rock-paper-scissors eval can implement tit-for-tat by reading what the opponent played in previous rounds:

```typescript
export async function evaluate(strategyFn, resources, context) {
  const mt = context?.["multi-trial"];
  const previousMoves = mt?.previousResults?.map(r => r.metadata?.opponentMove) ?? [];
  const opponentMove = titForTat(previousMoves);
  const myMove = await strategyFn(resources, { opponentMove });
  const score = resolve(myMove, opponentMove);
  return { score, metadata: { opponentMove } };
}
```

### checkpoint

Automatically saves the best strategy file whenever a new global best is reached.

```typescript
{ name: "checkpoint", config: { maxCheckpoints: 10 } }
```

| Option | Default | Description |
|---|---|---|
| `maxCheckpoints` | 10 | Max saved checkpoints (oldest auto-deleted) |

**Hooks:** `onNodeCompleted` — checks if node is new global best.

Saves to `checkpoints/` with a `README.md` listing all saved strategies.

### dashboard

Starts an HTTP server with a live dashboard showing the experiment tree, score progression chart, and event feed.

```typescript
{ name: "dashboard", config: { port: 3400 } }
```

| Option | Default | Description |
|---|---|---|
| `port` | 3400 | HTTP server port |

**Hooks:** `onRunStart` (start server), `onNodeCreated`, `onNodeCompleted` (update state), `onRunStop` (stop server).

Open `http://localhost:3400` in a browser while running.

### arena

Enables head-to-head competition between strategies using Elo ratings. Strategies are evaluated against opponents rather than (or in addition to) absolute metrics.

```typescript
{ name: "arena", config: { eloK: 32, opponentsPerEval: 1 } }
```

| Option | Default | Description |
|---|---|---|
| `eloK` | 32 | Elo K-factor (higher = more volatile ratings) |
| `opponentsPerEval` | 1 | Number of opponents per evaluation |

**Phases:** Wraps `runEval` (injects opponents into `evalContext.arena`), `resolveScore` (updates Elo), `selectCandidates` (Elo-based selection), `buildPrompt` (adds competition context).

The eval function receives isolated opponent strategy functions via `context.arena` (namespaced by plugin key). Opponents run in their own subprocesses, just like the main strategy:

```typescript
export async function evaluate(strategyFn, resources, context) {
  const { opponent } = context.arena;
  const gameState = generateGameState();
  const myResult = await strategyFn(resources, gameState);
  const opponentResult = await opponent(resources, gameState);
  return { score: myResult > opponentResult ? 1 : -1 };
}
```
