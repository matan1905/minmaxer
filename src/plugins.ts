import { existsSync, mkdirSync } from "fs";
import { readFile, writeFile } from "fs/promises";
import { resolve, dirname } from "path";
import type {
  IConfig,
  IPluginContext,
  IPluginStore,
  IInstallContext,
  IInstallResult,
  IRemoveContext,
  IPluginEntry,
  Middleware,
  PluginInitFn,
  PluginSpec,
} from "./types";
import type { ResearchTree } from "./tree";

const BUILTIN_PLUGINS_DIR = resolve(dirname(import.meta.dir), "src", "plugins");
const STATE_DIR = ".minmaxer";

type HookHandler = (ctx: any) => Promise<void> | void;

interface ILoadedPlugin {
  name: string;
  instanceId: string;
  installHandler?: (ctx: IInstallContext) => Promise<IInstallResult | void>;
  removeHandler?: (ctx: IRemoveContext) => Promise<void>;
}

export function normalizePluginSpec(spec: PluginSpec): IPluginEntry {
  if (typeof spec === "string") return { name: spec };
  return spec;
}

export class PluginManager {
  private middlewares: Record<string, Middleware<any, any>[]> = {};
  private hooks: Record<string, HookHandler[]> = {};
  private defaults: Record<string, (ctx: any) => Promise<any>> = {};
  private plugins: ILoadedPlugin[] = [];
  private projectDir: string;
  private config: IConfig;
  private tree!: ResearchTree;

  constructor(projectDir: string, config: IConfig) {
    this.projectDir = projectDir;
    this.config = config;
  }

  setTree(tree: ResearchTree) {
    this.tree = tree;
  }

  registerDefault(phase: string, fn: (ctx: any) => Promise<any>) {
    this.defaults[phase] = fn;
  }

  async loadPlugins(specs: PluginSpec[]) {
    const usedKeys = new Set<string>();

    for (const spec of specs) {
      const entry = normalizePluginSpec(spec);
      const key = entry.key ?? entry.name;

      if (usedKeys.has(key)) {
        throw new Error(
          `Duplicate plugin key "${key}". ` +
          `When using the same plugin multiple times, give each instance a unique "key" field.`
        );
      }
      usedKeys.add(key);

      const modulePath = await resolvePlugin(entry.name, this.projectDir);
      const mod = await import(modulePath);
      const initFn: PluginInitFn = mod.default ?? mod;

      if (typeof initFn !== "function") {
        throw new Error(`Plugin "${entry.name}" does not export a default function`);
      }

      const plugin: ILoadedPlugin = { name: entry.name, instanceId: key };
      this.plugins.push(plugin);

      const ctx = this.createPluginContext(key, entry.config ?? {}, plugin);
      initFn(ctx);
    }
  }

  async loadSinglePlugin(name: string, pluginConfig?: Record<string, unknown>): Promise<ILoadedPlugin> {
    const modulePath = await resolvePlugin(name, this.projectDir);
    const mod = await import(modulePath);
    const initFn: PluginInitFn = mod.default ?? mod;

    if (typeof initFn !== "function") {
      throw new Error(`Plugin "${name}" does not export a default function`);
    }

    const plugin: ILoadedPlugin = { name, instanceId: name };
    const ctx = this.createPluginContext(name, pluginConfig ?? {}, plugin);
    initFn(ctx);
    return plugin;
  }

  async runPhase<TCtx, TResult>(phase: string, context: TCtx): Promise<TResult> {
    const defaultFn = this.defaults[phase];
    if (!defaultFn) throw new Error(`No default registered for phase "${phase}"`);

    const wrappers = this.middlewares[phase] ?? [];
    const chain = buildMiddlewareChain(wrappers, defaultFn);
    return chain(context);
  }

  async runHook(event: string, context: any) {
    const handlers = this.hooks[event] ?? [];
    for (const handler of handlers) {
      await handler(context);
    }
  }

