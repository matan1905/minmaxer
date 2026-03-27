# Example: Knapsack Packing

This walkthrough builds a complete project from scratch and explores the key features of minmaxer.

## The problem

You're packing a bag for a trip. Each item has a weight and a value (how useful it is). Your bag has a weight limit — you can't take everything. The goal: **pick the combination of items that gives you the most total value without exceeding the weight limit.**

This is a classic optimization problem known as the "knapsack problem." There's no single obvious answer — different selection strategies (pick the lightest items, pick the most valuable, pick the best value-per-kg ratio, etc.) produce different results. That makes it a perfect playground for minmaxer to explore.

## 1. Create the project

```bash
minmaxer init knapsack
cd knapsack
```


## 2. Add the items data

Create `resources/items.json`:

```json
[
  { "name": "Tent",           "weight": 35, "value": 90 },
  { "name": "Sleeping bag",   "weight": 20, "value": 80 },
  { "name": "Water filter",   "weight":  5, "value": 70 },
  { "name": "Stove",          "weight": 10, "value": 55 },
  { "name": "First aid kit",  "weight":  8, "value": 65 },
  { "name": "Rain jacket",    "weight":  3, "value": 50 },
  { "name": "Headlamp",       "weight":  2, "value": 45 },
  { "name": "Map & compass",  "weight":  1, "value": 40 },
  { "name": "Hammock",        "weight": 12, "value": 35 },
  { "name": "Camp chair",     "weight": 15, "value": 20 },
  { "name": "Binoculars",     "weight": 10, "value": 25 },
  { "name": "Book",           "weight":  4, "value": 15 },
  { "name": "Pillow",         "weight":  6, "value": 30 },
  { "name": "Towel",          "weight":  3, "value": 35 },
  { "name": "Snacks",         "weight":  7, "value": 50 }
]
```

## 3. Write the eval

Replace the contents of `eval.ts`. The generated file includes type declarations (`IResources`, `IEvalResult`, `StrategyFn`) — keep those and replace the `evaluate` function:

```typescript
export async function evaluate(strategyFn: StrategyFn, resources: IResources): Promise<IEvalResult> {
  const items = JSON.parse(await resources.readFile("items.json"));
  const weightLimit = 40 + Math.floor(Math.random() * 21);

  const picked = (await strategyFn(resources, { weightLimit })) as string[];

  let totalWeight = 0;
  let totalValue = 0;
  for (const name of picked) {
    const item = items.find((i: any) => i.name === name);
    if (!item) continue;
    totalWeight += item.weight;
    totalValue += item.value;
  }

  if (totalWeight > weightLimit) return { score: 0, summary: `Over weight limit: ${totalWeight}/${weightLimit}` };
  return { score: totalValue, summary: `${picked.length} items, ${totalWeight}kg, value ${totalValue} (limit was ${weightLimit}kg)` };
}
```

The weight limit varies randomly between 40–60kg on each evaluation, and is passed to the strategy via the `input` parameter. This means the strategy can adapt to each specific limit rather than guessing.

## 4. Write a baseline strategy

Replace the `strategy` function in `strategy.ts` (keep the type declarations):

```typescript
export async function strategy(resources: IResources, input?: any): Promise<string[]> {
  const items = JSON.parse(await resources.readFile("items.json"));
  const weightLimit = input?.weightLimit ?? 40;
  const picked: string[] = [];
  let weight = 0;

  for (const item of items) {
    if (weight + item.weight <= weightLimit) {
      picked.push(item.name);
      weight += item.weight;
    }
  }

  return picked;
}
```

This just takes items in order until the bag is full. It works, but it doesn't think about which items are *worth* taking.

## 5. Configure a model

Edit `minmaxer.config.ts`:

```typescript
const config = {
  concurrency: 3,
  maxDepth: 5,
  piModel: "claude-sonnet-4-20250514",
  piProvider: "anthropic",
};

export default config;
```

A small `maxDepth` keeps the run short. Increase it for deeper exploration.

## 6. Run it

```bash
minmaxer run
```

The AI agents will start exploring different strategies in parallel:

- One might sort by value and take the highest-value items first
- Another might sort by value-per-kg ratio (the "efficiency" approach)
- Another might try exhaustive combinations for small subsets
- Crossover experiments might merge ideas from different branches

Watch the tree grow with `minmaxer status` or `minmaxer tree` in another terminal.

## 7. Seed your own ideas

While it's running, add ideas via the CLI:

```bash
minmaxer add-idea "Penalize heavy items and prefer light high-value ones"
minmaxer add-idea "Try a greedy approach sorted by value/weight ratio"
```

These get picked up as priority experiments on the next cycle.

## 8. Check results

```bash
minmaxer best
```

This shows the best-scoring strategy and the full chain of experiments that led to it.

The interesting part isn't the final answer — it's watching the tree branch out, seeing which strategies the AI invents, how crossover merges ideas, and how meta-reflections steer later experiments.

## Beyond the example

This knapsack eval is deliberately minimal. In a real project you'd typically:

- **Run many trials per evaluation** — average across 100+ randomized runs instead of a single one, so scores reflect consistent performance rather than luck
- **Use a richer scoring function** — combine multiple signals (e.g. accuracy, speed, robustness) into a weighted score
- **Put reference data in `resources/`** — training sets, lookup tables, domain knowledge the strategy can read and learn from
- **Write detailed `AGENTS.md`** — explain the domain, what good looks like, and what pitfalls to avoid so the AI agents start with useful context
- **Add Pi extensions** — give agents tools like web search or API access to research approaches before modifying the strategy
