import { resolve } from "path";
import { createResources } from "./defaults";

const [strategyPath, resourcesDir] = process.argv.slice(2);
if (!strategyPath || !resourcesDir) {
  process.stderr.write("Usage: strategy-runner <strategyPath> <resourcesDir>\n");
  process.exit(1);
}

const resources = createResources(resourcesDir);

async function readStdinUtf8(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of Bun.stdin.stream()) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf-8");
}

try {
  const cacheBuster = `?t=${Date.now()}_${Math.random()}`;
  const mod = await import(resolve(strategyPath) + cacheBuster);
  if (typeof mod.strategy !== "function") {
    process.stderr.write("strategy.ts must export a 'strategy' function\n");
    process.exit(1);
  }
  const raw = await readStdinUtf8();
  const trimmed = raw.trim();
  const result =
    trimmed === "" ? await mod.strategy(resources) : await mod.strategy(resources, JSON.parse(trimmed));
  process.stdout.write(JSON.stringify(result));
} catch (err) {
  process.stderr.write(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
