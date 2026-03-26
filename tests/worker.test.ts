import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { gitExec, cleanupWorktree } from "../src/worker";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { resolve } from "path";
import { spawn } from "child_process";

const TEST_DIR = resolve(import.meta.dir, "fixtures/tmp/worker-test");

function execGit(cwd: string, args: string[]): Promise<void> {
  return new Promise((res, rej) => {
    const proc = spawn("git", args, { cwd, stdio: "pipe" });
    proc.on("close", (code) => (code === 0 ? res() : rej(new Error(`git ${args.join(" ")} exited ${code}`))));
    proc.on("error", rej);
  });
}

async function initGitRepo() {
  mkdirSync(TEST_DIR, { recursive: true });
  writeFileSync(resolve(TEST_DIR, "file.txt"), "hello");
  await execGit(TEST_DIR, ["init"]);
  await execGit(TEST_DIR, ["add", "-A"]);
  await execGit(TEST_DIR, ["commit", "-m", "init"]);
}

beforeEach(async () => {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
  await initGitRepo();
});

afterEach(() => {
  if (existsSync(TEST_DIR)) rmSync(TEST_DIR, { recursive: true });
});

describe("gitExec", () => {
  test("runs git command and returns stdout", async () => {
    const output = await gitExec(TEST_DIR, ["status", "--porcelain"]);
    expect(output).toBe("");
  });

  test("returns commit log", async () => {
    const log = await gitExec(TEST_DIR, ["log", "--oneline"]);
    expect(log).toContain("init");
  });

  test("rejects on failure", async () => {
    expect(gitExec(TEST_DIR, ["checkout", "nonexistent-branch"])).rejects.toThrow();
  });
});

describe("cleanupWorktree", () => {
  test("removes an existing worktree", async () => {
    const wtPath = resolve(TEST_DIR, "worktrees", "test-wt");
    mkdirSync(resolve(TEST_DIR, "worktrees"), { recursive: true });

    await gitExec(TEST_DIR, ["worktree", "add", wtPath, "-b", "test-branch"]);
    expect(existsSync(wtPath)).toBe(true);

    await cleanupWorktree(TEST_DIR, "test-wt");
    expect(existsSync(wtPath)).toBe(false);
  });

  test("does nothing for non-existent worktree", async () => {
    await cleanupWorktree(TEST_DIR, "nonexistent");
  });
});

describe("worktree lifecycle", () => {
  test("create worktree, modify file, commit, and cleanup", async () => {
    const wtPath = resolve(TEST_DIR, "worktrees", "exp-001");
    mkdirSync(resolve(TEST_DIR, "worktrees"), { recursive: true });

    await gitExec(TEST_DIR, ["worktree", "add", wtPath, "-b", "research/exp-001"]);
    expect(existsSync(wtPath)).toBe(true);

    writeFileSync(resolve(wtPath, "strategy.ts"), "export function strategy() { return { value: 5 }; }");

    await gitExec(wtPath, ["add", "-A"]);
    await gitExec(wtPath, ["commit", "-m", "experiment: improved strategy"]);

    const log = await gitExec(wtPath, ["log", "--oneline"]);
    expect(log).toContain("improved strategy");

    await cleanupWorktree(TEST_DIR, "exp-001");
    expect(existsSync(wtPath)).toBe(false);

    const branches = await gitExec(TEST_DIR, ["branch"]);
    expect(branches).toContain("research/exp-001");
  });

  test("child worktree branches from parent branch", async () => {
    const parent = resolve(TEST_DIR, "worktrees", "parent-01");
    mkdirSync(resolve(TEST_DIR, "worktrees"), { recursive: true });

    await gitExec(TEST_DIR, ["worktree", "add", parent, "-b", "research/parent-01"]);
    writeFileSync(resolve(parent, "strategy.ts"), "export function strategy() { return { value: 10 }; }");
    await gitExec(parent, ["add", "-A"]);
    await gitExec(parent, ["commit", "-m", "parent experiment"]);
    await cleanupWorktree(TEST_DIR, "parent-01");

    const child = resolve(TEST_DIR, "worktrees", "child-01");
    await gitExec(TEST_DIR, ["worktree", "add", child, "-b", "research/child-01", "research/parent-01"]);
    expect(existsSync(child)).toBe(true);

    const strategyContent = await Bun.file(resolve(child, "strategy.ts")).text();
    expect(strategyContent).toContain("value: 10");

    await cleanupWorktree(TEST_DIR, "child-01");
  });
});