  getPlugin(name: string) {
    return this.plugins.find((p) => p.name === name);
  }

  private createPluginContext(
    key: string,
    pluginConfig: Record<string, unknown>,
    plugin: ILoadedPlugin
  ): IPluginContext {
    const self = this;
    return {
      key,
      projectDir: this.projectDir,
      config: this.config,
      pluginConfig,
      get tree() { return self.tree; },

      setEvalContext(runEvalCtx, data) {
        runEvalCtx.evalContext[key] = data;
      },

      onInstall(fn) { plugin.installHandler = fn; },
      onRemove(fn) { plugin.removeHandler = fn; },

      wrap(phase: string, fn: Middleware<any, any>) {
        if (!self.middlewares[phase]) self.middlewares[phase] = [];
        self.middlewares[phase].push(fn);
      },

      on(event: string, handler: HookHandler) {
        if (!self.hooks[event]) self.hooks[event] = [];
        self.hooks[event].push(handler);
      },

      runPhase<T>(phase: string, context: any) {
        return self.runPhase<any, T>(phase, context);
      },

      store: createStore(this.projectDir, key),
    };
  }
}

function buildMiddlewareChain<TCtx, TResult>(
  middlewares: Middleware<TCtx, TResult>[],
  defaultFn: (ctx: TCtx) => Promise<TResult>
): (ctx: TCtx) => Promise<TResult> {
  let current = defaultFn;

  for (let i = middlewares.length - 1; i >= 0; i--) {
    const mw = middlewares[i];
    const next = current;
    current = (ctx: TCtx) => mw(ctx, next);
  }

  return current;
}

function createStore(projectDir: string, instanceId: string): IPluginStore {
  const stateDir = resolve(projectDir, STATE_DIR);
  const filePath = resolve(stateDir, `${instanceId}.json`);
  let lockPromise: Promise<void> | null = null;

  async function readState(): Promise<Record<string, unknown>> {
    if (!existsSync(filePath)) return {};
    try {
      return JSON.parse(await readFile(filePath, "utf-8"));
    } catch {
      return {};
    }
  }

  async function writeState(data: Record<string, unknown>) {
    if (!existsSync(stateDir)) mkdirSync(stateDir, { recursive: true });
    await writeFile(filePath, JSON.stringify(data, null, 2));
  }

  async function withLock<T>(fn: () => Promise<T>): Promise<T> {
    while (lockPromise) await lockPromise;
    let release!: () => void;
    lockPromise = new Promise((r) => (release = r));
    try {
      return await fn();
    } finally {
      lockPromise = null;
      release();
    }
  }

  return {
    async get<T>(key: string) {
      const data = await readState();
      return data[key] as T | undefined;
    },
    async set(key: string, value: unknown) {
      await withLock(async () => {
        const data = await readState();
        data[key] = value;
        await writeState(data);
      });
    },
    async getAll() {
      return readState();
    },
  };
}

async function resolvePlugin(name: string, projectDir: string): Promise<string> {
  if (name.startsWith("./") || name.startsWith("/")) {
    const abs = resolve(projectDir, name);
    if (!existsSync(abs)) throw new Error(`Plugin not found: ${abs}`);
    return abs;
  }

  const builtinPath = resolve(BUILTIN_PLUGINS_DIR, `${name}.ts`);
  if (existsSync(builtinPath)) return builtinPath;

  const npmName = `minmaxer-plugin-${name}`;
  try {
    const resolved = require.resolve(npmName, { paths: [projectDir] });
    return resolved;
  } catch {}

  try {
    const resolved = require.resolve(name, { paths: [projectDir] });
    return resolved;
  } catch {}

  throw new Error(
    `Plugin "${name}" not found. Checked:\n` +
    `  - Built-in: ${builtinPath}\n` +
    `  - npm: ${npmName}\n` +
    `  - Direct: ${name}`
  );
}

export { resolvePlugin };
