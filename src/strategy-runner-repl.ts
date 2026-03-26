import { createInterface } from "node:readline";
import { resolve } from "path";
import { createResources } from "./defaults";

const [strategyPath, resourcesDir] = process.argv.slice(2);
if (!strategyPath || !resourcesDir) {
  process.stderr.write("Usage: strategy-runner-repl <strategyPath> <resourcesDir>\n");
  process.exit(1);
}

const resources = createResources(resourcesDir);

const cacheBuster = `?t=${Date.now()}_${Math.random()}`;
const mod = await import(resolve(strategyPath) + cacheBuster);
if (typeof mod.strategy !== "function") {
  process.stderr.write("strategy.ts must export a 'strategy' function\n");
  process.exit(1);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

let tail = Promise.resolve();
rl.on("line", (line) => {
  tail = tail
    .then(async () => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const state = JSON.parse(trimmed) as unknown;
      const action = await mod.strategy(resources, state);
      process.stdout.write(`${JSON.stringify(action)}\n`);
    })
    .catch((err: unknown) => {
      process.stderr.write(err instanceof Error ? err.message : String(err));
      process.stderr.write("\n");
      process.exit(1);
    });
});

rl.on("close", () => {
  void tail.finally(() => process.exit(0));
});
