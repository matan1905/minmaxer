import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { PluginManager, normalizePluginSpec } from "../src/plugins";
import { ResearchTree } from "../src/tree";
import { DEFAULT_CONFIG } from "../src/types";
import type { IConfig, IPluginContext } from "../src/types";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { resolve } from "path";

const TEST_DIR = resolve(import.meta.dir, "fixtures/tmp/plugins-test");

function createTestConfig(overrides?: Partial<IConfig>): IConfig {
  return { ...DEFAULT_CONFIG, plugins: [], ...overrides };
}

beforeEach(() => {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
  mkdirSync(TEST_DIR, { recursive: true });
});

afterEach(() => {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
});

describe("normalizePluginSpec", () => {
  test("converts string to IPluginEntry", () => {
    expect(normalizePluginSpec("dashboard")).toEqual({ name: "dashboard" });
  });

  test("passes through IPluginEntry", () => {
    const entry = { name: "tournament", config: { interval: 5 } };
    expect(normalizePluginSpec(entry)).toBe(entry);
  });
});

describe("PluginManager", () => {
  describe("registerDefault and runPhase", () => {
    test("runs default phase function when no middleware", async () => {
      const config = createTestConfig();
      const pm = new PluginManager(TEST_DIR, config);
      pm.setTree(new ResearchTree(TEST_DIR));

      pm.registerDefault("testPhase", async (ctx: { value: number }) => ctx.value * 2);

      const result = await pm.runPhase<{ value: number }, number>("testPhase", { value: 5 });
      expect(result).toBe(10);
    });

    test("throws for unknown phase", async () => {
      const pm = new PluginManager(TEST_DIR, createTestConfig());
      pm.setTree(new ResearchTree(TEST_DIR));

      expect(pm.runPhase("nonexistent", {})).rejects.toThrow("No default registered");
    });
  });

  describe("hooks", () => {
    test("runHook calls registered handlers in order", async () => {
      const config = createTestConfig();
      const pm = new PluginManager(TEST_DIR, config);
      pm.setTree(new ResearchTree(TEST_DIR));

      const pluginPath = resolve(TEST_DIR, "hook-plugin.ts");
      writeFileSync(pluginPath, `
        export default function(ctx) {
          ctx.on("testEvent", async (data) => { data.log.push("first"); });
          ctx.on("testEvent", async (data) => { data.log.push("second"); });
        }
      `);

      pm.registerDefault("selectCandidates", async () => []);
      await pm.loadPlugins([{ name: pluginPath }]);

      const data = { log: [] as string[] };
      await pm.runHook("testEvent", data);
      expect(data.log).toEqual(["first", "second"]);
    });

    test("runHook does nothing when no handlers", async () => {
      const pm = new PluginManager(TEST_DIR, createTestConfig());
      pm.setTree(new ResearchTree(TEST_DIR));
      await pm.runHook("unknownEvent", {});
    });
  });

  describe("middleware chain", () => {
    test("wraps default with middleware", async () => {
      const config = createTestConfig();
      const pm = new PluginManager(TEST_DIR, config);
      pm.setTree(new ResearchTree(TEST_DIR));

      pm.registerDefault("testPhase", async (ctx: { value: number }) => ctx.value);

      const pluginPath = resolve(TEST_DIR, "wrap-plugin.ts");
      writeFileSync(pluginPath, `
        export default function(ctx) {
          ctx.wrap("testPhase", async (context, next) => {
            const result = await next(context);
            return result * 3;
          });
        }
      `);

      await pm.loadPlugins([{ name: pluginPath }]);

      const result = await pm.runPhase<{ value: number }, number>("testPhase", { value: 5 });
      expect(result).toBe(15);
    });

    test("multiple middlewares compose correctly (first loaded is outermost)", async () => {
      const config = createTestConfig();
      const pm = new PluginManager(TEST_DIR, config);
      pm.setTree(new ResearchTree(TEST_DIR));

      pm.registerDefault("testPhase", async (ctx: { value: number }) => ctx.value);

      const plugin1Path = resolve(TEST_DIR, "wrap-plugin1.ts");
      writeFileSync(plugin1Path, `
        export default function(ctx) {
          ctx.wrap("testPhase", async (context, next) => {
            const result = await next(context);
            return result + " outer";
          });
        }
      `);

      const plugin2Path = resolve(TEST_DIR, "wrap-plugin2.ts");
      writeFileSync(plugin2Path, `
        export default function(ctx) {
          ctx.wrap("testPhase", async (context, next) => {
            const result = await next(context);
            return result + " inner";
          });
        }
      `);

      await pm.loadPlugins([{ name: plugin1Path }, { name: plugin2Path }]);

      const result = await pm.runPhase<{ value: string }, string>("testPhase", { value: "base" });
      expect(result).toBe("base inner outer");
    });
  });

  describe("plugin loading", () => {
    test("loads a local plugin file", async () => {
      const config = createTestConfig();
      const pm = new PluginManager(TEST_DIR, config);
      pm.setTree(new ResearchTree(TEST_DIR));

      const pluginPath = resolve(TEST_DIR, "simple-plugin.ts");
      writeFileSync(pluginPath, `
        export default function(ctx) {
          ctx.on("loaded", async (data) => { data.loaded = true; });
        }
      `);

      pm.registerDefault("selectCandidates", async () => []);
      await pm.loadPlugins([{ name: pluginPath }]);

      const data = { loaded: false };
      await pm.runHook("loaded", data);
      expect(data.loaded).toBe(true);
    });

    test("throws for duplicate plugin keys", async () => {
      const config = createTestConfig();
      const pm = new PluginManager(TEST_DIR, config);
      pm.setTree(new ResearchTree(TEST_DIR));

      const pluginPath = resolve(TEST_DIR, "dup-plugin.ts");
      writeFileSync(pluginPath, `export default function(ctx) {}`);

      expect(
        pm.loadPlugins([{ name: pluginPath, key: "mykey" }, { name: pluginPath, key: "mykey" }])
      ).rejects.toThrow("Duplicate plugin key");
    });

    test("throws when plugin does not export a function", async () => {
      const config = createTestConfig();
      const pm = new PluginManager(TEST_DIR, config);
      pm.setTree(new ResearchTree(TEST_DIR));

      const pluginPath = resolve(TEST_DIR, "bad-plugin.ts");
      writeFileSync(pluginPath, `export default { notAFunction: true };`);

      expect(pm.loadPlugins([{ name: pluginPath }])).rejects.toThrow("does not export a default function");
    });
  });

  describe("plugin store", () => {
    test("persists data between reads", async () => {
      const config = createTestConfig();
      const pm = new PluginManager(TEST_DIR, config);
      pm.setTree(new ResearchTree(TEST_DIR));

      let storeRef: any;
      const pluginPath = resolve(TEST_DIR, "store-plugin.ts");
      writeFileSync(pluginPath, `
        export default function(ctx) {
          ctx.on("write", async () => {
            await ctx.store.set("counter", 42);
          });
          ctx.on("read", async (data) => {
            data.value = await ctx.store.get("counter");
          });
        }
      `);

      await pm.loadPlugins([{ name: pluginPath }]);

      await pm.runHook("write", {});
      const data = { value: undefined };
      await pm.runHook("read", data);
      expect(data.value).toBe(42);
    });
  });

  describe("setEvalContext", () => {
    test("injects data into eval context under plugin key", async () => {
      const config = createTestConfig();
      const pm = new PluginManager(TEST_DIR, config);
      pm.setTree(new ResearchTree(TEST_DIR));

      const pluginPath = resolve(TEST_DIR, "eval-ctx-plugin.ts");
      writeFileSync(pluginPath, `
        export default function(ctx) {
          ctx.wrap("runEval", async (context, next) => {
            ctx.setEvalContext(context, { injected: true });
            return next(context);
          });
        }
      `);

      pm.registerDefault("runEval", async (ctx) => {
        return { score: ctx.evalContext[pluginPath]?.injected ? 1 : 0 };
      });

      await pm.loadPlugins([{ name: pluginPath }]);

      const result = await pm.runPhase<any, any>("runEval", {
        evalContext: {},
        node: {},
        tree: pm,
        strategyDir: "",
        projectDir: "",
        config,
      });
      expect(result.score).toBe(1);
    });
  });
});
