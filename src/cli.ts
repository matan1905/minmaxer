#!/usr/bin/env bun

import { resolve, dirname } from "path";
import { existsSync, mkdirSync, cpSync, writeFileSync, readdirSync } from "fs";
import { rm, unlink } from "fs/promises";
import { spawn } from "child_process";
import { createInterface } from "readline";
import { loadFile, writeFile as writeConfigFile } from "magicast";
import { ResearchTree } from "./tree";
import { Orchestrator } from "./orchestrator";
import { PluginManager, normalizePluginSpec } from "./plugins";
import { appendIdea } from "./ideas";
import { gitExec } from "./worker";
import { resolveModel } from "./pi";
import { DEFAULT_CONFIG, type IConfig, type IResources } from "./types";
import {
  defaultSelectCandidates,
  defaultBuildPrompt,
  defaultRunEval,
  defaultResolveScore,
  createResources,
} from "./defaults";
import { defaultGenerateHypothesis } from "./hypothesis";

const TEMPLATES_DIR = resolve(dirname(import.meta.dir), "templates");

async function main() {
  const args = process.argv.slice(2);
  const command = args[0];

  if (!command || command === "--help" || command === "-h") {
    printUsage();
    return;
  }

  switch (command) {
    case "init": return handleInit(args.slice(1));
    case "run": return handleRun(args.slice(1));
    case "resume": return handleRun(args.slice(1));
    case "status": return handleStatus(args.slice(1));
    case "tree": return handleTree(args.slice(1));
    case "best": return handleBest(args.slice(1));
    case "add-idea": return handleAddIdea(args.slice(1));
    case "add-plugin": return handleAddPlugin(args.slice(1));
    case "remove-plugin": return handleRemovePlugin(args.slice(1));
    case "reset": return handleReset(args.slice(1));
    case "ls": return handleLs(args.slice(1));
    case "checkout": return handleCheckout(args.slice(1));
    case "eval": return handleEval(args.slice(1));
    default:
      console.error(`Unknown command: ${command}`);
      printUsage();
      process.exit(1);
  }
}

function printUsage() {
  console.log(`
minmaxer - Autonomous parallel research framework

Usage: minmaxer <command> [options]

Commands:
  init <name>              Create a new research project
  run [options]            Start the autonomous research loop
  resume [options]         Resume a previous run (alias for run)
  status                   Show current tree status
  tree                     Print the research tree as ASCII
  best                     Show the best-scoring node and its ancestry
  add-idea "<description>" Add a human idea to the queue
  add-plugin <name>        Add a plugin to the project
  remove-plugin <name>     Remove a plugin from the project
  reset                    Remove all worktrees, tree state, and plugin data
  ls                       List all strategies with scores
  checkout <id>            Checkout a strategy branch by node ID
  eval                     Evaluate the current strategy and show logs

Run options:
  --concurrency <n>        Number of parallel workers (default: 3)
  --max-depth <n>          Maximum tree depth (default: 15)
  --dir <path>             Project directory (default: cwd)
  --verbose                Show live AI agent chat output (colored by agent)
`);
}

async function handleInit(args: string[]) {
  const name = args[0];
  if (!name) {
    console.error("Usage: minmaxer init <project-name>");
    process.exit(1);
  }

  const projectDir = resolve(process.cwd(), name);
  if (existsSync(projectDir)) {
    console.error(`Directory already exists: ${projectDir}`);
    process.exit(1);
  }

  mkdirSync(projectDir, { recursive: true });
  mkdirSync(resolve(projectDir, "resources"), { recursive: true });

  cpSync(TEMPLATES_DIR, projectDir, { recursive: true });
  writeFileSync(
    resolve(projectDir, ".gitignore"),
    "node_modules/\nworktrees/\ntree.json\nreflection.md\n.minmaxer/\nstrategies/\n*.log\n"
  );

  const proc = Bun.spawn(["git", "init"], { cwd: projectDir, stdout: "pipe", stderr: "pipe" });
  await proc.exited;

  const addProc = Bun.spawn(["git", "add", "-A"], { cwd: projectDir, stdout: "pipe", stderr: "pipe" });
  await addProc.exited;

  const commitProc = Bun.spawn(
    ["git", "commit", "-m", "initial minmaxer project"],
    { cwd: projectDir, stdout: "pipe", stderr: "pipe" }
  );
  await commitProc.exited;

  console.log(`
✅ Created minmaxer project: ${name}

Next steps:
  1. cd ${name}
  2. Edit eval.ts to define your scoring function
  3. Edit strategy.ts with a baseline implementation
  4. Add reference data to resources/ (optional)
  5. Add starting ideas to ideas.md (optional)
  6. Run: minmaxer run
`);
}

