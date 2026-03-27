import { resolve } from "path";
import { createResources } from "./defaults";
import { createInterface } from "readline";

const [strategyPath, resourcesDir] = process.argv.slice(2);
if (!strategyPath || !resourcesDir) {
  process.stderr.write("Usage: strategy-runner <strategyPath> <resourcesDir>\n");
  process.exit(1);
}

const resources = createResources(resourcesDir);

let strategyFn: (resources: any, input: any) => Promise<unknown>;

try {
  const cacheBuster = `?t=${Date.now()}_${Math.random()}`;
  const mod = await import(resolve(strategyPath) + cacheBuster);
  if (typeof mod.strategy !== "function") {
    process.stderr.write("strategy.ts must export a 'strategy' function\n");
    process.exit(1);
  }
  strategyFn = mod.strategy;
} catch (err) {
  process.stderr.write(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

// Signal readiness to parent
process.stdout.write(JSON.stringify({ ready: true }) + "\n");

const rl = createInterface({ input: process.stdin });

for await (const line of rl) {
  try {
    const request = JSON.parse(line);
    const result = await strategyFn(resources, request.input);
    process.stdout.write(JSON.stringify({ ok: true, result }) + "\n");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stdout.write(JSON.stringify({ ok: false, error: message }) + "\n");
  }
}
