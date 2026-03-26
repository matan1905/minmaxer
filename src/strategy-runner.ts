import { resolve } from "path";
import { createResources } from "./defaults";

const [strategyPath, resourcesDir] = process.argv.slice(2);
if (!strategyPath || !resourcesDir) {
  process.stderr.write("Usage: strategy-runner <strategyPath> <resourcesDir>\n");
  process.exit(1);
}

const resources = createResources(resourcesDir);

try {
  const cacheBuster = `?t=${Date.now()}_${Math.random()}`;
  const mod = await import(resolve(strategyPath) + cacheBuster);
  if (typeof mod.strategy !== "function") {
    process.stderr.write("strategy.ts must export a 'strategy' function\n");
    process.exit(1);
  }
  const result = await mod.strategy(resources);
  process.stdout.write(JSON.stringify(result));
} catch (err) {
  process.stderr.write(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