async function handleRun(args: string[]) {
  const projectDir = resolveProjectDir(args);
  const config = await loadConfig(projectDir, args);
  const tree = await ResearchTree.load(projectDir);

  const plugins = new PluginManager(projectDir, config);
  plugins.setTree(tree);
  plugins.registerDefault("selectCandidates", defaultSelectCandidates);
  plugins.registerDefault("generateHypothesis", defaultGenerateHypothesis);
  plugins.registerDefault("buildPrompt", defaultBuildPrompt);
  plugins.registerDefault("runEval", defaultRunEval);
  plugins.registerDefault("resolveScore", defaultResolveScore);

  if (config.plugins?.length) {
    await plugins.loadPlugins(config.plugins);
  }

  if (!config.piProvider || !config.piModel) {
    console.error("\n❌ No AI model configured. Set piProvider and piModel in minmaxer.config.ts");
    process.exit(1);
  }

  try {
    resolveModel(config);
  } catch (err) {
    console.error(`\n❌ Model configuration error: ${err instanceof Error ? err.message : String(err)}`);
    console.error(`   piProvider: ${config.piProvider}`);
    console.error(`   piModel: ${config.piModel}`);
    process.exit(1);
  }

  console.log(`Project: ${projectDir}`);
  console.log(`Config: concurrency=${config.concurrency}, maxDepth=${config.maxDepth}${config.verbose ? ", verbose=true" : ""}`);
  if (config.plugins?.length) {
    const pluginNames = config.plugins.map((p) => normalizePluginSpec(p).name);
    console.log(`Plugins: ${pluginNames.join(", ")}`);
  }

  const orchestrator = new Orchestrator(projectDir, tree, config, plugins);
  let isShuttingDown = false;

  const shutdown = () => {
    if (isShuttingDown) {
      console.log("\nForce quitting...");
      process.exit(1);
    }
    isShuttingDown = true;
    console.log("\n\nStopping gracefully... (press Ctrl+C again to force quit)");
    orchestrator.stop();
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  try {
    await orchestrator.run();
  } finally {
    process.removeListener("SIGINT", shutdown);
    process.removeListener("SIGTERM", shutdown);
  }
  process.exit(0);
}

async function handleAddPlugin(args: string[]) {
  const name = args[0];
  if (!name) {
    console.error("Usage: minmaxer add-plugin <name>");
    process.exit(1);
  }

  const projectDir = resolveProjectDir(args.slice(1));
  const config = await loadConfig(projectDir, []);

  const isBuiltin = isBuiltinPlugin(name);
  const isLocalPath = name.startsWith("./") || name.startsWith("/");

  if (!isBuiltin && !isLocalPath) {
    const npmName = `minmaxer-plugin-${name}`;
    console.log(`Installing ${npmName}...`);
    const proc = Bun.spawn(["bun", "add", npmName], { cwd: projectDir, stdout: "pipe", stderr: "pipe" });
    const exitCode = await proc.exited;
    if (exitCode !== 0) {
      const stderr = await new Response(proc.stderr).text();
      console.error(`Failed to install ${npmName}: ${stderr.trim()}`);
      process.exit(1);
    }
  }

  const plugins = new PluginManager(projectDir, config);
  const plugin = await plugins.loadSinglePlugin(name);

  let pluginDefaults: Record<string, unknown> = {};
  if (plugin.installHandler) {
    const result = await plugin.installHandler({ projectDir, config });
    if (result?.config) pluginDefaults = result.config;
  }

  await updateConfigFile(projectDir, name, pluginDefaults);
  console.log(`✅ Plugin "${name}" added successfully.`);
}

async function handleRemovePlugin(args: string[]) {
  const name = args[0];
  if (!name) {
    console.error("Usage: minmaxer remove-plugin <name>");
    process.exit(1);
  }

  const projectDir = resolveProjectDir(args.slice(1));
  const config = await loadConfig(projectDir, []);

  const hasPlugin = config.plugins?.some((p) => normalizePluginSpec(p).name === name);
  if (!hasPlugin) {
    console.error(`Plugin "${name}" is not in the config.`);
    process.exit(1);
  }

  try {
    const plugins = new PluginManager(projectDir, config);
    const plugin = await plugins.loadSinglePlugin(name);
    if (plugin.removeHandler) {
      await plugin.removeHandler({ projectDir, config });
    }
  } catch (err) {
    console.warn(`Warning: could not run remove handler for "${name}": ${err instanceof Error ? err.message : err}`);
  }

  const isBuiltin = isBuiltinPlugin(name);
  const isLocalPath = name.startsWith("./") || name.startsWith("/");

  if (!isBuiltin && !isLocalPath) {
    const npmName = `minmaxer-plugin-${name}`;
    console.log(`Removing ${npmName}...`);
    const proc = Bun.spawn(["bun", "remove", npmName], { cwd: projectDir, stdout: "pipe", stderr: "pipe" });
    await proc.exited;
  }

  await removeFromConfigFile(projectDir, name);
  console.log(`✅ Plugin "${name}" removed.`);
}

async function handleStatus(_args: string[]) {
  const projectDir = resolveProjectDir(_args);
  const tree = await ResearchTree.load(projectDir);

  const nodes = tree.getAllNodes();
  const completed = nodes.filter((n) => n.status === "completed");
  const failed = nodes.filter((n) => n.status === "failed");
  const running = nodes.filter((n) => n.status === "running");
  const pruned = nodes.filter((n) => n.status === "pruned");
  const best = tree.bestNode;

  console.log(`
📊 minmaxer status

Total nodes:      ${nodes.length}
Completed:        ${completed.length}
Running:          ${running.length}
Failed:           ${failed.length}
Pruned:           ${pruned.length}
Best score:       ${best?.score?.toFixed(6) ?? "N/A"}
Best node:        ${best ? `[${best.id}] "${best.description}"` : "N/A"}
Experiments run:  ${tree.totalExperiments}
`);

  // Show recent experiment history
  const recentNodes = [...completed, ...failed]
    .sort((a, b) => (a.completedAt ?? a.createdAt).localeCompare(b.completedAt ?? b.createdAt))
    .slice(-15);

  if (recentNodes.length > 0) {
    console.log("Recent experiments:");
    console.log("─".repeat(80));
    for (const node of recentNodes) {
      const status = node.status === "completed" ? `✓ ${node.score!.toFixed(6)}` : `✗ FAILED`;
      const src = node.source.padEnd(10);
      const desc = node.description.length > 50 ? node.description.slice(0, 47) + "..." : node.description;
      console.log(`  [${node.id}] ${status}  ${src} ${desc}`);
    }
    console.log("");
  }
}

async function handleTree(_args: string[]) {
  const projectDir = resolveProjectDir(_args);
  const tree = await ResearchTree.load(projectDir);
  console.log("\n" + tree.formatAsciiTree() + "\n");
}

async function handleBest(_args: string[]) {
  const projectDir = resolveProjectDir(_args);
  const tree = await ResearchTree.load(projectDir);
  const best = tree.bestNode;

  if (!best) {
    console.log("No completed experiments yet.");
    return;
  }

  console.log(`\n★ Best node: [${best.id}]`);
  console.log(`  Score:       ${best.score?.toFixed(6)}`);
  console.log(`  Description: ${best.description}`);
  console.log(`  Source:      ${best.source}`);
  console.log(`  Depth:       ${best.depth}`);
  console.log(`  Branch:      ${best.branchName}`);
  console.log(`\nAncestry:\n${tree.formatTrajectory(best.id)}\n`);
}

async function handleAddIdea(args: string[]) {
  const idea = args[0];
  if (!idea) {
    console.error("Usage: minmaxer add-idea \"description of your idea\"");
    process.exit(1);
  }

  const projectDir = resolveProjectDir(args.slice(1));
  const config = await loadConfig(projectDir, []);
  const ideasPath = resolve(projectDir, config.ideasFile);

  await appendIdea(ideasPath, idea);
  console.log(`Added idea: "${idea}"`);
}

async function handleReset(args: string[]) {
  const projectDir = resolveProjectDir(args);
  const worktreesDir = resolve(projectDir, "worktrees");
  const treeFile = resolve(projectDir, "tree.json");
  const stateDir = resolve(projectDir, ".minmaxer");
  const logFile = resolve(projectDir, "experiments.log");
  const reflectionFile = resolve(projectDir, "reflection.md");
  const strategiesDir = resolve(projectDir, "strategies");
  const checkpointsDir = resolve(projectDir, "checkpoints");

  let cleaned = 0;

  // Return to main branch before deleting research branches
  const currentBranch = (await gitExec(projectDir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  if (currentBranch !== "main" && currentBranch.startsWith("research/")) {
    await gitExec(projectDir, ["checkout", "main"]);
  }

  if (existsSync(worktreesDir)) {
    const entries = readdirSync(worktreesDir);
    for (const entry of entries) {
      try {
        await gitExec(projectDir, ["worktree", "remove", resolve(worktreesDir, entry), "--force"]);
        cleaned++;
      } catch {}
    }
    await rm(worktreesDir, { recursive: true, force: true });
  }

  try {
    const branches = (await gitExec(projectDir, ["branch", "--list", "research/*"])).split("\n").map((b) => b.trim()).filter(Boolean);
    for (const branch of branches) {
      await gitExec(projectDir, ["branch", "-D", branch]).catch(() => {});
      cleaned++;
    }
  } catch {}

  for (const path of [treeFile, logFile, reflectionFile]) {
    if (existsSync(path)) {
      await unlink(path);
      cleaned++;
    }
  }

  for (const dir of [stateDir, strategiesDir, checkpointsDir]) {
    if (existsSync(dir)) {
      await rm(dir, { recursive: true, force: true });
      cleaned++;
    }
  }

  console.log(`✅ Reset complete. Cleaned ${cleaned} item(s).`);
  console.log("Your config, eval, strategy, and resources are untouched.");
}

async function handleEval(args: string[]) {
  const projectDir = resolveProjectDir(args);
  const config = await loadConfig(projectDir, args);

  const evalPath = resolve(projectDir, config.evalFile);
  const strategyPath = resolve(projectDir, config.strategyFile);
  const resourcesDir = resolve(projectDir, config.resourcesDir);

  if (!existsSync(evalPath)) {
    console.error(`❌ Eval file not found: ${evalPath}`);
    process.exit(1);
  }
  if (!existsSync(strategyPath)) {
    console.error(`❌ Strategy file not found: ${strategyPath}`);
    process.exit(1);
  }

  let currentBranch = "";
  try {
    currentBranch = (await gitExec(projectDir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  } catch {}

  console.log(`\nEvaluating strategy in: ${projectDir}`);
  if (currentBranch) console.log(`Branch: ${currentBranch}`);
  console.log("─".repeat(60));

  const STRATEGY_RUNNER = resolve(dirname(import.meta.dir), "src", "strategy-runner.ts");
  const strategyProc = spawn("bun", ["run", STRATEGY_RUNNER, strategyPath, resourcesDir], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  // Pipe strategy stderr to terminal with prefix
  let strategyStderr = "";
  strategyProc.stderr!.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    strategyStderr += text;
    for (const line of text.split("\n").filter(Boolean)) {
      console.error(`  [strategy] ${line}`);
    }
  });

  // Set up line reader for strategy stdout (IPC)
  const rl = createInterface({ input: strategyProc.stdout! });
  const lineBuffer: string[] = [];
  const lineWaiters: Array<(line: string) => void> = [];
  let dead = false;

  rl.on("line", (line: string) => {
    if (lineWaiters.length > 0) {
      lineWaiters.shift()!(line);
    } else {
      lineBuffer.push(line);
    }
  });

  strategyProc.on("close", (code) => {
    dead = true;
    for (const w of lineWaiters) w("");
    lineWaiters.length = 0;
  });

  const readLine = (): Promise<string> => {
    if (lineBuffer.length > 0) return Promise.resolve(lineBuffer.shift()!);
    if (dead) return Promise.resolve("");
    return new Promise((res) => lineWaiters.push(res));
  };

  // Wait for strategy ready signal
  const readyLine = await Promise.race([
    readLine(),
    new Promise<string>((_, reject) =>
      setTimeout(() => reject(new Error("Strategy process failed to start within 30s")), 30_000)
    ),
  ]);

  if (dead || !readyLine) {
    console.error(`\n❌ Strategy process failed to start.`);
    if (strategyStderr) console.error(strategyStderr);
    process.exit(1);
  }

  try {
    const msg = JSON.parse(readyLine);
    if (!msg.ready) throw new Error(`Unexpected startup message: ${readyLine}`);
  } catch (err) {
    if (err instanceof SyntaxError) {
      console.error(`\n❌ Strategy process sent invalid startup message: ${readyLine}`);
    } else {
      console.error(`\n❌ ${err instanceof Error ? err.message : err}`);
    }
    strategyProc.kill();
    process.exit(1);
  }

  // Build the strategy function that proxies over IPC
  const strategyFn = async (_resources: IResources, input?: any): Promise<unknown> => {
    if (dead) throw new Error(`Strategy process is dead`);

    strategyProc.stdin!.write(JSON.stringify({ input }) + "\n");

    const line = await Promise.race([
      readLine(),
      new Promise<string>((_, reject) =>
        setTimeout(() => reject(new Error("Strategy call timed out (60s)")), 60_000)
      ),
    ]);

    if (dead || !line) throw new Error(`Strategy process died during call`);

    const result = JSON.parse(line);
    if (result.ok) return result.result;
    throw new Error(`Strategy execution failed: ${result.error}`);
  };

  // Intercept console methods to prefix eval logs
  const origLog = console.log;
  const origError = console.error;
  const origWarn = console.warn;

  console.log = (...args: any[]) => origLog("  [eval]", ...args);
  console.error = (...args: any[]) => origError("  [eval]", ...args);
  console.warn = (...args: any[]) => origWarn("  [eval]", ...args);

  let score: number | undefined;
  let summary: string | undefined;
  let metadata: Record<string, unknown> | undefined;

  try {
    const resources = createResources(resourcesDir);
    const cacheBuster = `?t=${Date.now()}_${Math.random()}`;
    const evalModule = await import(evalPath + cacheBuster);

    if (typeof evalModule.evaluate !== "function") {
      throw new Error(`${config.evalFile} must export an 'evaluate' function`);
    }

    const result = await evalModule.evaluate(strategyFn, resources);

    if (typeof result?.score !== "number") {
      throw new Error(`evaluate() must return { score: number }`);
    }

    score = result.score;
    summary = result.summary;
    metadata = result.metadata;
  } catch (err) {
    // Restore console before printing final output
    console.log = origLog;
    console.error = origError;
    console.warn = origWarn;

    console.error(`\n❌ Evaluation failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  } finally {
    console.log = origLog;
    console.error = origError;
    console.warn = origWarn;

    strategyProc.stdin!.end();
    strategyProc.kill();
  }

  console.log("─".repeat(60));
  console.log(`\nScore: ${score.toFixed(6)}`);
  if (summary) console.log(`Summary: ${summary}`);
  if (metadata && Object.keys(metadata).length > 0) {
    console.log(`Metadata: ${JSON.stringify(metadata, null, 2)}`);
  }
  console.log("");
  process.exit(0);
}

async function handleLs(args: string[]) {
  const projectDir = resolveProjectDir(args);
  const tree = await ResearchTree.load(projectDir);

  const nodes = tree.getAllNodes();
  const completed = nodes
    .filter((n) => n.status === "completed" && n.score !== null)
    .sort((a, b) => b.score! - a.score!);

  if (completed.length === 0) {
    console.log("No completed experiments yet.");
    return;
  }

  let currentBranch = "";
  try {
    currentBranch = (await gitExec(projectDir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  } catch {}

  console.log("\n  Score       ID        Source      Description");
  console.log("  " + "─".repeat(72));

  for (const n of completed) {
    const isBest = n.id === tree.bestNode?.id;
    const isCurrent = n.branchName === currentBranch;
    const marker = isCurrent ? " *" : isBest ? " ★" : "";
    const score = n.score!.toFixed(6).padStart(10);
    const src = n.source.padEnd(10);
    const desc = n.description.length > 40 ? n.description.slice(0, 37) + "..." : n.description;
    console.log(`  ${score}  ${n.id}  ${src}  ${desc}${marker}`);
  }

  console.log(`\n  ★ = best score, * = current branch`);
  console.log(`  Use: minmaxer checkout <id>\n`);
}

async function handleCheckout(args: string[]) {
  const id = args[0];
  if (!id) {
    console.error("Usage: minmaxer checkout <node-id>");
    console.error("Run `minmaxer ls` to see available strategies.");
    process.exit(1);
  }

  const projectDir = resolveProjectDir(args.slice(1));
  const tree = await ResearchTree.load(projectDir);

  // Support prefix matching (e.g. "a1b2" matches "a1b2c3d4")
  const allNodes = tree.getAllNodes();
  const matches = allNodes.filter((n) => n.id.startsWith(id) && n.status === "completed" && n.score !== null);

  if (matches.length === 0) {
    // Check if it's a valid node but not completed
    const anyMatch = allNodes.find((n) => n.id.startsWith(id));
    if (anyMatch) {
      console.error(`Node ${anyMatch.id} exists but has status "${anyMatch.status}" — only completed nodes can be checked out.`);
    } else {
      console.error(`No node found matching "${id}".`);
      console.error("Run `minmaxer ls` to see available strategies.");
    }
    process.exit(1);
  }

  if (matches.length > 1) {
    console.error(`Ambiguous ID "${id}" matches ${matches.length} nodes:`);
    for (const m of matches) {
      console.error(`  ${m.id}  ${m.score!.toFixed(6)}  ${m.description}`);
    }
    console.error("Use a longer prefix to disambiguate.");
    process.exit(1);
  }

  const selected = matches[0];

  let currentBranch = "";
  try {
    currentBranch = (await gitExec(projectDir, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  } catch {}

  if (selected.branchName === currentBranch) {
    console.log(`Already on ${selected.branchName}.`);
    return;
  }

  // Check for uncommitted changes
  try {
    const status = await gitExec(projectDir, ["status", "--porcelain"]);
    if (status.trim()) {
      console.error("❌ You have uncommitted changes. Please commit or stash them first.");
      process.exit(1);
    }
  } catch {}

  try {
    await gitExec(projectDir, ["checkout", selected.branchName]);
    console.log(`Checked out [${selected.id}] — branch: ${selected.branchName}`);
    console.log(`  Score: ${selected.score!.toFixed(6)}`);
    console.log(`  "${selected.description}"`);
    console.log(`\nTo return to main: git checkout main`);
  } catch (err) {
    console.error(`❌ Failed to checkout: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

function resolveProjectDir(args: string[]): string {
  const dirIdx = args.indexOf("--dir");
  if (dirIdx !== -1 && args[dirIdx + 1]) return resolve(args[dirIdx + 1]);
  return process.cwd();
}

async function loadConfig(projectDir: string, args: string[]): Promise<IConfig> {
  let fileConfig: Partial<IConfig> = {};

  const configPath = resolve(projectDir, "minmaxer.config.ts");
  if (existsSync(configPath)) {
    try {
      const mod = await import(configPath);
      fileConfig = mod.default ?? mod;
    } catch {
      // Use defaults if config can't be loaded
    }
  }

  const config: IConfig = { ...DEFAULT_CONFIG, ...fileConfig };

  const concurrencyIdx = args.indexOf("--concurrency");
  if (concurrencyIdx !== -1 && args[concurrencyIdx + 1]) {
    config.concurrency = parseInt(args[concurrencyIdx + 1], 10);
  }

  const depthIdx = args.indexOf("--max-depth");
  if (depthIdx !== -1 && args[depthIdx + 1]) {
    config.maxDepth = parseInt(args[depthIdx + 1], 10);
  }

  if (args.includes("--verbose")) config.verbose = true;

  return config;
}

function isBuiltinPlugin(name: string): boolean {
  return ["reflection", "multi-trial", "checkpoint", "dashboard", "arena"].includes(name);
}

async function updateConfigFile(projectDir: string, pluginName: string, pluginDefaults: Record<string, unknown>) {
  const configPath = resolve(projectDir, "minmaxer.config.ts");
  if (!existsSync(configPath)) return;

  const mod = await loadFile(configPath);
  const config = mod.exports.default;

  const entry: Record<string, unknown> = { name: pluginName };
  if (Object.keys(pluginDefaults).length > 0) entry.config = pluginDefaults;

  if (!config.plugins) config.plugins = [];
  config.plugins.push(entry);

  await writeConfigFile(mod, configPath);
}

async function removeFromConfigFile(projectDir: string, pluginName: string) {
  const configPath = resolve(projectDir, "minmaxer.config.ts");
  if (!existsSync(configPath)) return;

  const mod = await loadFile(configPath);
  const config = mod.exports.default;

  if (!config.plugins) return;

  const plugins = config.plugins as any[];
  for (let i = plugins.length - 1; i >= 0; i--) {
    const entry = plugins[i];
    const name = typeof entry === "string" ? entry : entry.name;
    if (name === pluginName) plugins.splice(i, 1);
  }

  await writeConfigFile(mod, configPath);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
